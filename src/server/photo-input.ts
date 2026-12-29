import "server-only";
import sharp from "sharp";
import type { RegistrationPhotoInput } from "./registration-photos";

export class PhotoMutationError extends Error {
  constructor(public status: 400 | 404 | 413 | 415 | 422, public body: Record<string, unknown>) {
    super("Invalid photo mutation");
  }
}

export function invalidPhotoField(field: string, message: string): never {
  throw new PhotoMutationError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors: { [field]: [message] } });
}

async function bodyBytes(request: Request, maximum: number, malformed: string): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get("Content-Length")) > maximum) throw new PhotoMutationError(413, { message: "Request body too large" });
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (reader) while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel().catch(() => {});
        throw new PhotoMutationError(413, { message: "Request body too large" });
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof PhotoMutationError) throw error;
    throw new PhotoMutationError(400, { message: malformed });
  } finally { reader?.releaseLock(); }
  return new Uint8Array(Buffer.concat(chunks, size));
}

export async function parsePhotoUpload(request: Request): Promise<RegistrationPhotoInput[]> {
  const type = request.headers.get("Content-Type");
  if (type?.split(";")[0].trim().toLowerCase() !== "multipart/form-data") {
    throw new PhotoMutationError(415, { message: "Content-Type must be multipart/form-data" });
  }
  const bytes = await bodyBytes(request, 31 * 1024 * 1024, "Malformed multipart");
  let form: FormData;
  try {
    form = await new Request("http://localhost/", { method: "POST", headers: { "Content-Type": type }, body: bytes }).formData();
  } catch { throw new PhotoMutationError(400, { message: "Malformed multipart" }); }
  const files = form.getAll("photos[]");
  if (files.length < 1 || files.length > 6 || [...form.keys()].some((key) => key !== "photos[]")) {
    invalidPhotoField("photos", "One to six photos[] files are required, without other fields.");
  }
  const photos: RegistrationPhotoInput[] = [];
  for (const file of files) {
    if (typeof file === "string" || file.size === 0 || file.size > 5 * 1024 * 1024) invalidPhotoField("photos", "Each image must contain at most 5 MiB.");
    const buffer = Buffer.from(await file.arrayBuffer());
    try {
      const metadata = await sharp(buffer, { limitInputPixels: 16_000_000, animated: false, pages: 1 }).metadata();
      if (!["jpeg", "png", "webp"].includes(metadata.format ?? "") || !metadata.width || !metadata.height ||
        metadata.width < 400 || metadata.height < 400 || metadata.width > 4000 || metadata.height > 4000) throw new Error();
      // Metadata alone can accept a truncated file. Decode bounded pixels before acquiring write locks.
      await sharp(buffer, { limitInputPixels: 16_000_000, animated: false, pages: 1 }).stats();
    } catch { invalidPhotoField("photos", "JPEG, PNG or WebP images from 400 to 4000 pixels per axis are required."); }
    photos.push({ data: buffer.toString("base64") });
  }
  return photos;
}

export function parsePhotoId(value: string): number {
  if (/^[1-9][0-9]*$/.exec(value)?.[0] !== value || !Number.isSafeInteger(Number(value))) {
    throw new PhotoMutationError(404, { success: false, message: "Photo introuvable" });
  }
  return Number(value);
}

export async function parsePhotoOrder(request: Request): Promise<number[]> {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new PhotoMutationError(415, { message: "Content-Type must be application/json" });
  }
  let body: unknown;
  const bytes = await bodyBytes(request, 4096, "Malformed JSON");
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new PhotoMutationError(400, { message: "Malformed JSON" }); }
  if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, "photo_ids")) {
    invalidPhotoField("photo_ids", "Only photo_ids may be provided.");
  }
  const ids = (body as { photo_ids?: unknown }).photo_ids;
  if (!Array.isArray(ids) || ids.length > 6 || ids.some((id) => typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
    invalidPhotoField("photo_ids", "Distinct positive photo IDs are required (maximum six).");
  }
  return ids as number[];
}
