import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { mysqlConfig } from "../../scripts/mysql-config.mjs";
import migration007 from "../../migrations/mysql/007-profile-photos.json";
import migration008 from "../../migrations/mysql/008-password-recovery.json";
import migration009 from "../../migrations/mysql/009-account-deletion.json";
import migration010 from "../../migrations/mysql/010-social-auth.json";
import migration011 from "../../migrations/mysql/011-matching.json";
import migration012 from "../../migrations/mysql/012-messaging.json";
import migration004 from "../../migrations/mysql/004-mobile-refresh-sessions.json";

const database = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const script = fileURLToPath(new URL("../../scripts/reconcile-photos.mjs", import.meta.url));
const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
let admin: Connection | undefined;
let created = false;
let fixture: string;
let uploads: string;
let env: NodeJS.ProcessEnv;

function run(args: string[] = [], overrides: Partial<NodeJS.ProcessEnv> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: fixture, env: { ...env, ...overrides }, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", () => reject(new Error("Maintenance process failed")));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function file(name = `${randomUUID()}.jpg`, stale = true, directory = join(uploads, "profile-photos")) {
  await mkdir(directory, { recursive: true });
  const path = join(directory, name);
  await writeFile(path, "synthetic-photo");
  if (stale) await utimes(path, old, old);
  return { name, path, relative: `profile-photos/${name}` };
}

async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (config.database !== "ndolo_next_recipe" || !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
    throw new Error("Photo reconciliation tests require the dedicated loopback recipe configuration");
  }
  try {
    fixture = await mkdtemp(join(tmpdir(), "ndolo-photo-reconciliation-"));
    uploads = join(fixture, "var", "uploads");
    env = { ...process.env, DB_CONNECTION: "mysql", DB_HOST: config.host, DB_PORT: String(config.port),
      DB_USERNAME: config.user, DB_PASSWORD: config.password, DB_DATABASE: database,
      PHOTO_RECONCILIATION_TEST_DATABASE: database };
    delete env.DB_URL;
    admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
    await admin.query(`CREATE DATABASE \`${database}\``);
    created = true;
    await admin.query(`USE \`${database}\``);
    // Minimal lifecycle schema: maintenance deliberately does not join profiles.
    await admin.query("CREATE TABLE users (id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB");
    await admin.query("CREATE TABLE personal_access_tokens (id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB");
    await admin.query("CREATE TABLE profiles (id BIGINT UNSIGNED PRIMARY KEY, deleted_at DATETIME NULL) ENGINE=InnoDB");
    await admin.query(`CREATE TABLE profile_photos (id INT PRIMARY KEY AUTO_INCREMENT, profile_id INT,
      path VARCHAR(255), thumbnail_path VARCHAR(255)) ENGINE=InnoDB`);
    for (const sql of [...migration004, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(sql);
  } catch { throw new Error("Isolated photo reconciliation fixture setup failed"); }
});

beforeEach(async () => {
  if (!created) return;
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  await admin!.query("DELETE FROM auth_account_deletions");
  await admin!.query("DELETE FROM auth_social_identities");
  await admin!.query("DELETE FROM auth_social_challenges");
  await admin!.query("DELETE FROM auth_password_mail");
  await admin!.query("DELETE FROM auth_password_resets");
  await admin!.query("DELETE FROM profile_photos");
  await admin!.query("DELETE FROM profile_photo_cleanup");
  await admin!.query("DELETE FROM profiles");
  await rm(join(fixture, "var"), { recursive: true, force: true });
  await mkdir(join(uploads, "profile-photos"), { recursive: true });
});

afterAll(async () => {
  try { if (created) await admin!.query(`DROP DATABASE \`${database}\``); }
  finally {
    try { if (admin) await admin.end(); }
    finally { if (fixture) await rm(fixture, { recursive: true, force: true }); }
  }
});

const apply = ["--apply", "--offline-confirmed"];

it("defaults to an inventory-only dry-run and emits counts, never filenames", async () => {
  const orphan = await file();
  await admin!.execute("INSERT INTO profile_photo_cleanup (path,created_at) VALUES (?,NOW())", [orphan.relative]);
  const result = await run();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ mode: "dry-run", eligibleFiles: 1, removedFiles: 0, eligibleJobs: 1, deletedJobs: 0 });
  expect(result.stdout + result.stderr).not.toContain(orphan.name);
  expect(await exists(orphan.path)).toBe(true);
  const [jobs] = await admin!.query<RowDataPacket[]>("SELECT path FROM profile_photo_cleanup");
  expect(jobs).toHaveLength(1);
});

