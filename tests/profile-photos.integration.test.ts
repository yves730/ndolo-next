import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import { authSchema } from "./support/sanctum-schema";

vi.mock("server-only", () => ({}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

import * as storage from "@/server/database";
import * as images from "@/server/registration-photos";
import { mutateOwnPhotos } from "@/server/profile-photos";
import { PhotoMutationError } from "@/server/photo-input";
import { handlePhotoMutation } from "@/server/photo-handler";
import { flushPhotoCleanup } from "@/server/photo-cleanup";
import { getOwnProfile } from "@/server/profile";

const now = new Date("2026-01-02T03:04:05.987Z");
const time = "2026-01-02 03:04:05.987000";
const secret = "synthetic-photo-mutation";
const credential = `101|${secret}`;
const root = resolve(process.cwd(), "var", "uploads");
const preparations: Awaited<ReturnType<typeof images.prepareRegistrationPhotos>>[] = [];
let directory: string;
let path: string;
let png: Buffer;

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}

function state() {
  return database((db) => Object.fromEntries([
    "profiles", "profile_photos", "profile_photo_operations", "profile_photo_cleanup", "users", "personal_access_tokens",
  ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()])));
}

function photos() {
  return database((db) => db.prepare("SELECT * FROM profile_photos WHERE profile_id=801 ORDER BY `order`,id").all()) as {
    id: number; path: string; thumbnail_path: string | null; is_main: number; order: number;
  }[];
}

function upload(count = 1) {
  return mutateOwnPhotos(credential, { kind: "upload", photos: Array.from({ length: count }, () => ({ data: png.toString("base64") })) }, now);
}

