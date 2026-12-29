import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import schema from "./fixtures/profile-photos-schema.json";
import type { QueryValue, WriteDatabase } from "../src/server/database";

vi.mock("server-only", () => ({}));
vi.mock("../src/server/database", () => ({ withWriteDatabase: vi.fn() }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

import { withWriteDatabase } from "../src/server/database";
import { flushPhotoCleanup, queuePhotoCleanup } from "../src/server/photo-cleanup";

const now = new Date("2026-01-02T03:04:05.987Z");
let root: string;
let sqlite: Database.Database;
let database: WriteDatabase;
let queries: string[];
const photoPath = () => `profile-photos/${randomUUID()}.jpg`;
const jobs = () => sqlite.prepare("SELECT path,created_at,last_attempted_at FROM profile_photo_cleanup ORDER BY path").all();

async function file(path = photoPath()) {
  await fs.writeFile(join(root, "var", "uploads", path), "synthetic photo", { flag: "wx" });
  return path;
}

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "ndolo-photo-cleanup-"));
  await fs.mkdir(join(root, "var", "uploads", "profile-photos"), { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(root);
  sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec("CREATE TABLE users (id INTEGER PRIMARY KEY)");
  sqlite.exec("CREATE TABLE profile_photos (id INTEGER PRIMARY KEY, profile_id INTEGER, path TEXT NOT NULL, thumbnail_path TEXT)");
  for (const sql of schema.schema) sqlite.exec(sql);
  queries = [];
  database = {
    dialect: "sqlite",
    async all<T extends Record<string, unknown>>(sql: string, params: QueryValue[] = []) {
      queries.push(sql);
      // The MySQL SQL-shape test uses SQLite only as a deterministic test double.
      return sqlite.prepare(sql.replace(/ FOR UPDATE$/, "")).all(...params) as T[];
    },
    async run(sql, params = []) {
      queries.push(sql);
      return Number(sqlite.prepare(sql).run(...params).changes);
    },
  };
  vi.mocked(withWriteDatabase).mockImplementation(async (work) => {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const result = await work(database);
      sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  });
});

afterEach(async () => {
  sqlite.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(withWriteDatabase).mockReset();
  // This entire directory was created by this test, never the workspace upload root.
  await fs.rm(root, { recursive: true, force: true });
  vi.mocked(fs.rm).mockClear();
});

it("queues only generated local v4 UUID JPEGs, deduplicating without changing the first timestamp", async () => {
  const path = photoPath();
  const thumb = path.replace(".jpg", "-thumb.jpg");
  await queuePhotoCleanup(database, [path, thumb, path, null, "profile-photos/main.jpg", "../outside.jpg",
    `/${path}`, `${path}\n`, path.replace("/", "\\"), path.toUpperCase(),
    `https://example.invalid/${path}`, "profile-photos/00000000-0000-1000-8000-000000000000.jpg"], now);
  await queuePhotoCleanup(database, [path], new Date("2027-01-01T00:00:00Z"));
  expect(jobs()).toEqual([path, thumb].sort().map((path) => ({ path, created_at: "2026-01-02 03:04:05.987000", last_attempted_at: null })));
  expect(fs.rm).not.toHaveBeenCalled();
});

it("uses an idempotent MySQL insert without INSERT IGNORE hiding storage errors", async () => {
  const run = vi.fn().mockResolvedValue(1);
  const path = photoPath();
  await queuePhotoCleanup({ ...database, dialect: "mysql", run }, [path, path], now);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    "INSERT INTO profile_photo_cleanup (path, created_at) VALUES (?, ?) ON DUPLICATE KEY UPDATE path = VALUES(path)",
    [path, "2026-01-02 03:04:05.987000"],
  );
});

