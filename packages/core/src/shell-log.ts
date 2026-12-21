/** Field and record separators used by the shell traps, shims and the Python hook. */
export const FIELD = "\x1f";
export const RECORD = "\x1e";

export interface ShellRecord {
  source: string;
  pid: number;
  /** Seconds since the epoch, when the hook could tell. */
  time?: number;
  cwd: string;
  text: string;
}

/**
 * Parses complete records from the shared raw log. Returns the records and how many
 * characters were used, so a partly written last record is read next time.
 */
export function parseShellLog(raw: string): { records: ShellRecord[]; used: number } {
  const records: ShellRecord[] = [];
  const end = raw.lastIndexOf(RECORD);
  if (end === -1) return { records, used: 0 };
  for (const chunk of raw.slice(0, end).split(RECORD)) {
    const [source, pid, time, cwd, ...rest] = chunk.split(FIELD);
    if (!source || rest.length === 0) continue;
    const seconds = Number(time?.replace(",", "."));
    const record: ShellRecord = {
      source,
      pid: Number(pid) || 0,
      cwd: cwd ?? "",
      text: rest.join(FIELD),
    };
    if (time && Number.isFinite(seconds) && seconds > 0) record.time = seconds;
    records.push(record);
  }
  return { records, used: end + 1 };
}
