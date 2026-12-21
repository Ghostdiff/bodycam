import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

/** Files up to this size are read into memory (and packed during the first snapshot). */
const SMALL_FILE_BYTES = 1024 * 1024;

const _exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

interface PackEntry {
  pack: string;
  offset: number;
  length: number;
}

/**
 * Contents of files by sha256, shared by all sessions of a project, in
 * `.bodycam/objects`. Single files are kept loose (cloned where the file system can, so
 * they take no extra space); the many small files of a starting snapshot go into one pack
 * file, because creating thousands of tiny files is slow.
 */
export class ObjectStore {
  readonly dir: string;
  private packs = new Map<string, PackEntry>();
  /** Hashes stored as loose files (listed once, then kept up to date). */
  private looseSet = new Set<string>();
  private loading: Promise<void> | undefined;
  private writer: PackWriter | undefined;
  private readers = new Map<string, Promise<FileHandle>>();

  constructor(root: string) {
    this.dir = path.join(root, ".bodycam", "objects");
  }

  private loose(hash: string) {
    return path.join(this.dir, hash.slice(0, 2), hash.slice(2));
  }

  /** Reads the list of stored objects once; callers at the same time share the work. */
  load(): Promise<void> {
    this.loading ??= this.readIndex();
    return this.loading;
  }

  private async readIndex(): Promise<void> {
    for (const sub of await readdir(this.dir).catch(() => [])) {
      if (!/^[0-9a-f]{2}$/.test(sub)) continue;
      for (const rest of await readdir(path.join(this.dir, sub)).catch(() => []))
        this.looseSet.add(sub + rest);
    }
    const packDir = path.join(this.dir, "packs");
    for (const name of await readdir(packDir).catch(() => [])) {
      if (!name.endsWith(".idx.json")) continue;
      const pack = path.join(packDir, name.replace(/\.idx\.json$/, ".pack"));
      const index = JSON.parse(await readFile(path.join(packDir, name), "utf8")) as Record<
        string,
        [number, number]
      >;
      for (const [hash, [offset, length]] of Object.entries(index))
        this.packs.set(hash, { pack, offset, length });
    }
  }

  async has(hash: string): Promise<boolean> {
    await this.load();
    return this.packs.has(hash) || this.looseSet.has(hash) || (this.writer?.has(hash) ?? false);
  }

  /** Stores small files in a new pack until `endPack`. */
  async startPack(name: string): Promise<void> {
    await this.load();
    await mkdir(path.join(this.dir, "packs"), { recursive: true });
    this.writer = await PackWriter.open(path.join(this.dir, "packs", name));
  }

  async endPack(): Promise<void> {
    const writer = this.writer;
    this.writer = undefined;
    if (!writer) return;
    for (const [hash, entry] of await writer.close()) this.packs.set(hash, entry);
  }

  /** Stores a file's contents and returns their hash. */
  async storeFile(file: string, size: number): Promise<string> {
    await this.load();
    if (size <= SMALL_FILE_BYTES) {
      const data = await readFile(file);
      const hash = createHash("sha256").update(data).digest("hex");
      if (await this.has(hash)) return hash;
      if (this.writer) {
        this.writer.add(hash, data);
        return hash;
      }
      const dest = this.loose(hash);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, data, { mode: 0o600, flag: "wx" }).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") throw err;
        },
      );
      this.looseSet.add(hash);
      return hash;
    }
    const tmp = path.join(this.dir, `tmp-${process.pid}-${Math.random().toString(16).slice(2)}`);
    await mkdir(this.dir, { recursive: true });
    await copyFile(file, tmp, constants.COPYFILE_FICLONE);
    try {
      const hash = await hashFile(tmp);
      const dest = this.loose(hash);
      if (await this.has(hash)) {
        await rm(tmp, { force: true });
      } else {
        await mkdir(path.dirname(dest), { recursive: true });
        await chmod(tmp, 0o600);
        await rename(tmp, dest);
        this.looseSet.add(hash);
      }
      return hash;
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  /** Writes stored contents to `dest` (replacing it in one step) with `mode`. */
  async writeTo(hash: string, dest: string, mode: number): Promise<void> {
    await this.load();
    const tmp = `${dest}.bodycam-undo-${process.pid}`;
    const entry = this.packs.get(hash);
    if (entry) {
      let reader = this.readers.get(entry.pack);
      if (!reader) {
        reader = open(entry.pack, "r");
        this.readers.set(entry.pack, reader);
      }
      const buf = Buffer.alloc(entry.length);
      await (await reader).read(buf, 0, entry.length, entry.offset);
      await writeFile(tmp, buf, { mode });
    } else {
      await copyFile(this.loose(hash), tmp, constants.COPYFILE_FICLONE);
    }
    await chmod(tmp, mode);
    await rename(tmp, dest);
  }

  /** Closes pack files opened for reading. */
  async close(): Promise<void> {
    for (const reader of this.readers.values()) await (await reader).close();
    this.readers.clear();
  }
}

class PackWriter {
  private size = 0;
  private entries = new Map<string, PackEntry>();
  private writes: Promise<unknown>[] = [];
  /** Small writes are gathered and written in large chunks. */
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private pendingOffset = 0;

  private constructor(
    private file: string,
    private handle: FileHandle,
  ) {}

  static async open(base: string): Promise<PackWriter> {
    const file = `${base}.pack`;
    return new PackWriter(file, await open(file, "w", 0o600));
  }

  has(hash: string) {
    return this.entries.has(hash);
  }

  add(hash: string, data: Buffer) {
    if (this.entries.has(hash)) return;
    const offset = this.size;
    this.size += data.length;
    this.entries.set(hash, { pack: this.file, offset, length: data.length });
    this.pending.push(data);
    this.pendingBytes += data.length;
    if (this.pendingBytes >= 4 * 1024 * 1024) this.writePending();
  }

  private writePending() {
    if (this.pendingBytes === 0) return;
    const chunk = Buffer.concat(this.pending);
    this.writes.push(this.handle.write(chunk, 0, chunk.length, this.pendingOffset));
    this.pendingOffset += chunk.length;
    this.pending = [];
    this.pendingBytes = 0;
  }

  async close(): Promise<Map<string, PackEntry>> {
    this.writePending();
    await Promise.all(this.writes);
    await this.handle.close();
    const index: Record<string, [number, number]> = {};
    for (const [hash, e] of this.entries) index[hash] = [e.offset, e.length];
    const idx = this.file.replace(/\.pack$/, ".idx.json");
    if (this.entries.size === 0) {
      await rm(this.file, { force: true });
      return this.entries;
    }
    await writeFile(`${idx}.tmp`, JSON.stringify(index));
    await rename(`${idx}.tmp`, idx);
    return this.entries;
  }
}
