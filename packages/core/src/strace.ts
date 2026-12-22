import { PUBLIC_CERTS } from "./hooks.js";
export interface StraceEvent {
  /** Seconds since the epoch, from `strace -ttt`. */
  time: number;
  pid: number;
  kind: "process" | "fs.read" | "fs.write" | "network";
  target: string;
  detail?: string;
}

const PUBLIC = new RegExp(PUBLIC_CERTS);
const LINE = /^(\d+)\s+(\d+\.\d+)\s+(.*)$/;
const SECRET =
  /(^|\/)(\.env(\.[^/]*)?|id_(rsa|ed25519|ecdsa|dsa)|credentials|\.npmrc|\.netrc|\.pypirc|[^/]*\.pem|[^/]*\.key)$/;

/**
 * Reads `strace -f -ttt -o` output. Keeps programs that started, opens of secret
 * files, deletes and renames, and connections to other machines.
 */
export function parseStrace(text: string): StraceEvent[] {
  const events: StraceEvent[] = [];
  const pending = new Map<string, { time: number; call: string }>();
  for (const raw of text.split("\n")) {
    const m = raw.match(LINE);
    if (!m?.[1] || !m[2] || m[3] === undefined) continue;
    const pid = Number(m[1]);
    const time = Number(m[2]);
    let call = m[3];
    let start = time;
    const unfinished = call.match(/^(\w+)\((.*) <unfinished \.\.\.>$/);
    if (unfinished?.[1]) {
      pending.set(`${pid}:${unfinished[1]}`, { time, call: `${unfinished[1]}(${unfinished[2]}` });
      continue;
    }
    const resumed = call.match(/^<\.\.\. (\w+) resumed>(.*)$/);
    if (resumed?.[1]) {
      const first = pending.get(`${pid}:${resumed[1]}`);
      pending.delete(`${pid}:${resumed[1]}`);
      if (!first) continue;
      call = `${first.call}${resumed[2]}`;
      start = first.time;
    }
    const result = call.match(/\)\s+=\s+(-?\d+|\?)/)?.[1];
    if (result === undefined || result.startsWith("-")) {
      // connect() on a non-blocking socket fails with EINPROGRESS but still connects.
      if (!/^connect\(.*EINPROGRESS/.test(call)) continue;
    }
    const event = toEvent(call);
    if (event) events.push({ time: start, pid, ...event });
  }
  return events;
}

function toEvent(call: string): Omit<StraceEvent, "time" | "pid"> | undefined {
  const name = call.slice(0, call.indexOf("("));
  const strings = [...call.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((s) => unquote(s[1] ?? ""));
  switch (name) {
    case "execve": {
      const argv = call.match(/\[(.*?)\](?:\s*\/\*|,\s*0x|,\s*\[|,\s*NULL)/)?.[1];
      const args = argv
        ? [...argv.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((s) => unquote(s[1] ?? ""))
        : [];
      return { kind: "process", target: args.length > 0 ? args.join(" ") : (strings[0] ?? "") };
    }
    case "openat":
    case "open": {
      const file = strings[0];
      if (!file || !SECRET.test(file) || PUBLIC.test(file)) return undefined;
      const writing = /O_WRONLY|O_RDWR/.test(call);
      return writing ? undefined : { kind: "fs.read", target: file };
    }
    case "unlink":
    case "unlinkat":
    case "rmdir":
      return strings[0] ? { kind: "fs.write", target: strings[0], detail: "deleted" } : undefined;
    case "rename":
    case "renameat":
    case "renameat2":
      return strings[0] && strings[1]
        ? { kind: "fs.write", target: strings[1], detail: `renamed from ${strings[0]}` }
        : undefined;
    case "connect": {
      const v4 = call.match(/sin_port=htons\((\d+)\), sin_addr=inet_addr\("([\d.]+)"\)/);
      const v6 = call.match(/sin6_port=htons\((\d+)\),.*?inet_pton\(AF_INET6, "([^"]+)"/);
      const hit = v4 ?? v6;
      if (!hit?.[1] || !hit[2]) return undefined;
      const host = hit[2];
      if (/^(127\.|0\.0\.0\.0$)|^::1$|^::ffff:127\./.test(host)) return undefined;
      if (hit[1] === "53") return undefined;
      return {
        kind: "network",
        target: host.includes(":") ? `[${host}]:${hit[1]}` : `${host}:${hit[1]}`,
      };
    }
    default:
      return undefined;
  }
}

function unquote(s: string): string {
  return s
    .replace(/\\(["\\])/g, "$1")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t");
}
