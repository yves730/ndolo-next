import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/public-references.json";
import schema from "../contracts/lookup-responses.schema.json";
import openapi from "../contracts/openapi.json";

vi.mock("server-only", () => ({}));

import { GET as interests } from "@/app/api/v1/interests/route";
import { GET as traits } from "@/app/api/v1/personality-traits/route";
import { GET as denominations } from "@/app/api/v1/denominations/route";
import { withReadOnlyDatabase } from "@/server/sqlite";

const ajv = new Ajv2020({ strict: true, allErrors: true }).addSchema(schema);
const endpoints = [
  { path: "/api/v1/interests", get: interests, table: "interests", definition: "interestsResponse" },
  { path: "/api/v1/personality-traits", get: traits, table: "personality_traits", definition: "personalityTraitsResponse" },
  { path: "/api/v1/denominations", get: denominations, table: "denominations", definition: "denominationsResponse" },
] as const;
let directory: string;
let path: string;

function execute(sql: string) {
  const database = new Database(path);
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-lookups-"));
  path = join(directory, "recipe.sqlite");
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  execute(`BEGIN;\n${[...fixture.schema, ...fixture.data].join(";\n")};\nCOMMIT`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe.each(endpoints)("SQLite public reference $path", (endpoint) => {
  it("serves its strict, public OpenAPI success contract", async () => {
    const operation = openapi.paths[endpoint.path].get;
    const reference = operation.responses["200"].content["application/json"].schema.$ref;
    expect(operation.security).toEqual([]);
    expect(reference).toBe(`./lookup-responses.schema.json#/$defs/${endpoint.definition}`);
    const validate = ajv.getSchema(`${schema.$id}#/$defs/${endpoint.definition}`)!;
    const response = await endpoint.get();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ data: [] })).toBe(false);
    expect(validate({ success: true, data: [], meta: {} })).toBe(false);
  });

  it("returns an empty success only for an empty source", async () => {
    // Remove dependants first; denomination foreign keys remain enabled.
    execute("DELETE FROM denomination_practices; DELETE FROM churches; DELETE FROM profiles;");
    execute(`DELETE FROM ${endpoint.table}`);
    const response = await endpoint.get();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: [] });
  });

  it.each(["missing file", "missing table", "unsafe ID"])("fails safely for %s", async (failure) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    if (failure === "missing file") {
      vi.stubEnv("DB_DATABASE", join(directory, "absent.sqlite"));
    } else if (failure === "missing table") {
      const empty = new Database(join(directory, "empty.sqlite"));
      empty.close();
      vi.stubEnv("DB_DATABASE", join(directory, "empty.sqlite"));
    } else {
      const target = endpoint.table === "denominations" ? 12 : endpoint.table === "interests" ? 42 : 7;
      execute(`UPDATE ${endpoint.table} SET id = 9007199254740992 WHERE id = ${target}`);
    }
    const response = await endpoint.get();
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(log).toHaveBeenCalledTimes(1);
  });
});

it("keeps inactive interests, orders category/name, preserves nulls and microseconds", async () => {
  expect(await (await interests()).json()).toEqual({ success: true, data: [
    { id: 8, name: "Art", category: "culture", icon: "book", createdAt: null },
    { id: 42, name: "Lecture", category: "culture", icon: null, createdAt: "2026-01-02T03:04:05.123456Z" },
    { id: 71, name: "Course", category: "sport", icon: null, createdAt: null },
  ] });
});

it("preserves trait emoji, IDs and label ordering without timestamps", async () => {
  expect(await (await traits()).json()).toEqual({ success: true, data: [
    { id: 7, label: "Calme", emoji: "\ud83c\udf3f" },
    { id: 41, label: "Sociable", emoji: "\ud83d\ude0a" },
  ] });
});

it("filters and orders denominations, counts soft-deletes and preserves related practices", async () => {
  const body = await (await denominations()).json();
  expect(body.data.map((row: { id: number }) => row.id)).toEqual([12, 14, 30]);
  expect(body.data[0]).toMatchObject({ practices: [], description: null, created_at: null, total_members: 0 });
  const denomination = body.data[2];
  expect(denomination).toMatchObject({
    id: 30, display_name: "Communaute B", founded_year: "1900",
    beliefs: "Texte de croyances", churches_count: 3, profiles_count: 2,
    total_members: 5, active_churches_count: 2, verified_churches_count: 2,
    created_at: "2026-01-02T03:04:05.000000Z", updated_at: null,
  });
  expect(denomination.practices).toHaveLength(2);
  expect(denomination.practices).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 6, is_active: true, created_at: "2026-01-02T03:04:05.123456Z", pivot: { denomination_id: 30, church_practice_id: 6 } }),
    expect.objectContaining({ id: 9, is_active: false, pivot: { denomination_id: 30, church_practice_id: 9 } }),
  ]));
  expect(denomination).not.toHaveProperty("deleted_at");
});

it("normalizes an explicitly zoned timestamp without losing microseconds", async () => {
  execute("UPDATE interests SET created_at = '2026-01-02T03:04:05.123456+02:00' WHERE id = 42");
  expect((await (await interests()).json()).data[1].createdAt).toBe("2026-01-02T01:04:05.123456Z");
});

it.each(["invalid", "2026-02-30 03:04:05", "2025-02-29 03:04:05", "2026-01-02 24:00:00"])("rejects invalid date %s without returning partial success", async (value) => {
  const database = new Database(path);
  try {
    database.prepare("UPDATE interests SET created_at = ? WHERE id = 42").run(value);
  } finally {
    database.close();
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect((await interests()).status).toBe(503);
});

it("accepts a real leap day", async () => {
  execute("UPDATE interests SET created_at = '2024-02-29 03:04:05' WHERE id = 42");
  expect((await (await interests()).json()).data[1].createdAt).toBe("2024-02-29T03:04:05.000000Z");
});

it("uses genuinely read-only SQLite connections", () => {
  expect(() => withReadOnlyDatabase((database) => database.exec("DELETE FROM interests"))).toThrow();
  expect(withReadOnlyDatabase((database) => database.prepare("SELECT COUNT(*) AS count FROM interests").get())).toEqual({ count: 3 });
});
