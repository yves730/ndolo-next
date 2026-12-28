import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ReadDatabase } from "../src/server/database";

vi.mock("server-only", () => ({}));
vi.mock("../src/server/database", () => ({ withReadDatabase: vi.fn() }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), open: vi.fn(actual.open) };
});

import { withReadDatabase } from "../src/server/database";
import {
  prepareRegistrationPhotos, readRegistrationPhoto, RegistrationPhotoCapacityError, RegistrationPhotoError,
} from "../src/server/registration-photos";
import { GET } from "../src/app/storage/profile-photos/[filename]/route";

const root = resolve(process.cwd(), "var", "uploads");
const preparations: Awaited<ReturnType<typeof prepareRegistrationPhotos>>[] = [];
const foreignFiles: string[] = [];
let png: Buffer;
const database = { dialect: "sqlite", all: vi.fn() } as const;

async function prepare(photos = [{ data: png.toString("base64") }]) {
  const result = await prepareRegistrationPhotos(photos);
  preparations.push(result);
  return result;
}

beforeAll(async () => {
  png = await sharp({ create: { width: 600, height: 600, channels: 3, background: "#2468ac" } }).png().toBuffer();
});

afterEach(async () => {
  vi.mocked(fs.mkdir).mockRestore();
  for (const prepared of preparations.splice(0)) await prepared.discard();
  for (const path of foreignFiles.splice(0)) await fs.rm(path, { force: true });
  vi.clearAllMocks();
});

