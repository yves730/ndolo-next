import "server-only";
import { z } from "zod";

export class PasswordInputError extends Error {
  constructor(public status: 400 | 413 | 415 | 422, public body: Record<string, unknown>) { super("Invalid password request"); }
}
const points = (value: string) => [...value].length;
const password = z.string().refine((value) => points(value) >= 8 && points(value) <= 1024, "Password must contain 8 to 1024 characters.");
const email = z.string().trim().email().max(255);
const changeSchema = z.strictObject({ current_password: z.string().refine((value) => points(value) >= 1 && points(value) <= 1024, "Current password is required and bounded."), password, password_confirmation: z.string() });
const forgotSchema = z.strictObject({ email });
const resetSchema = z.strictObject({ token: z.string().refine((value) => points(value) >= 1 && points(value) <= 200, "Token must contain 1 to 200 characters."), password, email: email.optional(), password_confirmation: z.string().optional() });
const deletionSchema = z.strictObject({ password: z.string().refine((value) => points(value) >= 1 && points(value) <= 1024, "Current password is required and bounded.") });
export type ChangePasswordInput = z.infer<typeof changeSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotSchema>;
export type ResetPasswordInput = z.infer<typeof resetSchema>;
export type AccountDeletionInput = z.infer<typeof deletionSchema>;

export function invalidPasswordField(field: string, message: string): never {
  throw new PasswordInputError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors: { [field]: [message] } });
}

async function jsonBody(request: Request): Promise<unknown> {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new PasswordInputError(415, { message: "Content-Type must be application/json" });
  if (Number(request.headers.get("Content-Length")) > 16384) throw new PasswordInputError(413, { message: "Request body too large" });
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void reader?.cancel().catch(() => {});
        reject(new PasswordInputError(400, { message: "Malformed JSON" }));
      }, 5000);
    });
    await Promise.race([timeout, (async () => {
      if (reader) while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16384) {
          void reader.cancel().catch(() => {});
          throw new PasswordInputError(413, { message: "Request body too large" });
        }
        chunks.push(value);
      }
    })()]);
  } catch (error) {
    if (error instanceof PasswordInputError) throw error;
    throw new PasswordInputError(400, { message: "Malformed JSON" });
  } finally { clearTimeout(timer); reader?.releaseLock(); }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw new PasswordInputError(400, { message: "Malformed JSON" }); }
}

export { jsonBody as readAuthJson };

function validate<T extends { password?: string; password_confirmation?: string }>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const errors: Record<string, string[]> = Object.create(null);
    for (const issue of result.error.issues) {
      if (issue.code === "unrecognized_keys") for (const field of issue.keys) errors[field] = ["This field is not accepted."];
      else (errors[String(issue.path[0] ?? "body")] ??= []).push(issue.message);
    }
    throw new PasswordInputError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors });
  }
  if (result.data.password_confirmation !== undefined && result.data.password !== result.data.password_confirmation) invalidPasswordField("password_confirmation", "Passwords must match.");
  return result.data;
}

export async function parseChangePasswordInput(request: Request): Promise<ChangePasswordInput> {
  let body = await jsonBody(request);
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    const raw = { ...body } as Record<string, unknown>;
    for (const [alias, key] of [["new_password", "password"], ["new_password_confirmation", "password_confirmation"]]) {
      if (Object.hasOwn(raw, alias)) {
        if (Object.hasOwn(raw, key) && raw[key] !== raw[alias]) invalidPasswordField(alias, "Conflicting aliases are not allowed.");
        raw[key] = raw[alias];
        delete raw[alias];
      }
    }
    body = raw;
  }
  return validate(changeSchema, body);
}

export async function parseForgotPasswordInput(request: Request): Promise<ForgotPasswordInput> {
  const result = forgotSchema.safeParse(await jsonBody(request));
  if (!result.success) invalidPasswordField("email", "A valid email address and no other fields are required.");
  return result.data;
}

export async function parseResetPasswordInput(request: Request): Promise<ResetPasswordInput> {
  return validate(resetSchema, await jsonBody(request));
}

export async function parseAccountDeletionInput(request: Request): Promise<AccountDeletionInput> {
  return validate(deletionSchema, await jsonBody(request));
}
