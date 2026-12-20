import { expect, test } from "vitest";
import { LOG_SCHEMA_VERSION } from "./index.js";

test("exports the log schema version", () => {
  expect(LOG_SCHEMA_VERSION).toBe(1);
});
