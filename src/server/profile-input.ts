import "server-only";
import { z } from "zod";

export class ProfileInputError extends Error {
  constructor(public status: 400 | 413 | 415 | 422, public body: Record<string, unknown>) {
    super("Invalid profile update");
  }
}

const points = (value: string) => [...value].length;
const text = (maximum: number) => z.string().refine((value) => points(value) <= maximum, "Text is too long");
const optionalText = (maximum: number) => text(maximum).transform((value) => value.trim() || null).nullable().optional();
const name = text(100).refine((value) => value.trim().length > 0, "A non-blank name is required").transform((value) => value.trim());
const reference = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const relation = z.array(reference).max(10).refine((values) => new Set(values).size === values.length, "Duplicate IDs are not allowed").nullable().optional();
const age = z.number().int().min(18).max(100).nullable().optional();
const schema = z.strictObject({
  first_name: name.optional(), last_name: name.optional(), gender: z.enum(["male", "female"]).optional(),
  date_of_birth: z.string().optional(), height: z.number().int().min(50).max(250).nullable().optional(),
  bio: optionalText(1000), favorite_bible_verse: optionalText(1000), church_name: optionalText(200),
  location_display: optionalText(500), denomination_id: reference.nullable().optional(), profession_id: reference.nullable().optional(),
  faith_level: z.enum(["new_convert", "growing_disciple", "mature", "leader"]).nullable().optional(),
  education_level: z.enum(["primary", "middle_school", "high_school", "vocational", "bachelor", "master", "doctorate", "other"]).nullable().optional(),
  marital_status: z.enum(["single", "divorced", "widowed", "separated"]).nullable().optional(),
  marriage_intention: z.enum(["immediately", "within-6-months", "within-year", "few-years", "not-sure"]).nullable().optional(),
  looking_for_gender: z.enum(["male", "female"]).nullable().optional(), min_age_preference: age, max_age_preference: age,
  relationship_goals: z.union([text(500), z.array(text(500)).max(10)]).nullable().optional(),
  interests: relation, personality_traits: relation,
});

export type ProfileInput = z.infer<typeof schema>;

export function invalidProfileField(field: string, message: string): never {
  throw new ProfileInputError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors: { [field]: [message] } });
}

export async function readJsonBody(request: Request): Promise<unknown> {
  const maximumBytes = 64 * 1024;
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ProfileInputError(415, { message: "Content-Type must be application/json" });
  }
  if (Number(request.headers.get("Content-Length")) > maximumBytes) throw new ProfileInputError(413, { message: "Request body too large" });
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void reader?.cancel().catch(() => {});
        reject(new ProfileInputError(400, { message: "Malformed JSON" }));
      }, 5000);
    });
    await Promise.race([timeout, (async () => {
      if (reader) while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maximumBytes) {
          void reader.cancel().catch(() => {});
          throw new ProfileInputError(413, { message: "Request body too large" });
        }
        chunks.push(value);
      }
    })()]);
  } catch (error) {
    if (error instanceof ProfileInputError) throw error;
    throw new ProfileInputError(400, { message: "Malformed JSON" });
  } finally { clearTimeout(timer); reader?.releaseLock(); }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw new ProfileInputError(400, { message: "Malformed JSON" }); }
}

export async function parseProfileInput(request: Request, now = new Date()): Promise<ProfileInput> {
  let body = await readJsonBody(request);
  const errors: Record<string, string[]> = {};
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    const raw = { ...body } as Record<string, unknown>;
    for (const [alias, canonical] of Object.entries({ education: "education_level", marriageIntention: "marriage_intention",
      favoriteBibleVerse: "favorite_bible_verse", personalityTraits: "personality_traits" })) {
      if (Object.hasOwn(raw, alias)) {
        if (Object.hasOwn(raw, canonical) && JSON.stringify(raw[canonical]) !== JSON.stringify(raw[alias])) {
          errors[alias] = ["Conflicting aliases are not allowed."];
        } else raw[canonical] = raw[alias];
        delete raw[alias];
      }
    }
    body = raw;
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    for (const issue of result.error.issues) {
      if (issue.code === "unrecognized_keys") {
        for (const key of issue.keys) Object.defineProperty(errors, key, { value: ["This field cannot be updated."], enumerable: true, configurable: true, writable: true });
      } else {
        const field = typeof issue.path[0] === "string" ? issue.path[0] : "body";
        (errors[field] ??= []).push(issue.message);
      }
    }
  } else {
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid profile clock");
    const dob = result.data.date_of_birth;
    if (dob !== undefined) {
      const date = /^\d{4}-\d{2}-\d{2}$/.exec(dob)?.[0] === dob ? new Date(`${dob}T00:00:00Z`) : new Date(NaN);
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== dob) errors.date_of_birth = ["A valid YYYY-MM-DD birth date is required."];
      else {
        const years = now.getUTCFullYear() - date.getUTCFullYear() - (now.toISOString().slice(5, 10) < dob.slice(5) ? 1 : 0);
        if (years < 18 || years > 100) errors.date_of_birth = ["Age must be between 18 and 100."];
      }
    }
    const { min_age_preference: minimum, max_age_preference: maximum } = result.data;
    if (minimum != null && maximum != null && minimum > maximum) errors.max_age_preference = ["Maximum age must not be less than minimum age."];
    if (!Object.keys(errors).length) return result.data;
  }
  throw new ProfileInputError(422, { message: "Les donn\u00e9es fournies sont invalides.", errors });
}
