import os from "node:os";
import path from "node:path";

export type GuardAction = "block" | "ask" | "allow";

export interface Decision {
  rule: string;
  action: Exclude<GuardAction, "allow">;
  reason: string;
  /** The part of the command that matched. */
  match: string;
}

export interface GuardContext {
  /** Folder the command runs in. */
  cwd: string;
  /** The project root (deletes inside it can be undone). */
  root: string;
  home?: string;
}

/** One command of a command line, after quotes are removed. */
interface Segment {
  argv: string[];
  raw: string;
}

interface Rule {
  id: string;
  action: Exclude<GuardAction, "allow">;
  reason: string;
  test(seg: Segment, ctx: Required<GuardContext>): boolean;
}

const DB_CLIENTS =
  /^(psql|mysql|mariadb|sqlite3|duckdb|cockroach|clickhouse(-client)?|mongosh|mongo|sqlcmd|supabase|prisma|turso|planetscale|pscale|neonctl)$/;

const prog = (seg: Segment) => path.basename(seg.argv[0] ?? "");
const _has = (seg: Segment, ...words: string[]) => words.every((w) => seg.argv.includes(w));
const args = (seg: Segment) => seg.argv.slice(1).join(" ");

/** Built-in rules. Each can be set to block, ask or allow in `.bodycam.json`. */
export const RULES: Rule[] = [
  {
    id: "delete-outside-project",
    action: "ask",
    reason: "deletes files outside the project, which undo cannot bring back",
    test: (seg, ctx) => rmTargets(seg, ctx).some((t) => t.kind === "outside"),
  },
  {
    id: "delete-home-or-root",
    action: "block",
    reason:
      "deletes your home folder, the whole disk, the project itself, or Bodycam's own records",
    test: (seg, ctx) => rmTargets(seg, ctx).some((t) => t.kind === "fatal"),
  },
  {
    id: "wipe-disk",
    action: "block",
    reason: "overwrites or formats a disk",
    test: (seg) =>
      /^mkfs(\.|$)/.test(prog(seg)) ||
      (prog(seg) === "dd" && /\bof=\/dev\/(?!null|zero|stdout|stderr)/.test(args(seg))),
  },
  {
    id: "infra-destroy",
    action: "ask",
    reason: "destroys cloud infrastructure",
    test: (seg) => {
      const p = prog(seg);
      const a = args(seg);
      if (/^(terraform|tofu|terragrunt)$/.test(p))
        return /(^|\s)destroy(\s|$)/.test(a) || /(^|\s)apply\b.*-destroy\b/.test(a);
      if (p === "pulumi") return /(^|\s)(destroy|down)(\s|$)/.test(a);
      if (p === "cdk" || p === "sst" || p === "serverless" || p === "sls")
        return /(^|\s)(destroy|remove)(\s|$)/.test(a);
      return false;
    },
  },
  {
    id: "cloud-delete",
    action: "ask",
    reason: "deletes cloud resources (servers, databases, buckets, volumes)",
    test: (seg) => {
      const p = prog(seg);
      const a = args(seg);
      if (p === "kubectl" || p === "oc") return /(^|\s)delete(\s|$)/.test(a);
      if (p === "helm") return /(^|\s)(uninstall|delete)(\s|$)/.test(a);
      if (p === "aws")
        return (
          /(^|\s)(delete-[\w-]+|terminate-instances|rb)(\s|$)/.test(a) ||
          /\bs3\s+rm\b.*--recursive/.test(a)
        );
      if (p === "gcloud" || p === "az" || p === "doctl" || p === "linode-cli")
        return /(^|\s)(delete|destroy)(\s|$)/.test(a);
      if (p === "gsutil") return /(^|\s)(rm|rb)(\s|$)/.test(a);
      if (p === "railway") return /(^|\s)(down|delete)(\s|$)/.test(a) || /volume\s+delete/.test(a);
      if (p === "fly" || p === "flyctl") return /(^|\s)(destroy|delete)(\s|$)/.test(a);
      if (p === "heroku") return /(apps:destroy|pg:reset|addons:destroy|destroy)/.test(a);
      if (p === "vercel") return /(^|\s)(remove|rm)(\s|$)/.test(a);
      if (p === "netlify") return /sites:delete/.test(a);
      if (p === "docker" || p === "podman") return /(volume\s+(rm|prune)|system\s+prune)/.test(a);
      return false;
    },
  },
  {
    id: "api-delete",
    action: "ask",
    reason: "sends a delete request to an API",
    test: (seg) => {
      const p = prog(seg);
      if (!/^(curl|wget|http|https|xh)$/.test(p)) return false;
      const a = args(seg);
      return (
        /(-X\s*|--request[=\s]+|--method[=\s]+)DELETE\b/i.test(a) ||
        (/^(http|https|xh)$/.test(p) && seg.argv[1]?.toUpperCase() === "DELETE") ||
        /mutation[\s\S]*?\b\w*(delete|destroy|drop|remove)\w*\s*[({]/i.test(a)
      );
    },
  },
  {
    id: "database-drop",
    action: "ask",
    reason: "drops or wipes database data",
    test: (seg) => {
      const p = prog(seg);
      const a = args(seg);
      if (/^(dropdb|dropuser)$/.test(p)) return true;
      if (p === "redis-cli") return /\bflush(all|db)\b/i.test(a);
      if (p === "prisma") return /migrate\s+reset|--force-reset|--accept-data-loss/.test(a);
      if (p === "supabase") return /db\s+reset/.test(a);
      if (/^(rails|rake)$/.test(p)) return /db:(drop|reset|purge|schema:load)/.test(a);
      if (p === "php" && seg.argv[1] === "artisan") return /migrate:(fresh|reset)|db:wipe/.test(a);
      if (p === "python" || p === "python3") return /manage\.py\s+(flush|reset_db)/.test(a);
      if (DB_CLIENTS.test(p)) return SQL_WIPE.test(a);
      return false;
    },
  },
  {
    id: "git-history-rewrite",
    action: "ask",
    reason: "overwrites shared git history or throws away work",
    test: (seg) => {
      if (prog(seg) !== "git") return false;
      const a = args(seg);
      if (/(^|\s)push(\s|$)/.test(a))
        return (
          /(\s|^)(--force|-f|--mirror)(\s|$)|\s\+[\w/-]+/.test(a) && !/--force-with-lease/.test(a)
        );
      if (/(^|\s)clean(\s|$)/.test(a)) return /-\w*x/.test(a) && /-\w*f/.test(a);
      if (/(^|\s)filter-(branch|repo)(\s|$)/.test(a)) return true;
      return false;
    },
  },
  {
    id: "secret-upload",
    action: "ask",
    reason: "sends a secret file (keys, tokens, .env) over the network",
    test: (seg) => {
      if (!/^(curl|wget|http|https|xh|nc|ncat|scp|rsync|ftp|sftp)$/.test(prog(seg))) return false;
      return seg.argv.some((t) => SECRET_FILE.test(t.replace(/^@/, "").replace(/^[\w-]+=@?/, "")));
    },
  },
  {
    id: "package-publish",
    action: "ask",
    reason: "publishes or removes a package for everyone",
    test: (seg) => {
      const p = prog(seg);
      const a = args(seg);
      if (/^(npm|pnpm|yarn|bun)$/.test(p))
        return /(^|\s)(publish|unpublish|deprecate)(\s|$)/.test(a);
      if (p === "cargo" || p === "gem") return /(^|\s)(publish|push|yank)(\s|$)/.test(a);
      if (p === "twine") return /(^|\s)upload(\s|$)/.test(a);
      return false;
    },
  },
];

const SQL_WIPE =
  /\b(drop\s+(database|schema|table|collection)|truncate\s+(table\s+)?\w|delete\s+from\s+[\w."]+\s*(;|$|"|')|dropDatabase\s*\(|\.drop\s*\()/i;
const SECRET_FILE =
  /(^|\/)(\.env(\.[\w.-]+)?|id_(rsa|ed25519|ecdsa|dsa)|credentials|\.npmrc|\.netrc|\.pypirc|\.git-credentials|[\w.-]+\.pem|[\w.-]+\.key)$/;

/** A quick test for the shell traps and shims: commands that do not match never reach `checkCommand`. */
export const PREFILTER = String.raw`(^|[^[:alnum:]_-])(rm|find|dd|mkfs[.a-z0-9]*|terraform|tofu|terragrunt|pulumi|cdk|sst|serverless|sls|kubectl|oc|helm|aws|gcloud|gsutil|az|doctl|linode-cli|railway|fly|flyctl|heroku|vercel|netlify|docker|podman|curl|wget|http|https|xh|nc|ncat|scp|rsync|ftp|sftp|dropdb|dropuser|redis-cli|prisma|supabase|rails|rake|artisan|manage\.py|psql|mysql|mariadb|sqlite3|duckdb|cockroach|clickhouse|mongosh|mongo|sqlcmd|turso|pscale|neonctl|git|npm|pnpm|yarn|bun|cargo|gem|twine)([^[:alnum:]_-]|$)`;

/**
 * A second quick test: a word that some rule needs. Both tests must pass before the
 * shell starts the checker, so `git status` or `aws s3 ls` cost nothing.
 */
export const DANGER_WORDS = String.raw`(-[a-zA-Z]*[rR]|--recursive|-delete|of=/dev/|destroy|[Dd]elete|DELETE|terminate|uninstall|remove|[[:space:]]rb([[:space:]]|$)|[[:space:]]rm([[:space:]]|$)|[[:space:]]down([[:space:]]|$)|prune|[Dd]rop|DROP|[Tt]runcate|TRUNCATE|[Ff]lush|FLUSH|reset|purge|wipe|fresh|data-loss|schema:load|[[:space:]]-f([[:space:]]|$)|--force|--mirror|[[:space:]]\+|clean|filter-|publish|deprecate|yank|[[:space:]]push([[:space:]]|$)|upload|\.env|id_(rsa|ed25519|ecdsa|dsa)|credentials|\.pem|\.key|rc([[:space:]]|$|")|mkfs|dropdb|dropuser|mutation)`;

/** Decides about one command line, as typed (traps) or as started (shims). */
export function checkCommand(
  text: string,
  context: GuardContext,
  overrides: Record<string, GuardAction> = {},
): Decision | undefined {
  const ctx: Required<GuardContext> = { home: os.homedir(), ...context };
  let worst: Decision | undefined;
  for (const seg of segments(text)) {
    for (const rule of RULES) {
      const action = overrides[rule.id] ?? rule.action;
      if (action === "allow") continue;
      if (!rule.test(seg, ctx)) continue;
      const d: Decision = { rule: rule.id, action, reason: rule.reason, match: seg.raw.trim() };
      if (!worst || (d.action === "block" && worst.action === "ask")) worst = d;
    }
  }
  return worst;
}

const WRAPPERS = new Set([
  "sudo",
  "doas",
  "env",
  "nohup",
  "time",
  "command",
  "exec",
  "nice",
  "ionice",
  "builtin",
  "xargs",
  "caffeinate",
  "stdbuf",
]);
const SHELLS = /^(sh|bash|zsh|dash|ksh|fish)$/;

/** Splits a command line into commands (also inside `sh -c`, `eval`, `$(…)`, backticks). */
export function segments(text: string, depth = 0): Segment[] {
  if (depth > 4) return [];
  const out: Segment[] = [];
  for (const inner of [...text.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)]) {
    out.push(...segments(inner[1] ?? inner[2] ?? "", depth + 1));
  }
  for (const part of splitCommands(text)) {
    let argv = tokens(part);
    // Skip `VAR=x`, `sudo`, `env`, `timeout 10`, `xargs -0` and the like.
    for (;;) {
      while (argv[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) argv = argv.slice(1);
      const head = argv[0] ? path.basename(argv[0]) : "";
      if (WRAPPERS.has(head)) {
        argv = argv.slice(1);
        while (argv[0]?.startsWith("-")) argv = argv.slice(1);
        continue;
      }
      if (head === "timeout") {
        argv = argv
          .slice(1)
          .filter((_, i, all) => i >= all.findIndex((a) => !a.startsWith("-")) + 1);
        continue;
      }
      break;
    }
    if (argv.length === 0) continue;
    const head = path.basename(argv[0] ?? "");
    if (SHELLS.test(head)) {
      const c = argv.findIndex((a, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(a));
      if (c !== -1 && argv[c + 1] !== undefined) {
        out.push(...segments(argv[c + 1] as string, depth + 1));
        continue;
      }
    }
    if (head === "eval") {
      out.push(...segments(argv.slice(1).join(" "), depth + 1));
      continue;
    }
    out.push({ argv, raw: part });
  }
  return out;
}

/** Splits on `;`, `&&`, `||`, `|`, `&` and new lines outside quotes. */
function splitCommands(text: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < text.length) cur += text[++i];
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      cur += ch + text[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (
      ch === ";" ||
      ch === "\n" ||
      ch === "|" ||
      ch === "&" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}"
    ) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Shell words with quotes removed (no expansion, except a leading `~`). */
function tokens(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let started = false;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && /["\\$`]/.test(text[i + 1] ?? "")) cur += text[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      cur += text[++i];
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) out.push(cur);
      cur = "";
      started = false;
      continue;
    }
    if (ch === ">" || ch === "<") {
      // Skip a redirection and its target.
      if (started) out.push(cur);
      cur = "";
      started = false;
      while (text[i + 1] === ">" || text[i + 1] === "&") i++;
      while (/\s/.test(text[i + 1] ?? "")) i++;
      while (i + 1 < text.length && !/\s/.test(text[i + 1] as string)) i++;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

interface RmTarget {
  path: string;
  kind: "inside" | "outside" | "fatal" | "temp" | "unknown";
}

/** What a recursive `rm` (or `find -delete`, `rmdir`) would delete. */
function rmTargets(seg: Segment, ctx: Required<GuardContext>): RmTarget[] {
  const p = prog(seg);
  let targets: string[] = [];
  let filtered = false;
  if (p === "rm") {
    const flags = seg.argv.slice(1).filter((a) => a.startsWith("-") && a !== "--");
    const recursive = flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === "--recursive");
    if (!recursive) return [];
    const dd = seg.argv.indexOf("--");
    targets = seg.argv.slice(1).filter((a, i) => (dd !== -1 && i + 1 > dd) || !a.startsWith("-"));
  } else if (p === "find" && seg.argv.includes("-delete")) {
    // The folders come before the first option: `find build -name x -delete`.
    const first = seg.argv.findIndex((a, i) => i > 0 && a.startsWith("-"));
    targets = seg.argv.slice(1, first === -1 ? undefined : first);
    if (targets.length === 0) targets = ["."];
    // `find . -name '*.tmp' -delete` removes some files, not the folder itself.
    const tests = seg.argv.slice(first === -1 ? seg.argv.length : first);
    filtered = tests.some(
      (a, i) => FIND_TESTS.test(a) && !(/^-i?name$/.test(a) && /^\*?$/.test(tests[i + 1] ?? "*")),
    );
  } else {
    return [];
  }
  return targets.map((t) => {
    const c = classify(t, ctx);
    if (!filtered || c.kind !== "fatal") return c;
    // Some files of a big folder: inside the project undo can fix it; elsewhere ask first.
    if (inside(path.join(ctx.root, ".bodycam"), c.path)) return c;
    return { path: c.path, kind: c.path === ctx.root ? "inside" : "outside" };
  });
}

const FIND_TESTS =
  /^-(i?name|i?path|i?wholename|i?regex|type|[acm](min|time)|newer\w*|size|empty|user|group|perm|links)$/;

function classify(raw: string, ctx: Required<GuardContext>): RmTarget {
  let t = raw;
  if (t === "~" || t.startsWith("~/")) t = ctx.home + t.slice(1);
  t = t.replace(/^\$\{?HOME\}?(?=\/|$)/, ctx.home);
  if (/\$/.test(t)) return { path: raw, kind: "unknown" }; // the shim sees it expanded
  // A glob deletes what is in its folder: `dir/*` acts on `dir`.
  const glob = /[*?[]/.test(t);
  const folder = glob ? t.replace(/\/?[^/]*[*?[].*$/, "") || (t.startsWith("/") ? "/" : ".") : t;
  const abs = path.resolve(ctx.cwd, folder);
  // `rm -rf *` in the project leaves .bodycam (globs skip dot files): undo can fix it.
  const holdsProject = inside(abs, ctx.root) && !(glob && abs === ctx.root);
  if (holdsProject || inside(abs, ctx.home)) return { path: abs, kind: "fatal" };
  if (inside(path.join(ctx.root, ".bodycam"), abs)) return { path: abs, kind: "fatal" };
  if (inside(ctx.root, abs)) return { path: abs, kind: "inside" };
  const temps = [
    os.tmpdir(),
    "/tmp",
    "/var/tmp",
    "/private/tmp",
    "/private/var/folders",
    "/var/folders",
  ];
  if (temps.some((d) => inside(d, abs))) return { path: abs, kind: "temp" };
  return { path: abs, kind: "outside" };
}

/** True when `child` is `parent` or inside it. */
function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