function request(kind: "upload" | "delete" | "main" | "reorder", body?: unknown, token: string | null = credential) {
  const headers: Record<string, string> = token === null ? {} : { Authorization: `Bearer ${token}` };
  let payload: FormData | string | undefined;
  if (kind === "upload") {
    const form = new FormData();
    form.append("photos[]", new Blob([new Uint8Array(png)], { type: "image/png" }), "../../ignored.png");
    payload = form;
  } else if (kind === "reorder") {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  return new Request("http://localhost:3000/api/v1/profile/photos", {
    method: kind === "upload" ? "POST" : kind === "delete" ? "DELETE" : "PUT", headers, body: payload,
  });
}

async function expectFiles(present: boolean) {
  expect(preparations.length).toBeGreaterThan(0);
  for (const prepared of preparations) for (const row of prepared.rows) {
    for (const name of [row.path, row.thumbnailPath]) {
      if (present) expect((await fs.stat(resolve(root, name))).isFile()).toBe(true);
      else await expect(fs.stat(resolve(root, name))).rejects.toMatchObject({ code: "ENOENT" });
    }
  }
}

beforeAll(async () => {
  png = await sharp({ create: { width: 600, height: 500, channels: 3, background: "#2468ac" } }).png().toBuffer();
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-profile-photos-"));
  path = join(directory, "photos.sqlite");
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path,
    DB_FOREIGN_KEYS: "true", APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX"]) vi.stubEnv(key, undefined);
  const db = new Database(path);
  try {
    db.pragma("foreign_keys = ON");
    db.exec("BEGIN");
    db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
    db.exec("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...references.data, ...me.data]) db.exec(sql);
    db.prepare(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
      .run("Modules\\Core\\Models\\User", createHash("sha256").update(secret).digest("hex"));
    db.exec(`INSERT INTO profile_photos (id,profile_id,path,is_main,\`order\`,created_at,updated_at)
      VALUES (9100,802,'profile-photos/foreign.jpg',1,0,'2026-01-01','2026-01-01')`);
    db.exec("COMMIT");
  } finally { db.close(); }
  const prepare = images.prepareRegistrationPhotos;
  vi.spyOn(images, "prepareRegistrationPhotos").mockImplementation(async (input) => {
    const prepared = await prepare(input);
    preparations.push(prepared);
    return prepared;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.rm).mockImplementation(actual.rm);
  // Discard only preparations owned by this test, never scan/sweep workspace uploads.
  for (const prepared of preparations.splice(0)) await prepared.discard();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("own profile photo mutations on isolated SQLite", () => {
  it("uploads a fresh collection and appends new-first aliases without persisting response order", async () => {
    database((db) => db.exec("DELETE FROM profile_photos WHERE profile_id=801"));
    const first = await upload(2);
    expect(first.photo_count).toBe(2);
    expect(first.photos.map((photo) => [photo.order, photo.isMain])).toEqual([[0, true], [1, false]]);
    const response = await handlePhotoMutation(request("upload"), "upload");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(body).toMatchObject({ success: true, message: expect.any(String), data: { photo_count: 3 } });
    expect(body.data.photos.map((photo: { order: number }) => photo.order)).toEqual([2, 0, 1]);
    expect(body.data.photos.slice(1).map((photo: { id: number }) => photo.id)).toEqual(first.photos.map((photo) => photo.id));
    for (const photo of body.data.photos) {
      expect(photo.thumbnail_url).toBe(photo.thumbnailUrl);
      expect(photo.is_main).toBe(photo.isMain);
      expect(photo).toMatchObject({ id: expect.any(Number), url: expect.any(String), createdAt: expect.any(String) });
      expect(photo).not.toHaveProperty("path");
      expect(photo).not.toHaveProperty("thumbnail_path");
    }
    const profile = await getOwnProfile(credential, now);
    expect(profile.photos.map((photo) => photo.order)).toEqual([0, 1, 2]);
    expect(profile.photos[0]).toMatchObject({ id: first.photos[0].id, isMain: true });
    expect(profile.photos[0]).not.toHaveProperty("is_main");
    expect(profile.photos[0]).not.toHaveProperty("thumbnail_url");
    expect(photos().map((photo) => photo.order)).toEqual([0, 1, 2]);
    for (const prepared of preparations) for (const row of prepared.rows) {
      expect(row.path).toMatch(/^profile-photos\/[0-9a-f-]{36}\.jpg$/);
      const image = await sharp(await fs.readFile(resolve(root, row.path))).metadata();
      expect(image).toMatchObject({ format: "jpeg", width: 600, height: 500 });
      expect(image.exif).toBeUndefined();
      expect(await sharp(await fs.readFile(resolve(root, row.thumbnailPath))).metadata())
        .toMatchObject({ format: "jpeg", width: 400, height: 400 });
    }
    expect(JSON.stringify(body)).not.toMatch(/SYNTHETIC_|synthetic-photo-mutation|Bob Private|var[\\/]uploads/);
  });

  it("allows exactly six photos and rejects an over-quota batch atomically before preparing files", async () => {
    await upload(3);
    const before = state();
    const prepared = preparations.length;
    await expect(upload(2)).rejects.toBeInstanceOf(PhotoMutationError);
    expect(state()).toEqual(before);
    expect(preparations).toHaveLength(prepared);
    expect((await upload()).photo_count).toBe(6);
    const full = state();
    await expect(upload()).rejects.toMatchObject({ status: 422, body: { errors: { photos: expect.any(Array) } } });
    expect(state()).toEqual(full);
  });

  it("returns private 401/404 responses for invalid tokens, missing own profiles and foreign photos without activity", async () => {
    for (const token of [null, "101|wrong", "999|unknown"]) {
      const before = state();
      const response = await handlePhotoMutation(request("upload", undefined, token), "upload");
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(state()).toEqual(before);
    }
    for (const kind of ["delete", "main"] as const) {
      const before = state();
      const foreign = await handlePhotoMutation(request(kind), kind, "9100");
      const unknown = await handlePhotoMutation(request(kind), kind, "999999");
      expect(foreign.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(await foreign.json()).toEqual(await unknown.json());
      expect(state()).toEqual(before);
    }
    for (const sql of ["UPDATE profiles SET deleted_at='2026-01-01' WHERE id=801", "DELETE FROM profiles WHERE id=801"]) {
      database((db) => db.exec(sql));
      const before = state();
      const response = await handlePhotoMutation(request("upload"), "upload");
      expect(response.status).toBe(404);
      expect(state()).toEqual(before);
    }
    expect(preparations).toHaveLength(0);
  });

  it("reorders the complete collection without changing its main and commits profile/account/token timestamps", async () => {
    const other = database((db) => db.prepare("SELECT * FROM profiles WHERE id=802").get());
    const result = await mutateOwnPhotos(credential, { kind: "reorder", photoIds: [9001, 9002] }, now);
    expect(result.photos.map((photo) => [photo.id, photo.order, photo.isMain])).toEqual([[9001, 0, false], [9002, 1, true]]);
    expect(photos().map((photo) => [photo.id, photo.order, photo.is_main])).toEqual([[9001, 0, 0], [9002, 1, 1]]);
    database((db) => {
      expect(db.prepare("SELECT updated_at FROM profiles WHERE id=801").get()).toEqual({ updated_at: time });
      expect(db.prepare("SELECT last_seen_at FROM users WHERE id=501").get()).toEqual({ last_seen_at: time });
      expect(db.prepare("SELECT last_used_at,updated_at FROM personal_access_tokens WHERE id=101").get())
        .toEqual({ last_used_at: time, updated_at: time });
      expect(db.prepare("SELECT * FROM profiles WHERE id=802").get()).toEqual(other);
      expect(db.prepare("SELECT user_id,created_at FROM profile_photo_operations").all()).toEqual([{ user_id: 501, created_at: time }]);
    });
  });

  it("rejects incomplete, duplicate, foreign and malformed permutations with 422 and no writes", async () => {
    for (const photo_ids of [[9001], [9001, 9001], [9001, 9100], [9001, 999999], ["9001", 9002], []]) {
      const before = state();
      const response = await handlePhotoMutation(request("reorder", { photo_ids }), "reorder");
      expect(response.status).toBe(422);
      expect((await response.json()).errors).toHaveProperty("photo_ids");
      expect(state()).toEqual(before);
    }
  });

  it("selects exactly one main photo without changing order, including repeated selection", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await mutateOwnPhotos(credential, { kind: "main", id: 9001 }, now);
      expect(result.photos.map((photo) => [photo.id, photo.order, photo.isMain])).toEqual([[9002, 0, false], [9001, 1, true]]);
      expect(photos().map((photo) => [photo.id, photo.order, photo.is_main])).toEqual([[9002, 0, 0], [9001, 1, 1]]);
    }
  });

  it("deletes a generated main, promotes the first remaining photo, renumbers, and removes both files", async () => {
    database((db) => db.exec("DELETE FROM profile_photos WHERE profile_id=801"));
    const uploaded = await upload(3);
    const [removed, ...remaining] = uploaded.photos;
    const result = await mutateOwnPhotos(credential, { kind: "delete", id: removed.id }, now);
    expect(result.photo_count).toBe(2);
    expect(result.photos.map((photo) => [photo.id, photo.order, photo.isMain]))
      .toEqual(remaining.map((photo, order) => [photo.id, order, order === 0]));
    expect(photos().map((photo) => photo.order)).toEqual([0, 1]);
    const row = preparations[0].rows[0];
    for (const name of [row.path, row.thumbnailPath]) {
      await expect(fs.stat(resolve(root, name))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await images.readRegistrationPhoto(name.split("/")[1])).toBeNull();
    }
    expect(state().profile_photo_cleanup).toEqual([]);
    for (const photo of remaining) await mutateOwnPhotos(credential, { kind: "delete", id: photo.id }, now);
    expect(photos()).toEqual([]);
    await expectFiles(false);
  });

  it.each([
    ["metadata", "INSERT ON profile_photos"],
    ["operation proof", "INSERT ON profile_photo_operations"],
    ["user activity after publication", "UPDATE OF last_seen_at ON users"],
  ])("rolls back metadata, proofs and activity and compensates owned files on failed %s", async (_name, target) => {
    database((db) => db.exec(`CREATE TRIGGER fail_photo BEFORE ${target} BEGIN SELECT RAISE(ABORT,'synthetic photo failure'); END`));
    const before = state();
    await expect(upload()).rejects.toThrow();
    expect(state()).toEqual(before);
    await expectFiles(false);
  });

  it.each(["committed", "rolled back", "proof unavailable"] as const)("handles lost commit acknowledgement when %s", async (outcome) => {
    const before = state();
    const write = storage.withWriteDatabase;
    const proofReads: string[] = [];
    const spy = vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, parameters: storage.QueryValue[] = []) {
        if (sql.includes("SELECT id FROM profile_photo_operations")) proofReads.push(sql);
        return db.all<Row>(sql, parameters);
      },
    }), isolation));
    spy.mockImplementationOnce(async (work, isolation) => {
      await write(async (db) => {
        const result = await work(db);
        if (outcome === "rolled back") throw new Error("synthetic failed commit");
        return result;
      }, isolation);
      throw new Error("synthetic lost acknowledgement");
    });
    if (outcome === "proof unavailable") spy.mockRejectedValueOnce(new Error("synthetic proof outage"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await handlePhotoMutation(request("upload"), "upload");
    expect(spy).toHaveBeenNthCalledWith(1, expect.any(Function), "READ COMMITTED");
    expect(response.status).toBe(outcome === "committed" ? 200 : 503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    if (outcome === "rolled back") {
      expect(state()).toEqual(before);
      await expectFiles(false);
    } else {
      expect(photos()).toHaveLength(3);
      expect(state().profile_photo_operations).toHaveLength(1);
      expect(state().profile_photo_cleanup).toEqual([]);
      await expectFiles(true);
    }
    if (outcome !== "proof unavailable") expect(proofReads).toHaveLength(1);
    if (outcome === "committed") expect((await response.json()).data.photo_count).toBe(3);
    else expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
  });

  it("rolls back deletion and activity if its transactional cleanup queue cannot be written", async () => {
    const uploaded = await upload();
    database((db) => db.exec("CREATE TRIGGER fail_queue BEFORE INSERT ON profile_photo_cleanup BEGIN SELECT RAISE(ABORT,'synthetic queue failure'); END"));
    const before = state();
    await expect(mutateOwnPhotos(credential, { kind: "delete", id: uploaded.photos[0].id }, now)).rejects.toThrow();
    expect(state()).toEqual(before);
    await expectFiles(true);
  });

  it("commits logical deletion despite unlink failure, keeps both jobs and retries only owned paths", async () => {
    const uploaded = await upload();
    const owned = preparations[0].rows[0];
    const paths = [owned.path, owned.thumbnailPath];
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.rm).mockImplementation(async (target, options) => {
      if (paths.some((path) => resolve(root, path) === String(target))) throw new Error("synthetic disk failure");
      return actual.rm(target, options);
    });
    const result = await mutateOwnPhotos(credential, { kind: "delete", id: uploaded.photos[0].id }, now);
    expect(result.photo_count).toBe(2);
    expect(photos().some((photo) => photo.id === uploaded.photos[0].id)).toBe(false);
    expect(state().profile_photo_cleanup).toEqual(paths.sort().map((path) => ({ path, created_at: time, last_attempted_at: expect.any(String) })));
    await expectFiles(true);
    expect(await images.readRegistrationPhoto(owned.path.split("/")[1])).toBeNull();
    vi.mocked(fs.rm).mockImplementation(actual.rm);
    expect(await flushPhotoCleanup()).toEqual({ processed: 2, deferred: 0 });
    expect(state().profile_photo_cleanup).toEqual([]);
    await expectFiles(false);
  });
});
