import "server-only";
import type { ReadDatabase } from "../database";
import type { SanctumIdentity } from "./sanctum";

type Row = Record<string, unknown>;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function storageError(): never {
  throw new Error("Invalid auth/me storage data");
}

function text(value: unknown): string | null {
  if (value === null || typeof value === "string") return value;
  return storageError();
}

function requiredText(value: unknown): string {
  return text(value) ?? storageError();
}

function integer(value: unknown): number {
  if (typeof value === "bigint") {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.exec(value)?.[0] === value) {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  return storageError();
}

function id(value: unknown): number {
  const number = integer(value);
  return number > 0 ? number : storageError();
}

function nullableInteger(value: unknown): number | null {
  return value === null ? null : integer(value);
}

function boolean(value: unknown): boolean | null {
  if (value === null) return null;
  if (value === true || value === false) return value;
  const number = integer(value);
  if (number === 0 || number === 1) return number === 1;
  return storageError();
}

function coordinate(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" &&
    !(typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.exec(value)?.[0] === value)) {
    return storageError();
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : storageError();
}

function timestamp(value: unknown): string | null {
  if (value === null) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return storageError();
    value = value.toISOString();
  }
  if (typeof value !== "string") return storageError();
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!parts || parts[0] !== value) return storageError();
  const local = new Date(`${parts[1]}T${parts[2]}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== `${parts[1]}T${parts[2]}`) {
    return storageError();
  }
  if (parts[4] && parts[4] !== "Z") {
    const hours = Number(parts[4].slice(1, 3));
    const minutes = Number(parts[4].slice(4, 6));
    if (hours > 23 || minutes > 59) return storageError();
  }
  const utc = new Date(`${parts[1]}T${parts[2]}${parts[4] ?? "Z"}`);
  if (!Number.isFinite(utc.getTime())) return storageError();
  return `${utc.toISOString().slice(0, 19)}.${(parts[3] ?? "").padEnd(6, "0")}Z`;
}

export function birthDate(value: unknown, now: Date): { date: string; age: number } {
  if (value === null) return storageError();
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return storageError();
    value = value.toISOString().slice(0, 10);
  }
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return storageError();
  const date = timestamp(`${value}T00:00:00Z`)!;
  // Safe policy: never let Carbon-style rollover or a future DOB produce a misleading age.
  if (value > now.toISOString().slice(0, 10)) return storageError();
  const year = Number(value.slice(0, 4));
  const birthdayPassed = now.toISOString().slice(5, 10) >= value.slice(5, 10);
  return { date, age: now.getUTCFullYear() - year - (birthdayPassed ? 0 : 1) };
}

const labels = {
  gender: { male: "Homme", female: "Femme" },
  marital: { single: "C\u00e9libataire", divorced: "Divorc\u00e9(e)", widowed: "Veuf/Veuve", separated: "S\u00e9par\u00e9(e)" },
  intention: {
    immediately: "Imm\u00e9diatement", "within-6-months": "Dans les 6 mois",
    "within-year": "Dans l'ann\u00e9e", "few-years": "Dans quelques ann\u00e9es", "not-sure": "Je ne suis pas s\u00fbr",
  },
  faith: { new_convert: "Nouveau croyant", growing_disciple: "Disciple en croissance", mature: "Foi mature", leader: "Leader spirituel" },
  education: {
    primary: "Primary Education", middle_school: "Middle School", high_school: "High School",
    vocational: "Vocational Training", bachelor: "Bachelor's Degree", master: "Master's Degree",
    doctorate: "Doctorate/PhD", other: "Other",
  },
} as const;

export function enumValue(value: unknown, kind: keyof typeof labels): { value: string | null; label: string | null } {
  const raw = text(value);
  const legacy = kind === "gender" || kind === "marital" || kind === "intention";
  if (raw === null || (legacy && raw === "")) return { value: null, label: null };
  // PHP trim/strtolower are ASCII-only here, including for accented French labels.
  const normalize = (input: string) => input.replace(/^[ \t\n\r\x00\x0b]+|[ \t\n\r\x00\x0b]+$/g, "")
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const candidate = legacy ? normalize(raw) : raw;
  for (const [key, label] of Object.entries(labels[kind])) {
    if (candidate === key || (legacy && candidate === normalize(label))) return { value: key, label };
  }
  return storageError();
}

function json(value: unknown): Json {
  if (value === null) return null;
  if (typeof value !== "string") return storageError();
  try {
    return JSON.parse(value) as Json;
  } catch {
    return storageError();
  }
}

function phpTruthy(value: Json): boolean {
  if (value === null || value === false || value === 0 || value === "" || value === "0") return false;
  // JSON objects become associative PHP arrays in the settings cast.
  if (typeof value === "object") return Object.keys(value).length !== 0;
  return true;
}

function storageBase(): string {
  const override = process.env.PUBLIC_STORAGE_URL;
  const raw = override ?? `${(process.env.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "")}/storage`;
  return validatedBase(raw);
}

export function validatedBase(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Invalid public storage URL configuration"); }
  if (!/^https?:\/\//i.test(raw) || /[\x00-\x20\x7f\\?#]/.test(raw) || /^https?:\/\/[^/]*@/i.test(raw) ||
    !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid public storage URL configuration");
  }
  return raw.replace(/\/+$/, "");
}

export function photoUrl(value: unknown, base: string): string {
  if (typeof value !== "string" || value === "") return storageError();
  let decoded = value;
  // Inspect encoded separators/traversal too, without rewriting valid stored paths.
  for (let depth = 0; depth < 8; depth++) {
    if (/^[\/]|[\\\x00-\x1f\x7f?#]|^[a-z][a-z0-9+.-]*:/i.test(decoded) ||
      decoded.split("/").some((part) => part === "." || part === "..")) return storageError();
    let next: string;
    try { next = decodeURIComponent(decoded); } catch { return storageError(); }
    if (next === decoded) return `${base}/${value}`;
    decoded = next;
  }
  return storageError();
}

const profileColumns = `id, first_name, last_name, gender, marital_status, marriage_intention, date_of_birth,
      height, bio, favorite_bible_verse, denomination_id, faith_level, church_name, profile_location_id, location_display,
      location_precise, profession_id, education_level, looking_for_gender, min_age_preference,
      max_age_preference, CAST(relationship_goals AS CHAR) AS relationship_goals,
      is_active, is_verified, created_at, updated_at`;

async function projectProfileRow(
  database: ReadDatabase,
  p: Row,
  now: Date,
  options: { mainPhoto: boolean; personalityTraits: boolean; storedLocationFallback: boolean },
) {
  const bindId = (value: unknown) => {
    const safe = id(value);
    return database.dialect === "sqlite" ? BigInt(safe) : String(safe);
  };
  const profileId = bindId(p.id);
  const [denominations, professions, locations, photoRows, interestRows, mainPhotoRows, traitRows] = await Promise.all([
    p.denomination_id === null ? [] : database.all<Row>(
      "SELECT id, name FROM denominations WHERE id = ? AND deleted_at IS NULL LIMIT 2", [bindId(p.denomination_id)],
    ),
    p.profession_id === null ? [] : database.all<Row>(
      "SELECT id, name FROM professions WHERE id = ? LIMIT 2", [bindId(p.profession_id)],
    ),
    p.profile_location_id === null ? [] : database.all<Row>(
      "SELECT city, state, country, latitude, longitude FROM profile_locations WHERE id = ? LIMIT 2", [bindId(p.profile_location_id)],
    ),
    database.all<Row>(
      "SELECT id, path, thumbnail_path, is_main, `order`, created_at FROM profile_photos WHERE profile_id = ? ORDER BY `order`", [profileId],
    ),
    database.all<Row>(
      `SELECT interests.id, interests.name, interests.category, interests.icon, interests.created_at
        FROM interests INNER JOIN interest_profile ON interest_profile.interest_id = interests.id
        WHERE interest_profile.profile_id = ?`, [profileId],
    ),
    options.mainPhoto ? database.all<Row>(
      "SELECT path FROM profile_photos WHERE profile_id = ? AND is_main = 1 ORDER BY `order` LIMIT 1", [profileId],
    ) : [],
    options.personalityTraits ? database.all<Row>(
      `SELECT personality_traits.id, personality_traits.label, personality_traits.emoji
        FROM personality_traits INNER JOIN personality_trait_profile
          ON personality_trait_profile.personality_trait_id = personality_traits.id
        WHERE personality_trait_profile.profile_id = ? ORDER BY personality_traits.id`, [profileId],
    ) : [],
  ]);
  if (denominations.length > 1 || professions.length > 1 || locations.length > 1) return storageError();
  const named = (rows: Row[]) => rows.length ? { id: id(rows[0].id), name: requiredText(rows[0].name) } : null;
  const l = locations[0];
  const location = l ? {
    city: requiredText(l.city), state: text(l.state), country: requiredText(l.country),
    latitude: coordinate(l.latitude), longitude: coordinate(l.longitude),
  } : null;
  const base = photoRows.length ? storageBase() : "";
  const photos = photoRows.map((photo) => ({
    id: id(photo.id), url: photoUrl(photo.path, base),
    thumbnailUrl: photo.thumbnail_path === null || photo.thumbnail_path === "" || photo.thumbnail_path === "0" ? null : photoUrl(photo.thumbnail_path, base),
    isMain: boolean(photo.is_main) ?? storageError(), order: integer(photo.order), createdAt: timestamp(photo.created_at),
  }));
  const interests = interestRows.map((interest) => ({
    id: id(interest.id), name: requiredText(interest.name), category: requiredText(interest.category),
    icon: text(interest.icon), createdAt: timestamp(interest.created_at),
  }));
  const gender = enumValue(p.gender, "gender");
  const marital = enumValue(p.marital_status, "marital");
  const intention = enumValue(p.marriage_intention, "intention");
  const faith = enumValue(p.faith_level, "faith");
  const education = enumValue(p.education_level, "education");
  const lookingFor = enumValue(p.looking_for_gender, "gender");
  const dob = birthDate(p.date_of_birth, now);
  const firstName = requiredText(p.first_name);
  const lastName = requiredText(p.last_name);
  return {
    id: id(p.id), firstName, lastName, fullName: `${firstName ?? ""} ${lastName ?? ""}`,
    gender: gender.value, genderLabel: gender.label,
    maritalStatus: marital.value, maritalStatusLabel: marital.label,
    marriageIntention: intention.value, marriageIntentionLabel: intention.label,
    dateOfBirth: dob.date, age: dob.age, height: nullableInteger(p.height), bio: text(p.bio),
    favoriteBibleVerse: text(p.favorite_bible_verse), denomination: named(denominations),
    faithLevel: faith.value, faithLevelLabel: faith.label, churchName: text(p.church_name), location,
    locationDisplay: location
      ? [location.city, location.state, location.country].filter((part) => part !== null && part !== "" && part !== "0").join(", ")
      : (options.storedLocationFallback ? text(p.location_display) : null) ?? "Non sp\u00e9cifi\u00e9e",
    locationPrecise: boolean(p.location_precise) ?? false, profession: named(professions),
    educationLevel: education.value, educationLevelLabel: education.label,
    photos, photoCount: photos.length, interests, interestCount: interests.length,
    lookingForGender: lookingFor.value, lookingForGenderLabel: lookingFor.label,
    minAgePreference: nullableInteger(p.min_age_preference), maxAgePreference: nullableInteger(p.max_age_preference),
    relationshipGoals: json(p.relationship_goals), isActive: boolean(p.is_active) ?? storageError(), isVerified: boolean(p.is_verified) ?? storageError(),
    createdAt: timestamp(p.created_at), updatedAt: timestamp(p.updated_at),
    ...(options.personalityTraits ? {
      personalityTraits: traitRows.map((trait) => ({
        id: id(trait.id), label: requiredText(trait.label), emoji: requiredText(trait.emoji),
      })),
    } : {}),
    ...(options.mainPhoto ? {
      profileImage: mainPhotoRows.length
        ? photoUrl(mainPhotoRows[0].path, validatedBase(process.env.APP_URL ?? "http://localhost:3000"))
        : null,
    } : {}),
  };
}

export async function projectOwnProfile(
  database: ReadDatabase,
  identity: Pick<SanctumIdentity, "userId">,
  now: Date,
  includeMainPhoto = false,
) {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid auth/me clock");
  if (typeof identity.userId !== "string" || !/^[0-9]+$/.test(identity.userId) || BigInt(identity.userId) <= BigInt(0)) {
    return storageError();
  }
  const userId = database.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId;
  const profiles = await database.all<Row>(
    `SELECT ${profileColumns} FROM profiles WHERE user_id = ? AND deleted_at IS NULL LIMIT 2`, [userId],
  );
  if (profiles.length > 1) return storageError();
  return profiles.length ? await projectProfileRow(database, profiles[0], now, {
    mainPhoto: includeMainPhoto, personalityTraits: includeMainPhoto, storedLocationFallback: true,
  }) : null;
}

export async function projectOtherProfile(database: ReadDatabase, profileId: string, now: Date) {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid auth/me clock");
  if (typeof profileId !== "string" || profileId === "" || /[^0-9]/.test(profileId)) return null;
  const numericId = BigInt(profileId);
  const maximum = database.dialect === "sqlite" ? BigInt("9223372036854775807") : BigInt("18446744073709551615");
  if (numericId <= BigInt(0) || numericId > maximum) return null;
  // Preserve decimal precision through the driver, including beyond JS safe integers.
  const key = database.dialect === "sqlite" ? numericId : numericId.toString();
  const profiles = await database.all<Row>(
    `SELECT ${profileColumns} FROM profiles WHERE id = ? AND deleted_at IS NULL LIMIT 2`, [key],
  );
  if (profiles.length > 1) return storageError();
  return profiles.length ? await projectProfileRow(database, profiles[0], now, {
    mainPhoto: true, personalityTraits: false, storedLocationFallback: false,
  }) : null;
}

export async function projectAuthMe(database: ReadDatabase, identity: Pick<SanctumIdentity, "userId">, now: Date) {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid auth/me clock");
  const safe = id(identity.userId);
  const userId = database.dialect === "sqlite" ? BigInt(safe) : String(safe);
  const users = await database.all<Row>(
    "SELECT id, name, username, email, email_verified_at, created_at FROM users WHERE id = ? LIMIT 2", [userId],
  );
  if (users.length !== 1) return storageError();
  const u = users[0];
  const user = {
    id: id(u.id), name: requiredText(u.name), username: requiredText(u.username), email: requiredText(u.email),
    email_verified_at: timestamp(u.email_verified_at), created_at: timestamp(u.created_at),
  };
  const profile = await projectOwnProfile(database, identity, now, false);
  const settingsRows = await database.all<Row>(
    `SELECT \`key\`, CAST(\`value\` AS CHAR) AS value FROM settings WHERE \`key\` IN (
      'subscription.enabled', 'subscription.alternative_message', 'payment.stripe_enabled',
      'payment.paypal_enabled', 'payment.flutterwave_enabled', 'payment.cinetpay_enabled', 'payment.maviance_enabled')`,
  );
  const settings = new Map<string, Json>();
  const allowed = new Set([
    "subscription.enabled", "subscription.alternative_message", "payment.stripe_enabled",
    "payment.paypal_enabled", "payment.flutterwave_enabled", "payment.cinetpay_enabled", "payment.maviance_enabled",
  ]);
  for (const row of settingsRows) {
    const key = text(row.key);
    if (key === null || !allowed.has(key) || settings.has(key)) return storageError();
    settings.set(key, json(row.value));
  }
  const message = settings.has("subscription.alternative_message")
    ? settings.get("subscription.alternative_message")!
    : "La version premium arrive tr\u00e8s bient\u00f4t ! Profitez de l'application gratuitement pour l'instant.";
  if (message !== null && typeof message !== "string") return storageError();
  return {
    user, profile,
    subscription_enabled: phpTruthy(settings.get("subscription.enabled") ?? false),
    subscription_alternative_message: message,
    available_payment_methods: ["stripe", "paypal", "flutterwave", "cinetpay", "maviance"].filter((provider) => {
      const key = `payment.${provider}_enabled`;
      return phpTruthy(settings.has(key) ? settings.get(key)! : provider === "stripe");
    }),
  };
}