it.each([["--apply"], ["--unknown"], ["--offline-confirmed=true"], ["--apply", "--offline-confirmed", "--dry-run"], ["--dry-run", "--dry-run"]])(
  "rejects unsafe or unknown flags %j before touching files", async (...args) => {
    const orphan = await file();
    const result = await run(args);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^Photo reconciliation failed;/);
    expect(await exists(orphan.path)).toBe(true);
  },
);

it.each([
  { DB_HOST: "example.invalid" }, { DB_HOST: "127.0.0.2" }, { DB_DATABASE: "ndolo" },
  { DB_DATABASE: "ndolo_next_test_1_abcdef123456" }, { PHOTO_RECONCILIATION_TEST_DATABASE: "" },
  { DB_URL: "mysql://synthetic-secret@example.invalid/ndolo" },
])("rejects nonlocal, unguarded or unsupported DB configuration without disclosing it", async (override) => {
  const orphan = await file();
  const result = await run(apply, override);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toMatch(/synthetic-secret|example.invalid|abcdef123456/);
  expect(await exists(orphan.path)).toBe(true);
});

it("keeps all current metadata including soft-deleted profiles, fresh files and unknown entries; retries outbox idempotently", async () => {
  const main = await file();
  const thumb = await file(`${randomUUID()}-thumb.jpg`);
  const orphan = await file();
  const orphanThumb = await file(`${randomUUID()}-thumb.jpg`);
  const fresh = await file(undefined, false);
  const legacy = await file("legacy-private.jpg");
  const uppercase = await file(`${randomUUID().toUpperCase()}.jpg`);
  const malformed = await file("00000000-0000-1000-8000-000000000000.jpg");
  const nested = join(uploads, "profile-photos", `${randomUUID()}.jpg`);
  await mkdir(nested);
  await admin!.query("INSERT INTO profiles VALUES (1, '2026-01-01')");
  await admin!.execute("INSERT INTO profile_photos (profile_id,path,thumbnail_path) VALUES (1,?,?)", [main.relative, thumb.relative]);
  for (const path of [main.relative, orphan.relative, fresh.relative, "profile-photos/missing.jpg", `profile-photos/${randomUUID()}.jpg`, "../outside.jpg"]) {
    await admin!.execute("INSERT INTO profile_photo_cleanup (path,created_at) VALUES (?,NOW())", [path]);
  }
  const first = await run(apply);
  expect(first.code).toBe(0);
  expect(JSON.parse(first.stdout)).toMatchObject({ removedFiles: 2, deletedJobs: 3 });
  for (const keep of [main, thumb, fresh, legacy, uppercase, malformed]) expect(await exists(keep.path)).toBe(true);
  expect(await exists(nested)).toBe(true);
  expect(await exists(orphan.path)).toBe(false);
  expect(await exists(orphanThumb.path)).toBe(false);
  const [jobs] = await admin!.query<RowDataPacket[]>("SELECT path FROM profile_photo_cleanup");
  expect(jobs.map((job) => job.path).sort()).toEqual([fresh.relative, "profile-photos/missing.jpg", "../outside.jpg"].sort());
  const second = await run(apply);
  expect(second.code).toBe(0);
  expect(JSON.parse(second.stdout)).toMatchObject({ removedFiles: 0, deletedJobs: 0 });
});

