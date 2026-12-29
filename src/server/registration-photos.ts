import "server-only";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import sharp from "sharp";
import { withReadDatabase } from "./database";

export type RegistrationPhotoInput = { data: string; is_main?: boolean };

export class RegistrationPhotoError extends Error {
  constructor() {
    super("Invalid registration photos");
    this.name = "RegistrationPhotoError";
  }
}

export class RegistrationPhotoCapacityError extends Error {
  constructor() {
    super("Registration photo capacity exceeded");
    this.name = "RegistrationPhotoCapacityError";
  }
}

// Runtime-volume checks must not cause the build tracer to bundle the working directory.
const trustedRoot = resolve(/* turbopackIgnore: true */ process.cwd());
const uploadRoot = join(trustedRoot, "var", "uploads");
const finalRoot = join(uploadRoot, "profile-photos");
const maxInputBytes = 5 * 1024 * 1024;
const maxOutputBytes = 16 * 1024 * 1024;
const filenamePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-thumb)?\.jpg$/;
let preparations = 0;

function unavailable() {
  return new Error("Registration photos unavailable");
}

async function guardDirectory(directory: string, create = false): Promise<boolean> {
  let parent = trustedRoot;
  // Validate each parent before touching its child, including Windows junctions.
  for (const child of relative(trustedRoot, directory).split(sep)) {
    parent = join(/* turbopackIgnore: true */ parent, child);
    let stat;
    try {
      stat = await lstat(/* turbopackIgnore: true */ parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) return false;
      try { await mkdir(parent); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      stat = await lstat(/* turbopackIgnore: true */ parent);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || resolve(await realpath(/* turbopackIgnore: true */ parent)) !== parent) {
      throw unavailable();
    }
  }
  return true;
}

export async function prepareRegistrationPhotos(photos: RegistrationPhotoInput[] = []) {
  if (!Array.isArray(photos) || photos.length > 6 || photos.some((photo) =>
    !photo || typeof photo.data !== "string" ||
    (photo.is_main !== undefined && typeof photo.is_main !== "boolean")) ||
    photos.filter((photo) => photo.is_main === true).length > 1) {
    throw new RegistrationPhotoError();
  }
  const rows: { path: string; thumbnailPath: string; isMain: boolean; order: number }[] = [];
  if (!photos.length) return { rows, async publish() {}, async discard() {} };
  if (preparations >= 2) throw new RegistrationPhotoCapacityError();
  preparations++;
  let staging: string | undefined;
  try {
    const stagingRoot = join(uploadRoot, ".staging");
    await guardDirectory(stagingRoot, true);
    staging = await mkdtemp(join(stagingRoot, "registration-"));
    const files: string[] = [];
    const main = Math.max(0, photos.findIndex((photo) => photo.is_main === true));
    for (const [order, photo] of photos.entries()) {
      const data = photo.data;
      if (!data.length || data.length > 4 * Math.ceil(maxInputBytes / 3) ||
        data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
        throw new RegistrationPhotoError();
      }
      const input = Buffer.from(data, "base64");
      if (input.length > maxInputBytes || input.toString("base64") !== data) throw new RegistrationPhotoError();
      let image: Buffer;
      let thumbnail: Buffer;
      try {
        const options = { limitInputPixels: 40_000_000, animated: false, pages: 1 };
        const metadata = await sharp(input, options).metadata();
        if (!metadata.format || !["jpeg", "png", "gif", "webp"].includes(metadata.format) ||
          !metadata.width || !metadata.height || metadata.width * metadata.height > 40_000_000) {
          throw new RegistrationPhotoError();
        }
        image = await sharp(input, options).rotate()
          .resize({ width: 1920, height: 1920, fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 85 }).toBuffer();
        thumbnail = await sharp(input, options).rotate()
          .resize({ width: 400, height: 400, fit: "cover", withoutEnlargement: true })
          .jpeg({ quality: 80 }).toBuffer();
      } catch {
        throw new RegistrationPhotoError();
      }
      const id = randomUUID();
      const name = `${id}.jpg`;
      const thumbName = `${id}-thumb.jpg`;
      if (!await guardDirectory(staging)) throw unavailable();
      await writeFile(join(staging, name), image, { flag: "wx" });
      if (!await guardDirectory(staging)) throw unavailable();
      await writeFile(join(staging, thumbName), thumbnail, { flag: "wx" });
      files.push(name, thumbName);
      rows.push({ path: `profile-photos/${name}`, thumbnailPath: `profile-photos/${thumbName}`, isMain: order === main, order });
    }

    const ownStaging = staging;
    const created = new Set<string>();
    let state: "staged" | "published" | "discarded" = "staged";
    let queue = Promise.resolve();
    const serialize = (work: () => Promise<void>) => {
      const result = queue.then(work);
      queue = result.catch(() => {});
      return result;
    };
    const cleanup = async () => {
      const stagingExists = await guardDirectory(ownStaging);
      const finalExists = await guardDirectory(finalRoot);
      for (const name of created) {
        if (finalExists) await rm(join(finalRoot, name), { force: true });
        created.delete(name);
      }
      if (stagingExists) await rm(ownStaging, { recursive: true, force: true });
    };
    return {
      rows,
      publish: () => serialize(async () => {
        if (state === "published") return;
        if (state === "discarded") throw unavailable();
        try {
          if (!await guardDirectory(ownStaging)) throw unavailable();
          await guardDirectory(finalRoot, true);
          for (const name of files) {
            if (!await guardDirectory(ownStaging) || !await guardDirectory(finalRoot)) throw unavailable();
            await copyFile(join(ownStaging, name), join(finalRoot, name), constants.COPYFILE_EXCL);
            created.add(name);
          }
          if (!await guardDirectory(ownStaging)) throw unavailable();
          await rm(ownStaging, { recursive: true, force: true });
          state = "published";
        } catch {
          state = "discarded";
          try { await cleanup(); } catch { /* discard can retry incomplete cleanup. */ }
          throw unavailable();
        }
      }),
      discard: () => serialize(async () => {
        state = "discarded";
        try { await cleanup(); } catch { throw unavailable(); }
      }),
    };
  } catch (error) {
    if (staging) {
      try {
        if (await guardDirectory(staging)) await rm(staging, { recursive: true, force: true });
      } catch { throw unavailable(); }
    }
    if (error instanceof RegistrationPhotoError) throw error;
    throw unavailable();
  } finally {
    preparations--;
  }
}

export async function readRegistrationPhoto(filename: string): Promise<Buffer | null> {
  if (typeof filename !== "string" || filenamePattern.exec(filename)?.[0] !== filename) return null;
  try {
    const path = `profile-photos/${filename}`;
    // Metadata existence is not an ACL; lifecycle visibility can be added here later.
    const rows = await withReadDatabase((database) => database.all<{ path: string }>(
      "SELECT path FROM profile_photos WHERE path = ? OR thumbnail_path = ? LIMIT 1", [path, path],
    ));
    if (!rows.length) return null;
    if (!await guardDirectory(finalRoot)) throw unavailable();
    const file = await open(join(finalRoot, filename), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 4 || stat.size > maxOutputBytes) throw unavailable();
      // A bounded read also covers a file growing after stat().
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== stat.size || buffer[0] !== 0xff || buffer[1] !== 0xd8 ||
        buffer[length - 2] !== 0xff || buffer[length - 1] !== 0xd9) throw unavailable();
      return buffer.subarray(0, length);
    } finally {
      await file.close();
    }
  } catch {
    throw unavailable();
  }
}
