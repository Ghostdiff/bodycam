import { describe, expect, test } from "vitest";
import { maskSecrets } from "./mask.js";

describe("maskSecrets", () => {
  test.each([
    ["export API_TOKEN=supersecret123", "export API_TOKEN=•••"],
    ["AWS_SECRET_ACCESS_KEY=abc/def+ghi", "AWS_SECRET_ACCESS_KEY=•••"],
    [
      'curl -H "Authorization: Bearer abcdefghijklmnop1234" x',
      'curl -H "Authorization: Bearer •••" x',
    ],
    ["psql postgres://admin:hunter2@db/app", "psql postgres://admin:•••@db/app"],
    ["key AKIAABCDEFGHIJKLMNOP here", "key ••• here"],
    ["sk-ant-api03-abcdefghijklmnopqrstuv", "•••"],
    ["ghp_abcdefghijklmnopqrstuvwxyz0123", "•••"],
    ["mysql --password=hunter2 db", "mysql --password=••• db"],
  ])("%s", (input, expected) => {
    expect(maskSecrets(input)).toBe(expected);
  });

  test("leaves normal commands alone", () => {
    for (const cmd of [
      "rm -rf dist",
      "git commit -m 'fix token parsing'",
      "npm test",
      "cat .env",
    ]) {
      expect(maskSecrets(cmd)).toBe(cmd);
    }
  });

  test("hides private keys", () => {
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
    expect(maskSecrets(`echo "${key}"`)).toBe('echo "[private key •••]"');
  });
});
