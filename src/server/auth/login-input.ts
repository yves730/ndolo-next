import "server-only";
import { z } from "zod";

export class LoginInputError extends Error {
  constructor(public status: 400 | 413 | 415 | 422, public body: Record<string, unknown>) {
    super("Invalid login request");
  }
}

const schema = z.object({
  email: z.string({ error: "L'adresse email est requise." }).trim()
    .email({ error: "L'adresse email doit \u00eatre valide." }).max(255),
  password: z.string({ error: "Le mot de passe est requis." })
    .refine((value) => [...value].length >= 8, { error: "Le mot de passe doit contenir au moins 8 caract\u00e8res." })
    .refine((value) => [...value].length <= 1024, { error: "Le mot de passe est trop long." }),
  remember: z.union([z.boolean(), z.literal(0), z.literal(1), z.literal("0"), z.literal("1")]).optional(),
  rememberMe: z.boolean().optional(),
});

export type LoginCredentials = { email: string; password: string };

export async function parseLoginInput(request: Request): Promise<LoginCredentials> {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new LoginInputError(415, { message: "Content-Type must be application/json" });
  }
  const maximum = 16_384;
  if (Number(request.headers.get("Content-Length")) > maximum) {
    throw new LoginInputError(413, { message: "Request body too large" });
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maximum) {
          await reader.cancel().catch(() => {});
          throw new LoginInputError(413, { message: "Request body too large" });
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    if (error instanceof LoginInputError) throw error;
    throw new LoginInputError(400, { message: "Malformed JSON" });
  } finally {
    reader?.releaseLock();
  }
  let body: unknown;
  try {
    body = size === 0 ? {} : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new LoginInputError(400, { message: "Malformed JSON" });
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    const errors: Record<string, string[]> = {};
    for (const issue of result.error.issues) {
      const field = typeof issue.path[0] === "string" ? issue.path[0] : "body";
      (errors[field] ??= []).push(issue.message);
    }
    throw new LoginInputError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors });
  }
  return { email: result.data.email, password: result.data.password };
}
