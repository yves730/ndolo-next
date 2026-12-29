import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../src/server/database", () => ({
  withReadDatabase: vi.fn(async () => [{ path: "registered" }]),
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, copyFile: vi.fn(actual.copyFile), writeFile: vi.fn(actual.writeFile) };
});

let sandbox: string;
let root: string;
let outside: string;
let storage: typeof import("../src/server/registration-photos");
let input: { data: string }[];

beforeEach(async () => {
  sandbox = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ndolo-storage-safety-")));
  root = join(sandbox, "cwd");
  outside = join(sandbox, "outside");
  await fs.mkdir(root);
  await fs.mkdir(outside);
  await fs.writeFile(join(outside, "foreign.txt"), "keep");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.resetModules();
  storage = await import("../src/server/registration-photos");
  input = [{ data: (await sharp({
    create: { width: 8, height: 8, channels: 3, background: "blue" },
  }).png().toBuffer()).toString("base64") }];
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Only this test's sandbox is removed; never sweep the workspace's uploads.
  await fs.rm(sandbox, { recursive: true, force: true });
});

async function redirect(path: string) {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.symlink(outside, path, "junction");
}

async function ownStaging() {
  const parent = join(root, "var/uploads/.staging");
  const names = await fs.readdir(parent);
  expect(names).toHaveLength(1);
  return join(parent, names[0]);
}

async function expectOutsideUnchanged() {
  expect(await fs.readdir(outside)).toEqual(["foreign.txt"]);
  expect(await fs.readFile(join(outside, "foreign.txt"), "utf8")).toBe("keep");
}

describe("photo storage directory safety", () => {
  it.each(["var", "var/uploads", "var/uploads/.staging"])(
    "refuses preparation through a %s junction before creating children", async (path) => {
      await redirect(join(root, path));
      await expect(storage.prepareRegistrationPhotos(input)).rejects.toThrow("Registration photos unavailable");
      await expectOutsideUnchanged();
    },
  );

  it("refuses a final directory junction for publication, discard and reads", async () => {
    const prepared = await storage.prepareRegistrationPhotos(input);
    await redirect(join(root, "var/uploads/profile-photos"));
    const filename = basename(prepared.rows[0].path);
    await fs.writeFile(join(outside, filename), "foreign photo");
    await expect(prepared.publish()).rejects.toThrow("Registration photos unavailable");
    await expect(prepared.discard()).rejects.toThrow("Registration photos unavailable");
    await expect(storage.readRegistrationPhoto(filename)).rejects.toThrow("Registration photos unavailable");
    expect(await fs.readFile(join(outside, filename), "utf8")).toBe("foreign photo");
    expect((await fs.readdir(outside)).sort()).toEqual(["foreign.txt", filename].sort());
  });

  it.each(["var", "var/uploads", "var/uploads/.staging"])(
    "rechecks the %s ancestor before publication and compensating cleanup", async (path) => {
      const prepared = await storage.prepareRegistrationPhotos(input);
      const directory = join(root, path);
      await fs.rename(directory, `${directory}-original`);
      await redirect(directory);
      await expect(prepared.publish()).rejects.toThrow("Registration photos unavailable");
      await expect(prepared.discard()).rejects.toThrow("Registration photos unavailable");
      await expectOutsideUnchanged();
    },
  );

  it.each(["publish", "discard"] as const)("refuses own staging swapped before %s", async (operation) => {
    const prepared = await storage.prepareRegistrationPhotos(input);
    const staging = await ownStaging();
    await fs.rename(staging, `${staging}-original`);
    await redirect(staging);
    await expect(prepared[operation]()).rejects.toThrow("Registration photos unavailable");
    await expect(prepared.discard()).rejects.toThrow("Registration photos unavailable");
    await expectOutsideUnchanged();
    expect((await fs.lstat(staging)).isSymbolicLink()).toBe(true);
  });

  it("rechecks own staging between writes and refuses unsafe error cleanup", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.writeFile).mockImplementationOnce(async (...args: Parameters<typeof fs.writeFile>) => {
      await actual.writeFile(...args);
      const staging = dirname(String(args[0]));
      await fs.rename(staging, `${staging}-original`);
      await redirect(staging);
    });
    await expect(storage.prepareRegistrationPhotos(input)).rejects.toThrow("Registration photos unavailable");
    await expectOutsideUnchanged();
  });

  it("does not compensate through a final junction swapped after the first copy", async () => {
    const prepared = await storage.prepareRegistrationPhotos(input);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const filename = basename(prepared.rows[0].path);
    await fs.writeFile(join(outside, filename), "foreign photo");
    vi.mocked(fs.copyFile).mockImplementationOnce(async (...args: Parameters<typeof fs.copyFile>) => {
      await actual.copyFile(...args);
      const final = dirname(String(args[1]));
      await fs.rename(final, `${final}-original`);
      await redirect(final);
    });
    await expect(prepared.publish()).rejects.toThrow("Registration photos unavailable");
    await expect(prepared.discard()).rejects.toThrow("Registration photos unavailable");
    expect(await fs.readFile(join(outside, filename), "utf8")).toBe("foreign photo");
    expect((await fs.readdir(outside)).sort()).toEqual(["foreign.txt", filename].sort());
  });

  it.each(["var", "var/uploads", "var/uploads/profile-photos"])(
    "refuses published cleanup and reads after %s is redirected", async (path) => {
      const prepared = await storage.prepareRegistrationPhotos(input);
      await prepared.publish();
      const directory = join(root, path);
      await fs.rename(directory, `${directory}-original`);
      await redirect(directory);
      // Mirror the expected descendant so an unchecked cleanup would delete foreign data.
      const final = join(directory, ..."var/uploads/profile-photos".slice(path.length).split("/").filter(Boolean));
      await fs.mkdir(final, { recursive: true });
      for (const file of [prepared.rows[0].path, prepared.rows[0].thumbnailPath]) {
        await fs.writeFile(join(final, basename(file)), "foreign photo");
      }
      await expect(prepared.discard()).rejects.toThrow("Registration photos unavailable");
      await expect(storage.readRegistrationPhoto(basename(prepared.rows[0].path)))
        .rejects.toThrow("Registration photos unavailable");
      for (const file of [prepared.rows[0].path, prepared.rows[0].thumbnailPath]) {
        expect(await fs.readFile(join(final, basename(file)), "utf8")).toBe("foreign photo");
      }
      expect(await fs.readFile(join(outside, "foreign.txt"), "utf8")).toBe("keep");
    },
  );

  it("publishes, reads and discards regular directories idempotently", async () => {
    const prepared = await storage.prepareRegistrationPhotos(input);
    await prepared.publish();
    await prepared.publish();
    const filename = basename(prepared.rows[0].path);
    expect(await storage.readRegistrationPhoto(filename)).toEqual(await fs.readFile(join(root, "var/uploads", prepared.rows[0].path)));
    await prepared.discard();
    await prepared.discard();
    expect(await fs.readdir(join(root, "var/uploads/profile-photos"))).toEqual([]);
    expect(await fs.readdir(join(root, "var/uploads/.staging"))).toEqual([]);
  });

  it.each(["staged", "published"])("does not recreate missing directories when discarding %s photos", async (state) => {
    const prepared = await storage.prepareRegistrationPhotos(input);
    if (state === "published") await prepared.publish();
    await fs.rm(join(root, "var"), { recursive: true });
    await prepared.discard();
    await prepared.discard();
    expect(await fs.readdir(root)).toEqual([]);
  });
});
