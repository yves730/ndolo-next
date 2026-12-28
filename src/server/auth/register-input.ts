import "server-only";
import { z } from "zod";

export class RegistrationInputError extends Error {
  constructor(public status: 400 | 413 | 415 | 422, public body: Record<string, unknown>) {
    super("Invalid registration request");
  }
}

const maximumBodyBytes = 42 * 1024 * 1024;
const maximumPhotoCharacters = 4 * Math.ceil(5 * 1024 * 1024 / 3);
const points = (value: string) => [...value].length;
const referenceId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const personName = z.string().refine((value) => points(value.trim()) >= 2, "At least two non-whitespace characters are required")
  .refine((value) => points(value) <= 255, "Name is too long");
const age = z.number().int().min(18).max(100);
const schema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().refine((value) => points(value) >= 8 && points(value) <= 1024, "Password must contain 8 to 1024 characters"),
  password_confirmation: z.string(),
  name: z.string().refine((value) => value.trim().length > 0 && points(value) <= 255, "Invalid name").optional(),
  first_name: personName,
  last_name: personName,
  gender: z.enum(["male", "female"]),
  date_of_birth: z.string(),
  denomination_id: referenceId.optional(),
  profession_id: referenceId.optional(),
  faith_level: z.enum(["new_convert", "growing_disciple", "mature", "leader"]).optional(),
  church_name: z.string().max(255).optional(),
  education_level: z.enum(["primary", "middle_school", "high_school", "vocational", "bachelor", "master", "doctorate", "other"]).optional(),
  bio: z.string().max(500).optional(),
  location_display: z.string().max(500).optional(),
  looking_for_gender: z.enum(["male", "female"]).optional(),
  min_age_preference: age.optional(),
  max_age_preference: age.optional(),
  relationship_goals: z.union([z.string().max(500), z.array(z.string().max(500)).max(10)]).optional(),
  interests: z.array(referenceId).max(10).refine((values) => new Set(values).size === values.length, "Duplicate interests are not allowed").optional(),
  photos: z.array(z.object({
    data: z.string().min(4).max(maximumPhotoCharacters)
      .refine((value) => value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.exec(value)?.[0] === value, "Invalid base64 photo"),
    is_main: z.boolean().optional(),
  })).max(6).refine((values) => values.filter((value) => value.is_main).length <= 1, "Only one main photo is allowed").optional(),
  height: z.number().int().min(90).max(250).optional(),
  marital_status: z.enum(["single", "divorced", "widowed", "separated"]).optional(),
});

export type RegistrationInput = Omit<z.infer<typeof schema>, "password_confirmation" | "name"> & { name: string };

export async function parseRegistrationInput(request: Request, now = new Date()): Promise<RegistrationInput> {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new RegistrationInputError(415, { message: "Content-Type must be application/json" });
  }
  if (Number(request.headers.get("Content-Length")) > maximumBodyBytes) {
    throw new RegistrationInputError(413, { message: "Request body too large" });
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
        if (size > maximumBodyBytes) {
          await reader.cancel().catch(() => {});
          throw new RegistrationInputError(413, { message: "Request body too large" });
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    if (error instanceof RegistrationInputError) throw error;
    throw new RegistrationInputError(400, { message: "Malformed JSON" });
  } finally {
    reader?.releaseLock();
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    throw new RegistrationInputError(400, { message: "Malformed JSON" });
  }
  const errors: Record<string, string[]> = {};
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    const raw = body as Record<string, unknown>;
    for (const field of ["phone", "phone_verification_token", "verification_token"]) {
      if (raw[field] !== undefined && raw[field] !== null && raw[field] !== "") {
        errors[field] = ["Phone verification is not supported during registration."];
      }
    }
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const field = typeof issue.path[0] === "string" ? issue.path[0] : "body";
      (errors[field] ??= []).push(issue.message);
    }
  } else {
    const data = result.data;
    if (data.password !== data.password_confirmation) errors.password_confirmation = ["Passwords must match."];
    const dob = data.date_of_birth;
    const date = /^\d{4}-\d{2}-\d{2}$/.exec(dob)?.[0] === dob ? new Date(`${dob}T00:00:00Z`) : new Date(NaN);
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid registration clock");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== dob) {
      errors.date_of_birth = ["A valid YYYY-MM-DD birth date is required."];
    } else {
      const years = now.getUTCFullYear() - date.getUTCFullYear() - (now.toISOString().slice(5, 10) < dob.slice(5) ? 1 : 0);
      if (years < 18 || years > 100) errors.date_of_birth = ["Age must be between 18 and 100."];
    }
    if (data.min_age_preference !== undefined && data.max_age_preference !== undefined && data.min_age_preference > data.max_age_preference) {
      errors.max_age_preference = ["Maximum age must not be less than minimum age."];
    }
    const name = data.name ?? `${data.first_name} ${data.last_name}`.trim();
    if (points(name) > 255) errors.name = ["Name is too long."];
    if (Object.keys(errors).length === 0) {
      const { password_confirmation: confirmation, ...input } = data;
      void confirmation;
      return { ...input, name };
    }
  }
  throw new RegistrationInputError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors });
}
