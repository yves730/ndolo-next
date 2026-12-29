import "server-only";
import { z } from "zod";
import { PasswordInputError, readAuthJson } from "./password-input";
import type { SocialProvider } from "./social-provider";

export class SocialInputError extends Error {
  constructor(public status: 400 | 413 | 415 | 422, public body: Record<string, unknown>) { super("Invalid social request"); }
}

const provider = z.enum(["google", "apple"]);
const proof = z.strictObject({
  provider,
  id_token: z.string().min(1).max(15000),
  challenge_id: z.string().uuid(),
});
const link = proof.extend({ current_password: z.string().refine((value) => [...value].length >= 1 && [...value].length <= 1024) });
export type SocialLoginInput = z.infer<typeof proof>;
export type SocialLinkInput = z.infer<typeof link>;

function invalid(field: string, message: string): never {
  throw new SocialInputError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors: { [field]: [message] } });
}

async function body(request: Request): Promise<unknown> {
  if (request.body === null) throw new SocialInputError(400, { message: "Malformed JSON" });
  try { return await readAuthJson(request); }
  catch (error) {
    if (error instanceof PasswordInputError) throw new SocialInputError(error.status, error.body);
    throw error;
  }
}

function validate<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const errors: Record<string, string[]> = Object.create(null);
    for (const issue of result.error.issues) {
      if (issue.code === "unrecognized_keys") for (const key of issue.keys) errors[key] = ["This field is not accepted."];
      else (errors[String(issue.path[0] ?? "body")] ??= []).push(issue.message);
    }
    throw new SocialInputError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors });
  }
  return result.data;
}

export async function parseSocialChallengeInput(request: Request): Promise<{ provider: SocialProvider }> {
  return validate(z.strictObject({ provider }), await body(request));
}

async function normalized(request: Request, fixedProvider?: SocialProvider): Promise<unknown> {
  const raw = await body(request);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const value = { ...raw } as Record<string, unknown>;
  if (Object.hasOwn(value, "token")) {
    if (Object.hasOwn(value, "id_token") && value.token !== value.id_token) invalid("token", "Conflicting aliases are not allowed.");
    value.id_token = value.token;
    delete value.token;
  }
  if (fixedProvider) {
    if (Object.hasOwn(value, "provider") && value.provider !== fixedProvider) invalid("provider", "Provider does not match this route.");
    value.provider = fixedProvider;
  }
  return value;
}

export async function parseSocialLoginInput(request: Request, fixedProvider?: SocialProvider): Promise<SocialLoginInput> {
  return validate(proof, await normalized(request, fixedProvider));
}

export async function parseSocialLinkInput(request: Request): Promise<SocialLinkInput> {
  return validate(link, await normalized(request));
}