it("propagates queue failures so the caller's metadata transaction rolls back", async () => {
  const path = photoPath();
  sqlite.prepare("INSERT INTO profile_photos (id,path) VALUES (1,?)").run(path);
  sqlite.exec("CREATE TRIGGER fail_queue BEFORE INSERT ON profile_photo_cleanup BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
  await expect(withWriteDatabase(async (db) => {
    await db.run("DELETE FROM profile_photos WHERE id = 1");
    await queuePhotoCleanup(db, [path], now);
  })).rejects.toThrow();
  expect(sqlite.prepare("SELECT id FROM profile_photos").all()).toEqual([{ id: 1 }]);
  expect(jobs()).toEqual([]);
});

it("stores multiple commit proofs per user and enforces the owner foreign key", () => {
  sqlite.exec("INSERT INTO users (id) VALUES (1)");
  const insert = sqlite.prepare("INSERT INTO profile_photo_operations (id,user_id,created_at) VALUES (?,?,?)");
  const id = randomUUID();
  insert.run(id, 1, now.toISOString());
  insert.run(randomUUID(), 1, now.toISOString());
  expect(() => insert.run(id, 1, now.toISOString())).toThrow();
  expect(() => insert.run(randomUUID(), 2, now.toISOString())).toThrow();
  expect(() => insert.run(randomUUID(), null, now.toISOString())).toThrow();
  sqlite.exec("DELETE FROM users");
  expect(sqlite.prepare("SELECT id FROM profile_photo_operations").all()).toEqual([]);
});

it("flushes an empty queue with READ COMMITTED and no filesystem changes", async () => {
  expect(await flushPhotoCleanup()).toEqual({ processed: 0, deferred: 0 });
  expect(withWriteDatabase).toHaveBeenCalledWith(expect.any(Function), "READ COMMITTED");
  expect(fs.rm).not.toHaveBeenCalled();
});

it("removes an unreferenced image and thumbnail and retires already missing files", async () => {
  const path = await file();
  const thumb = await file(path.replace(".jpg", "-thumb.jpg"));
  const missing = photoPath();
  await queuePhotoCleanup(database, [path, thumb, missing], now);
  expect(await flushPhotoCleanup()).toEqual({ processed: 3, deferred: 0 });
  expect(jobs()).toEqual([]);
  for (const name of [path, thumb]) await expect(fs.stat(join(root, "var", "uploads", name))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await flushPhotoCleanup()).toEqual({ processed: 0, deferred: 0 });
});

it("processes at most 24 jobs and leaves later files and jobs untouched", async () => {
  const paths = await Promise.all(Array.from({ length: 26 }, () => file()));
  await queuePhotoCleanup(database, paths, now);
  expect(await flushPhotoCleanup()).toEqual({ processed: 24, deferred: 0 });
  const remaining = jobs() as { path: string }[];
  expect(remaining).toHaveLength(2);
  expect(fs.rm).toHaveBeenCalledTimes(24);
  for (const { path } of remaining) expect(await fs.readFile(join(root, "var", "uploads", path), "utf8")).toBe("synthetic photo");
  expect(await flushPhotoCleanup()).toEqual({ processed: 2, deferred: 0 });
});

it("preserves both metadata path columns, including shared references from another profile", async () => {
  const path = await file();
  const thumb = await file();
  sqlite.prepare("INSERT INTO profile_photos (id,profile_id,path,thumbnail_path) VALUES (1,10,?,?)").run(path, thumb);
  sqlite.prepare("INSERT INTO profile_photos (id,profile_id,path) VALUES (2,20,?)").run(path);
  await queuePhotoCleanup(database, [path, thumb], now);
  expect(await flushPhotoCleanup()).toEqual({ processed: 0, deferred: 2 });
  expect(fs.rm).not.toHaveBeenCalled();
  sqlite.exec("DELETE FROM profile_photos WHERE id = 1");
  expect(await flushPhotoCleanup()).toEqual({ processed: 1, deferred: 1 });
  expect(await fs.readFile(join(root, "var", "uploads", path), "utf8")).toBe("synthetic photo");
  sqlite.exec("DELETE FROM profile_photos");
  expect(await flushPhotoCleanup()).toEqual({ processed: 1, deferred: 0 });
});

it.each(["unlink failures", "metadata references"])("rotates more than 24 persistent %s so later healthy jobs run on the next flush", async (reason) => {
  const blocked = await Promise.all(Array.from({ length: 26 }, () => file()));
  const healthy = await Promise.all(Array.from({ length: 2 }, () => file()));
  await queuePhotoCleanup(database, blocked, now);
  await queuePhotoCleanup(database, healthy, new Date(now.getTime() + 1000));
  if (reason === "metadata references") {
    const insert = sqlite.prepare("INSERT INTO profile_photos (path) VALUES (?)");
    for (const path of blocked) insert.run(path);
  } else {
    const blockedFiles = new Set(blocked.map((path) => join(root, "var", "uploads", path)));
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.rm).mockImplementation(async (target, options) => {
      if (blockedFiles.has(String(target))) throw new Error("synthetic persistent unlink failure");
      await actual.rm(target, options);
    });
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-03T00:00:00Z"));
  expect(await flushPhotoCleanup()).toEqual({ processed: 0, deferred: 24 });
  expect(sqlite.prepare("SELECT COUNT(*) AS count FROM profile_photo_cleanup WHERE last_attempted_at = ?")
    .get("2026-01-03 00:00:00.000000")).toEqual({ count: 24 });
  const afterFirst = jobs();
  await queuePhotoCleanup(database, [...blocked, ...healthy], new Date("2026-02-01T00:00:00Z"));
  expect(jobs()).toEqual(afterFirst);
  for (const path of healthy) expect(await fs.readFile(join(root, "var", "uploads", path), "utf8")).toBe("synthetic photo");

  vi.setSystemTime(new Date("2026-01-03T00:00:01Z"));
  expect(await flushPhotoCleanup()).toEqual({ processed: 2, deferred: 22 });
  expect(jobs()).toHaveLength(26);
  expect(sqlite.prepare("SELECT DISTINCT created_at FROM profile_photo_cleanup").all())
    .toEqual([{ created_at: "2026-01-02 03:04:05.987000" }]);
  expect(sqlite.prepare("SELECT COUNT(*) AS count FROM profile_photo_cleanup WHERE last_attempted_at = ?")
    .get("2026-01-03 00:00:01.000000")).toEqual({ count: 22 });
  for (const path of healthy) await expect(fs.stat(join(root, "var", "uploads", path))).rejects.toMatchObject({ code: "ENOENT" });
  for (const path of blocked) expect(await fs.readFile(join(root, "var", "uploads", path), "utf8")).toBe("synthetic photo");
});

it("locks MySQL jobs and current metadata references before unlinking", async () => {
  const path = await file();
  await queuePhotoCleanup(database, [path], now);
  queries.length = 0;
  database.dialect = "mysql";
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.rm).mockImplementationOnce(async (target, options) => {
    expect(queries).toEqual([
      "SELECT path FROM profile_photo_cleanup ORDER BY COALESCE(last_attempted_at, created_at), path LIMIT 24 FOR UPDATE",
      "SELECT id FROM profile_photos WHERE path = ? OR thumbnail_path = ? FOR UPDATE",
    ]);
    await actual.rm(target, options);
  });
  expect(await flushPhotoCleanup()).toEqual({ processed: 1, deferred: 0 });
  expect(queries[2]).toBe("DELETE FROM profile_photo_cleanup WHERE path = ?");
});

