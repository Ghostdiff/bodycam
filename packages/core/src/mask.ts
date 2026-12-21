const MASK = "•••";

const PATTERNS: RegExp[] = [
  // Well-known token formats.
  /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(xox[abprs]-[A-Za-z0-9-]{10,})/g,
  /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
  /\b(AIza[0-9A-Za-z_-]{30,})/g,
  /\b(glpat-[A-Za-z0-9_-]{20,})/g,
  /\b(npm_[A-Za-z0-9]{30,})/g,
  /\b((?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,})/g,
  /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
  // Authorization headers.
  /\b(?:authorization|x-api-key|api-key)\s*:\s*(?:bearer\s+|basic\s+|token\s+)?([^\s'"]+)/gi,
  /\b(?:bearer)\s+([A-Za-z0-9._~+/=-]{12,})/gi,
  // NAME=value where NAME looks secret.
  /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?)[A-Za-z0-9_]*\s*[=:]\s*["']?([^\s"';&|]+)/gi,
  // --password value / -p value style flags.
  /--(?:password|token|secret|api-key)[= ]["']?([^\s"']+)/gi,
  // user:password@host in URLs.
  /\/\/[^/\s:@]+:([^/\s@]+)@/g,
];

/** Hides secret values in text before it is written to the session log. */
export function maskSecrets(text: string): string {
  let out = text;
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, (whole: string, secret: string | undefined) =>
      secret && secret !== MASK ? whole.replace(secret, MASK) : whole,
    );
  }
  return out.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    `[private key ${MASK}]`,
  );
}
