import { describe, expect, test } from "vitest";
import { parseStrace } from "./strace.js";

const sample = `100 1700000000.100000 execve("/usr/bin/rm", ["rm", "-rf", "/home/u/other-app"], 0x7ffd /* 20 vars */) = 0
100 1700000000.050000 execve("/usr/local/bin/rm", ["rm"], 0x7ffd /* 20 vars */) = -1 ENOENT (No such file or directory)
100 1700000000.110000 unlinkat(AT_FDCWD, "/home/u/other-app/db.sqlite", 0) = 0
101 1700000000.200000 openat(AT_FDCWD, "/home/u/app/.env", O_RDONLY|O_CLOEXEC) = 3
101 1700000000.210000 openat(AT_FDCWD, "/etc/passwd", O_RDONLY) = 3
101 1700000000.215000 openat(AT_FDCWD, "/usr/lib/ssl/cert.pem", O_RDONLY) = 3
101 1700000000.216000 openat(AT_FDCWD, "/etc/ssl/certs/ca-certificates.crt", O_RDONLY) = 3
101 1700000000.220000 openat(AT_FDCWD, ".env", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 4
102 1700000000.300000 connect(5, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("93.184.215.14")}, 16 <unfinished ...>
103 1700000000.310000 connect(6, {sa_family=AF_INET, sin_port=htons(8080), sin_addr=inet_addr("127.0.0.1")}, 16) = 0
102 1700000000.400000 <... connect resumed>) = -1 EINPROGRESS (Operation now in progress)
104 1700000000.500000 renameat2(AT_FDCWD, "a.txt", AT_FDCWD, "b.txt", 0) = 0
`;

describe("parseStrace", () => {
  test("keeps programs, secret reads, deletes, renames and outside connections", () => {
    expect(parseStrace(sample)).toEqual([
      { time: 1700000000.1, pid: 100, kind: "process", target: "rm -rf /home/u/other-app" },
      {
        time: 1700000000.11,
        pid: 100,
        kind: "fs.write",
        target: "/home/u/other-app/db.sqlite",
        detail: "deleted",
      },
      { time: 1700000000.2, pid: 101, kind: "fs.read", target: "/home/u/app/.env" },
      { time: 1700000000.3, pid: 102, kind: "network", target: "93.184.215.14:443" },
      {
        time: 1700000000.5,
        pid: 104,
        kind: "fs.write",
        target: "b.txt",
        detail: "renamed from a.txt",
      },
    ]);
  });
});
