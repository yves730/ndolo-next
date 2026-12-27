import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { withReadOnlyDatabase } from "@/server/sqlite";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-db-config-"));
  const path = join(directory, "recipe.sqlite");
  new Database(path).close();
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_CONNECTION", undefined);
  vi.stubEnv("DB_FOREIGN_KEYS", undefined);
  vi.stubEnv("DB_URL", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("uses SQLite with foreign keys enabled by default", () => {
  expect(withReadOnlyDatabase((database) => database.pragma("foreign_keys", { simple: true }))).toBe(1);
});

it.each([["true", 1], ["1", 1], ["false", 0], ["0", 0]] as const)(
  "respects DB_FOREIGN_KEYS=%s on the opened connection",
  (value, expected) => {
    vi.stubEnv("DB_FOREIGN_KEYS", value);
    expect(withReadOnlyDatabase((database) => database.pragma("foreign_keys", { simple: true }))).toBe(expected);
  },
);

it.each([
  ["DB_CONNECTION", "mysql"],
  ["DB_CONNECTION", ""],
  ["DB_DATABASE", ""],
  ["DB_FOREIGN_KEYS", "maybe"],
  ["DB_URL", "sqlite:///synthetic-only.sqlite"],
])("rejects unsupported or invalid %s instead of silently using recipe data", (key, value) => {
  vi.stubEnv(key, value);
  expect(() => withReadOnlyDatabase(() => true)).toThrow();
});
