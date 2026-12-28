import "server-only";
import { UnauthenticatedError } from "./errors";

export class RefreshInputError extends Error {
  constructor(public status: 400 | 413 | 415) { super("Invalid refresh request"); }
}

export async function readMobileRefreshCredential(request: Request): Promise<string | null> {
  const isJson = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() === "application/json";
  if (Number(request.headers.get("Content-Length")) > 4096) throw new RefreshInputError(413);
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4096) {
          await reader.cancel().catch(() => {});
          throw new RefreshInputError(413);
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    if (error instanceof RefreshInputError) throw error;
    throw new RefreshInputError(400);
  } finally {
    reader?.releaseLock();
  }
  if (size === 0) return null;
  if (!isJson) throw new RefreshInputError(415);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { throw new RefreshInputError(400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RefreshInputError(400);
  if (!Object.hasOwn(body, "refreshToken")) return null;
  const value = (body as Record<string, unknown>).refreshToken;
  if (typeof value !== "string" || value.length === 0 || value.length > 512) throw new UnauthenticatedError();
  return value;
}