describe("registration photos", () => {
  it("converts PNG to stripped JPEGs and publishes/discards idempotently", async () => {
    const prepared = await prepare();
    expect(prepared.rows).toEqual([{
      path: expect.stringMatching(/^profile-photos\/[0-9a-f-]+\.jpg$/),
      thumbnailPath: expect.stringMatching(/^profile-photos\/[0-9a-f-]+-thumb\.jpg$/),
      isMain: true, order: 0,
    }]);
    const row = prepared.rows[0];
    await expect(fs.stat(resolve(root, row.path))).rejects.toMatchObject({ code: "ENOENT" });
    await Promise.all([prepared.publish(), prepared.publish()]);
    const image = await sharp(await fs.readFile(resolve(root, row.path))).metadata();
    const thumb = await sharp(await fs.readFile(resolve(root, row.thumbnailPath))).metadata();
    expect(image).toMatchObject({ format: "jpeg", width: 600, height: 600 });
    expect(thumb).toMatchObject({ format: "jpeg", width: 400, height: 400 });
    expect(image.exif).toBeUndefined();
    expect(image.icc).toBeUndefined();
    await prepared.discard();
    await prepared.discard();
    await expect(fs.stat(resolve(root, row.path))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(resolve(root, row.thumbnailPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("orients before resizing, strips EXIF and never enlarges", async () => {
    const input = await sharp({ create: { width: 80, height: 40, channels: 3, background: "red" } })
      .jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const prepared = await prepare([{ data: input.toString("base64") }]);
    await prepared.publish();
    for (const path of [prepared.rows[0].path, prepared.rows[0].thumbnailPath]) {
      const metadata = await sharp(await fs.readFile(resolve(root, path))).metadata();
      expect(metadata.width).toBeLessThanOrEqual(40);
      expect(metadata.height).toBeLessThanOrEqual(80);
      expect(metadata.exif).toBeUndefined();
    }
    expect(await sharp(await fs.readFile(resolve(root, prepared.rows[0].path))).metadata())
      .toMatchObject({ width: 40, height: 80 });
  });

  it("caps the full image inside 1920", async () => {
    const input = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: "blue" } }).png().toBuffer();
    const prepared = await prepare([{ data: input.toString("base64") }]);
    await prepared.publish();
    expect(await sharp(await fs.readFile(resolve(root, prepared.rows[0].path))).metadata())
      .toMatchObject({ width: 1920, height: 960 });
  });

  it("selects an explicit main photo and otherwise selects the first", async () => {
    const result = await prepareRegistrationPhotos([
      { data: png.toString("base64") }, { data: png.toString("base64"), is_main: true },
    ]);
    preparations.push(result);
    expect(result.rows.map((row) => [row.order, row.isMain])).toEqual([[0, false], [1, true]]);
  });

  it.each(["", "data:image/png;base64,YQ==", "YQ", "YQ==\n", "YR==", "a===", "!!!!", "Y Q="])
    ("rejects noncanonical base64 %j", async (data) => {
      await expect(prepareRegistrationPhotos([{ data }])).rejects.toThrow(RegistrationPhotoError);
    });

  it("rejects size, unsupported formats, malformed images and multiple main photos", async () => {
    const tiff = await sharp(png).tiff().toBuffer();
    for (const data of [Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"), tiff.toString("base64"), "bm90IGFuIGltYWdl"]) {
      await expect(prepareRegistrationPhotos([{ data }])).rejects.toThrow("Invalid registration photos");
    }
    await expect(prepareRegistrationPhotos(Array.from({ length: 7 }, () => ({ data: "YQ==" }))))
      .rejects.toThrow(RegistrationPhotoError);
    await expect(prepareRegistrationPhotos([{ data: "YQ==", is_main: true }, { data: "YQ==", is_main: true }]))
      .rejects.toThrow(RegistrationPhotoError);
  });

  it("rejects a pixel bomb from metadata without allocating its advertised pixels", async () => {
    const bomb = await sharp(png).jpeg().toBuffer();
    const frame = bomb.findIndex((value, index) => value === 0xff && [0xc0, 0xc2].includes(bomb[index + 1]));
    expect(frame).toBeGreaterThan(0);
    bomb.writeUInt16BE(10000, frame + 5);
    bomb.writeUInt16BE(10000, frame + 7);
    expect(await sharp(bomb, { limitInputPixels: false }).metadata()).toMatchObject({ width: 10000, height: 10000 });
    await expect(prepareRegistrationPhotos([{ data: bomb.toString("base64") }])).rejects.toThrow(RegistrationPhotoError);
  });

  it.each(["jpeg", "gif", "webp"] as const)("accepts %s and emits JPEG", async (format) => {
    const input = await sharp(png).toFormat(format).toBuffer();
    const prepared = await prepare([{ data: input.toString("base64") }]);
    await prepared.publish();
    expect(await sharp(await fs.readFile(resolve(root, prepared.rows[0].path))).metadata())
      .toMatchObject({ format: "jpeg", width: 600, height: 600 });
  });

  it("decodes only the first frame of an animated GIF", async () => {
    const pixels = Buffer.alloc(600 * 1200 * 3);
    for (let pixel = 0; pixel < 600 * 1200; pixel++) {
      pixels[pixel * 3 + (pixel < 600 * 600 ? 0 : 2)] = 255;
    }
    const input = await sharp(pixels, { raw: { width: 600, height: 1200, channels: 3, pageHeight: 600 } })
      .gif().toBuffer();
    expect(await sharp(input, { animated: true }).metadata()).toMatchObject({ pages: 2 });
    const prepared = await prepare([{ data: input.toString("base64") }]);
    await prepared.publish();
    const output = await fs.readFile(resolve(root, prepared.rows[0].path));
    expect(await sharp(output).metadata()).toMatchObject({ width: 600, height: 600 });
    const { data } = await sharp(output).raw().toBuffer({ resolveWithObject: true });
    expect(data[0]).toBeGreaterThan(240);
    expect(data[2]).toBeLessThan(15);
  });

  it("does not delete a foreign collision, including after a partial publication", async () => {
    const prepared = await prepare();
    await fs.mkdir(resolve(root, "profile-photos"), { recursive: true });
    const foreign = resolve(root, prepared.rows[0].thumbnailPath);
    foreignFiles.push(foreign);
    await fs.writeFile(foreign, "foreign", { flag: "wx" });
    await expect(prepared.publish()).rejects.toThrow("Registration photos unavailable");
    await prepared.discard();
    await prepared.discard();
    expect(await fs.readFile(foreign, "utf8")).toBe("foreign");
    await expect(fs.stat(resolve(root, prepared.rows[0].path))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("handles empty input without filesystem work", async () => {
    const prepared = await prepareRegistrationPhotos();
    await prepared.publish();
    await prepared.discard();
    expect(prepared.rows).toEqual([]);
    expect(fs.mkdir).not.toHaveBeenCalled();
  });

  it("limits concurrent preparations to two and releases slots after failure", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    vi.mocked(fs.mkdir).mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
      await gate;
      return actual.mkdir(...args);
    });
    const pending = [prepareRegistrationPhotos([{ data: "YQ==" }]), prepareRegistrationPhotos([{ data: "YQ==" }])];
    try {
      await expect(prepareRegistrationPhotos([{ data: "YQ==" }])).rejects.toThrow(RegistrationPhotoCapacityError);
    } finally {
      release();
      await Promise.all(pending.map((promise) => expect(promise).rejects.toThrow(RegistrationPhotoError)));
    }
    await expect(prepareRegistrationPhotos([{ data: "YQ==" }])).rejects.toThrow(RegistrationPhotoError);
  });
});

describe("photo storage route", () => {
  function mockRows(rows: { path: string }[]) {
    database.all.mockResolvedValue(rows);
    vi.mocked(withReadDatabase).mockImplementation(async (read) => read(database as ReadDatabase));
  }

  it("does not probe the filesystem for unknown or invalid names", async () => {
    mockRows([]);
    for (const filename of ["../secret", `${randomUUID()}.jpg\n`, `${randomUUID().toUpperCase()}.jpg`]) {
      expect(await readRegistrationPhoto(filename)).toBeNull();
    }
    expect(withReadDatabase).not.toHaveBeenCalled();
    const filename = `${randomUUID()}.jpg`;
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ filename }) });
    expect(response.status).toBe(404);
    expect(database.all).toHaveBeenCalledWith(expect.stringContaining("WHERE path = ? OR thumbnail_path = ?"),
      [`profile-photos/${filename}`, `profile-photos/${filename}`]);
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("serves only registered generated JPEGs with private/no-store and nosniff", async () => {
    const prepared = await prepare();
    await prepared.publish();
    mockRows([{ path: prepared.rows[0].path }]);
    for (const path of [prepared.rows[0].path, prepared.rows[0].thumbnailPath]) {
      const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ filename: path.split("/")[1] }) });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/jpeg");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(await fs.readFile(resolve(root, path)));
    }
  });

  it("returns generic 503 for unavailable metadata or a missing registered file", async () => {
    const filename = `${randomUUID()}.jpg`;
    mockRows([{ path: `profile-photos/${filename}` }]);
    const request = () => GET(new Request("http://localhost"), { params: Promise.resolve({ filename }) });
    const missing = await request();
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ message: "Service temporarily unavailable" });
    vi.mocked(withReadDatabase).mockRejectedValue(new Error("private database detail"));
    const unavailable = await request();
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).not.toContain("private database detail");
  });
});
