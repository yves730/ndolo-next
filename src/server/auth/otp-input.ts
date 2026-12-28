import "server-only";
import { parsePhoneNumberFromString } from "libphonenumber-js";

export class OtpInputError extends Error {
  constructor(public status: 400 | 413 | 415 | 422, public body: Record<string, unknown>) {
    super("Invalid phone verification request");
  }
}

export function canonicalPhone(value: unknown): string {
  if (typeof value === "string" && value.length <= 64 && value.trim().startsWith("+")) {
    const parsed = parsePhoneNumberFromString(value.trim(), { extract: false });
    if (parsed?.isValid() && !parsed.ext && parsed.number.length <= 16) return parsed.number;
  }
  throw new OtpInputError(422, { message: "Numero de telephone invalide.", errors: { phone: ["Un numero international valide est requis."] } });
}

export async function readOtpInput(request: Request, verify: boolean): Promise<{ phone: string; code?: string }> {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new OtpInputError(415, { message: "Content-Type must be application/json" });
  }
  if (Number(request.headers.get("Content-Length")) > 4096) throw new OtpInputError(413, { message: "Request body too large" });
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (reader) while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel().catch(() => {});
        throw new OtpInputError(413, { message: "Request body too large" });
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof OtpInputError) throw error;
    throw new OtpInputError(400, { message: "Malformed JSON" });
  } finally { reader?.releaseLock(); }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new OtpInputError(400, { message: "Malformed JSON" }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new OtpInputError(422, { message: "Les donnees fournies sont invalides." });
  const fields = body as Record<string, unknown>;
  const phone = canonicalPhone(fields.phone);
  if (verify && (typeof fields.code !== "string" || /^[0-9]{6}$/.exec(fields.code)?.[0] !== fields.code)) {
    throw new OtpInputError(422, { message: "Un code a six chiffres est requis.", errors: { code: ["Code invalide."] } });
  }
  return { phone, ...(verify ? { code: fields.code as string } : {}) };
}