it("uses locking current reads after waiting on an uncommitted metadata change", async () => {
  const orphan = await file();
  await admin!.beginTransaction();
  let pending: ReturnType<typeof run> | undefined;
  try {
    await admin!.execute("INSERT INTO profile_photos (path) VALUES (?)", [orphan.relative]);
    pending = run(apply);
    let waiting = false;
    // Observe the actual locking read rather than assuming the child started.
    for (let attempt = 0; attempt < 100; attempt++) {
      const [rows] = await admin!.query<RowDataPacket[]>(`SELECT ID FROM information_schema.PROCESSLIST
        WHERE DB = ? AND INFO = 'SELECT path, thumbnail_path FROM profile_photos FOR UPDATE'`, [database]);
      if (rows.length) { waiting = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(waiting).toBe(true);
    await admin!.commit();
    expect((await pending).code).toBe(0);
    expect(await exists(orphan.path)).toBe(true);
  } finally { await admin!.rollback(); await pending; }
});

it("preserves explicit isolated DB configuration when loading .env.local", async () => {
  const path = join(fixture, ".env.local");
  await writeFile(path, "DB_CONNECTION=sqlite\nDB_DATABASE=forbidden_fixture_database\nDB_HOST=example.invalid\n");
  try {
    const orphan = await file();
    const result = await run(apply, { NODE_ENV: "production" });
    expect(result.code).toBe(0);
    expect(await exists(orphan.path)).toBe(false);
    expect(result.stdout + result.stderr).not.toMatch(/forbidden_fixture_database|example.invalid/);
  } finally { await rm(path); }
});

it("fails closed for non-InnoDB metadata", async () => {
  const orphan = await file();
  // MyISAM's smaller key limit cannot hold the production utf8mb4 index.
  await admin!.query("ALTER TABLE profile_photo_cleanup CONVERT TO CHARACTER SET ascii, ENGINE=MyISAM");
  try {
    const result = await run(apply);
    expect(result.code).toBe(1);
    expect(await exists(orphan.path)).toBe(true);
  } finally {
    await admin!.query("ALTER TABLE profile_photo_cleanup ENGINE=InnoDB, CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");
  }
});

it("never traverses linked directories in staging or as an upload ancestor", async () => {
  const outside = join(fixture, "outside-directory");
  await mkdir(outside, { recursive: true });
  const target = await file(undefined, true, outside);
  const staging = join(uploads, ".staging");
  await mkdir(staging);
  const linkedStaging = join(staging, "registration-abcdef");
  await symlink(outside, linkedStaging, "junction");
  const result = await run(apply);
  expect(result.code).toBe(0);
  expect((await lstat(linkedStaging)).isSymbolicLink()).toBe(true);
  expect(await exists(target.path)).toBe(true);
  await rm(uploads, { recursive: true });
  await symlink(outside, uploads, "junction");
  const rejected = await run(apply);
  expect(rejected.code).toBe(1);
  expect(await exists(target.path)).toBe(true);
});

it("removes only old registration staging with exclusively old generated regular children", async () => {
  const staging = join(uploads, ".staging");
  const cases = ["registration-aaaaaa", "registration-bbbbbb", "registration-cccccc", "registration-dddddd", "registration-eeeeee", "other-ffffff"];
  for (const name of cases) {
    const directory = join(staging, name);
    await file(undefined, name !== cases[1], directory);
    if (name === cases[2]) await file("unexpected.txt", true, directory);
    if (name === cases[3]) await mkdir(join(directory, "nested"));
    if (name !== cases[4]) await utimes(directory, old, old);
  }
  const result = await run();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ eligibleStaging: 1, removedStaging: 0 });
  expect((await readdir(staging)).sort()).toEqual(cases.sort());
  const applied = await run(apply);
  expect(applied.code).toBe(0);
  expect(JSON.parse(applied.stdout)).toMatchObject({ removedStaging: 1 });
  expect(await exists(join(staging, "registration-aaaaaa"))).toBe(false);
  expect(await readdir(staging)).toHaveLength(5);
});

it("preserves generated symlinks and staging containing symlinks", async (context) => {
  const target = await file("outside.txt", true, fixture);
  const link = join(uploads, "profile-photos", `${randomUUID()}.jpg`);
  try { await symlink(target.path, link, "file"); }
  catch (error) {
    if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      context.skip(true, "Windows symlink privilege unavailable"); return;
    }
    throw error;
  }
  const directory = join(uploads, ".staging", "registration-abcdef");
  await mkdir(directory, { recursive: true });
  await symlink(target.path, join(directory, `${randomUUID()}.jpg`), "file");
  await utimes(directory, old, old);
  const result = await run(apply);
  expect(result.code).toBe(0);
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await exists(directory)).toBe(true);
  expect(await readFile(target.path, "utf8")).toBe("synthetic-photo");
});

it.each(["profile_photos", "profile_photo_cleanup", "profile_photo_operations"])("fails closed before deletion when %s is missing (migration 007 required)", async (table) => {
  const orphan = await file();
  await admin!.query(`RENAME TABLE \`${table}\` TO held_table`);
  try {
    const result = await run(apply);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("migration 007");
    expect(await exists(orphan.path)).toBe(true);
  } finally { await admin!.query(`RENAME TABLE held_table TO \`${table}\``); }
});
