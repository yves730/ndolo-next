import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../contracts/professions-response.schema.json";

// This Next.js build-time boundary is not needed by the Node integration runner.
vi.mock("server-only", () => ({}));

import { GET } from "@/app/api/v1/professions/route";

const validate = new Ajv2020({ strict: true }).compile(schema);
let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-professions-"));
  path = join(directory, "recipe.sqlite");
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

function createDatabase(rows: [number, string][] = []) {
  const database = new Database(path);
  try {
    database.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT)");
    const insert = database.prepare("INSERT INTO professions (id, name) VALUES (?, ?)");
    for (const row of rows) insert.run(...row);
  } finally {
    database.close();
  }
}

describe("Professions route with a real isolated SQLite database", () => {
  it("returns stored IDs and names in SQLite order without timestamps", async () => {
    createDatabase([[103, "Medecin"], [7, "Ingenieur"], [42, "Architecte"]]);

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toEqual({ data: [
      { id: 42, name: "Architecte" },
      { id: 7, name: "Ingenieur" },
      { id: 103, name: "Medecin" },
    ] });
    expect(validate(body)).toBe(true);

    const database = new Database(path, { readonly: true });
    try {
      expect(database.prepare("SELECT COUNT(*) AS count FROM professions").get()).toEqual({ count: 3 });
    } finally {
      database.close();
    }
  });

  it("returns a successful empty list only when the table is actually empty", async () => {
    createDatabase();
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [] });
  });

  it("preserves accented names and the default SQLite binary collation", async () => {
    createDatabase([[2, "\u00c9ducateur"], [9, "Zoologiste"], [4, "Architecte"]]);
    expect(await (await GET()).json()).toEqual({ data: [
      { id: 4, name: "Architecte" },
      { id: 9, name: "Zoologiste" },
      { id: 2, name: "\u00c9ducateur" },
    ] });
  });

  it.each(["missing file", "missing table", "unsafe ID", "corrupted file", "empty path"])(
    "fails closed for %s without exposing internal details",
    async (failure) => {
      if (failure === "missing table") {
        const database = new Database(path);
        database.close();
      } else if (failure === "unsafe ID") {
        createDatabase([[Number.MAX_SAFE_INTEGER + 1, "Architecte"]]);
      } else if (failure === "corrupted file") {
        const { writeFileSync } = await import("node:fs");
        writeFileSync(path, "This is not a SQLite database");
      } else if (failure === "empty path") {
        vi.stubEnv("DB_DATABASE", "");
      }
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const response = await GET();

      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ message: "Service temporarily unavailable" });
      expect(log).toHaveBeenCalledWith("Professions reference data unavailable");
    },
  );
});