it("keeps a failed unlink queued and retries it successfully without throwing or logging", async () => {
  const path = await file();
  await queuePhotoCleanup(database, [path], now);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(fs.rm).mockRejectedValueOnce(new Error("sensitive synthetic disk failure"));
  expect(await flushPhotoCleanup()).toEqual({ processed: 0, deferred: 1 });
  expect(jobs()).toHaveLength(1);
  expect(await fs.readFile(join(root, "var", "uploads", path), "utf8")).toBe("synthetic photo");
  expect(await flushPhotoCleanup()).toEqual({ processed: 1, deferred: 0 });
  expect(log).not.toHaveBeenCalled();
});

it("invalidates unknown persisted jobs without touching legacy or outside files", async () => {
  const outside = join(root, "outside.jpg");
  await fs.writeFile(outside, "untouched");
  await fs.writeFile(join(root, "var", "uploads", "profile-photos", "legacy.jpg"), "legacy");
  const insert = sqlite.prepare("INSERT INTO profile_photo_cleanup (path,created_at) VALUES (?,?)");
  for (const path of [outside, "../../outside.jpg", "profile-photos/legacy.jpg", `${photoPath()}\n`]) insert.run(path, now.toISOString());
  expect(await flushPhotoCleanup()).toEqual({ processed: 4, deferred: 0 });
  expect(fs.rm).not.toHaveBeenCalled();
  expect(await fs.readFile(outside, "utf8")).toBe("untouched");
  expect(await fs.readFile(join(root, "var", "uploads", "profile-photos", "legacy.jpg"), "utf8")).toBe("legacy");
});

it("does not follow a symlinked photo directory", async () => {
  const directory = join(root, "var", "uploads", "profile-photos");
  await fs.rmdir(directory);
  const target = join(root, "other-files");
  await fs.mkdir(target);
  await fs.symlink(target, directory, process.platform === "win32" ? "junction" : "dir");
  const path = await file();
  await queuePhotoCleanup(database, [path], now);
  expect(await flushPhotoCleanup()).toEqual({ processed: 0, deferred: 1 });
  expect(fs.rm).not.toHaveBeenCalled();
  expect(await fs.readFile(join(target, path.slice("profile-photos/".length)), "utf8")).toBe("synthetic photo");
});

it("keeps the job on database failure after unlink so a subsequent flush can retire it", async () => {
  const path = await file();
  await queuePhotoCleanup(database, [path], now);
  sqlite.exec("CREATE TRIGGER fail_retire BEFORE DELETE ON profile_photo_cleanup BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
  expect(await flushPhotoCleanup()).toEqual({ processed: 0, deferred: 1 });
  expect(jobs()).toHaveLength(1);
  sqlite.exec("DROP TRIGGER fail_retire");
  expect(await flushPhotoCleanup()).toEqual({ processed: 1, deferred: 0 });
});

it("suppresses database outages and uncertain commit errors", async () => {
  vi.mocked(withWriteDatabase).mockRejectedValueOnce(new Error("sensitive connection failure"));
  await expect(flushPhotoCleanup()).resolves.toEqual({ processed: 0, deferred: 0 });
  await queuePhotoCleanup(database, [photoPath()], now);
  const transaction = vi.mocked(withWriteDatabase).getMockImplementation()!;
  vi.mocked(withWriteDatabase).mockImplementationOnce(async (work, isolation) => {
    await transaction(work, isolation);
    throw new Error("synthetic lost commit acknowledgement");
  });
  expect(await flushPhotoCleanup()).toEqual({ processed: 0, deferred: 1 });
});
