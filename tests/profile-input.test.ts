import { describe, expect, it, vi } from "vitest";
import api from "../contracts/openapi.json";
import me from "./fixtures/auth-me.expected.json";
import { apiValidator } from "./support/api-validator.mjs";

vi.mock("server-only", () => ({}));

import { parseProfileInput, ProfileInputError } from "@/server/profile-input";

const now = new Date("2026-12-28T23:59:59.999Z");
const maximumBytes = 64 * 1024;
const emoji = "\ud83d\ude00";
const encoder = new TextEncoder();
const request = (body: BodyInit | null, headers: HeadersInit = { "Content-Type": "application/json" }) =>
  new Request("http://localhost/api/v1/profile", { method: "PUT", headers, body });
const parse = (body: unknown, clock = now) => parseProfileInput(request(JSON.stringify(body)), clock);

async function invalid(promise: Promise<unknown>, status: number, field?: string) {
  const error = await promise.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(ProfileInputError);
  expect(error).toMatchObject({ status, body: { message: expect.any(String) } });
  if (field !== undefined) {
    const errors = (error as ProfileInputError).body.errors as Record<string, unknown>;
    expect(Object.hasOwn(errors, field)).toBe(true);
    expect(errors[field]).toEqual(expect.arrayContaining([expect.any(String)]));
  }
}

function streamed(chunks: Uint8Array[], length?: string) {
  let index = 0;
  const read = vi.fn(async () => index < chunks.length
    ? { done: false, value: chunks[index++] }
    : { done: true, value: undefined });
  const cancel = vi.fn(async () => {});
  const releaseLock = vi.fn();
  const getReader = vi.fn(() => ({ read, cancel, releaseLock }));
  const incoming = {
    headers: new Headers({ "Content-Type": "application/json", ...(length === undefined ? {} : { "Content-Length": length }) }),
    body: { getReader },
  } as unknown as Request;
  return { incoming, read, cancel, releaseLock, getReader };
}

describe("profile input transport", () => {
  it.each([undefined, "text/plain", "application/problem+json", "application/jsonp", "text/json"])(
    "rejects unsupported MIME %s before reading the body", async (mime) => {
      const stream = streamed([]);
      stream.incoming.headers.delete("Content-Type");
      if (mime !== undefined) stream.incoming.headers.set("Content-Type", mime);
      await invalid(parseProfileInput(stream.incoming, now), 415);
      expect(stream.getReader).not.toHaveBeenCalled();
    },
  );

  it.each(["application/json", "application/json; charset=utf-8", "Application/JSON; Charset=UTF-8"])(
    "accepts JSON MIME %s", async (mime) => {
      expect(await parseProfileInput(request("{}", { "Content-Type": mime }), now)).toEqual({});
    },
  );

  it.each(["", "{", "{\"bio\":}", "{} trailing", "{\"bio\":\"one\",}"])("rejects malformed JSON %j", async (body) => {
    await invalid(parseProfileInput(request(body), now), 400);
  });

  it("rejects a missing body and invalid UTF-8", async () => {
    await invalid(parseProfileInput(request(null), now), 400);
    await invalid(parseProfileInput(request(new Uint8Array([0xff])), now), 400);
  });

  it.each([[], [1], null, "text", 1, true])("rejects non-object JSON root %j", async (body) => {
    await invalid(parse(body), 422, "body");
  });

  it("rejects oversized Content-Length without opening the stream", async () => {
    const stream = streamed([], String(maximumBytes + 1));
    await invalid(parseProfileInput(stream.incoming, now), 413);
    expect(stream.getReader).not.toHaveBeenCalled();
  });

  it.each([undefined, "1", String(maximumBytes)])("accepts exactly 64 KiB streamed bytes with length %s", async (length) => {
    const json = JSON.stringify({ bio: emoji });
    const bytes = encoder.encode(json + " ".repeat(maximumBytes - encoder.encode(json).byteLength));
    expect(bytes.byteLength).toBe(maximumBytes);
    // Split inside the four-byte character, so decoding must wait for all chunks.
    const split = encoder.encode('{"bio":"').byteLength + 1;
    const stream = streamed([bytes.slice(0, split), bytes.slice(split, 40000), bytes.slice(40000)], length);
    expect(await parseProfileInput(stream.incoming, now)).toEqual({ bio: emoji });
    expect(stream.cancel).not.toHaveBeenCalled();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it.each([undefined, "1", String(maximumBytes)])("rejects the first overflowing chunk with length %s", async (length) => {
    const stream = streamed([new Uint8Array(maximumBytes), new Uint8Array(1), encoder.encode("{}")], length);
    await invalid(parseProfileInput(stream.incoming, now), 413);
    expect(stream.read).toHaveBeenCalledTimes(2);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("bounds bytes rather than characters for a multibyte body", async () => {
    const json = JSON.stringify({ bio: emoji.repeat(17000) });
    expect(json.length).toBeLessThan(maximumBytes);
    expect(encoder.encode(json).byteLength).toBeGreaterThan(maximumBytes);
    const stream = streamed([encoder.encode(json)]);
    await invalid(parseProfileInput(stream.incoming, now), 413);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("maps a rejected read to 400 and releases the reader", async () => {
    const stream = streamed([encoder.encode("{")]);
    stream.read.mockRejectedValueOnce(new Error("synthetic private transport error"));
    await invalid(parseProfileInput(stream.incoming, now), 400);
    expect(stream.cancel).not.toHaveBeenCalled();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("keeps the 413 and releases the reader when cancellation rejects", async () => {
    const stream = streamed([new Uint8Array(maximumBytes + 1)]);
    stream.cancel.mockRejectedValueOnce(new Error("synthetic cancellation error"));
    await invalid(parseProfileInput(stream.incoming, now), 413);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("releases a real stream lock after a read error", async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("synthetic read failure")); } });
    await invalid(parseProfileInput({ headers: new Headers({ "Content-Type": "application/json" }), body } as Request, now), 400);
    expect(body.locked).toBe(false);
  });
});

describe("profile partial-update validation", () => {
  it("accepts an empty update without inventing omitted fields", async () => {
    expect(await parse({})).toEqual({});
    expect(await parse({ bio: "Only bio" })).toEqual({ bio: "Only bio" });
  });

  it.each(["id", "user_id", "profile_id", "email", "password", "role", "roles", "is_verified", "is_active",
    "email_verified_at", "phone_verified_at", "photos", "profile_location_id", "locationId", "occupation",
    "latitude", "longitude", "firstName", "dateOfBirth", "unexpected"])(
    "rejects unknown %s even beside a valid update", async (key) => {
      await invalid(parse({ bio: "Must not silently succeed", [key]: "forbidden" }), 422, key);
    },
  );

  it.each(["__proto__", "constructor", "prototype"])("rejects JSON-owned %s without pollution", async (key) => {
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    // JSON.parse creates an own __proto__ key, unlike an object literal setter.
    const raw = `{"bio":"Must not succeed","${key}":{"profileInputPolluted":true}}`;
    const body = JSON.parse(raw);
    expect(Object.hasOwn(body, key)).toBe(true);
    try {
      await invalid(parseProfileInput(request(raw), now), 422, key);
    } finally {
      expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(before);
      expect(Object.hasOwn({}, "profileInputPolluted")).toBe(false);
      expect(({} as Record<string, unknown>).profileInputPolluted).toBeUndefined();
    }
  });

  const aliases = [
    ["education", "education_level", "master", "bachelor"],
    ["marriageIntention", "marriage_intention", "few-years", "immediately"],
    ["favoriteBibleVerse", "favorite_bible_verse", "one", "two"],
    ["personalityTraits", "personality_traits", [1, 2], [2, 1]],
  ] as const;

  it.each(aliases)("maps %s and accepts identical canonical companions", async (alias, canonical, value) => {
    expect(await parse({ [alias]: value })).toEqual({ [canonical]: value });
    expect(await parse({ [alias]: value, [canonical]: value })).toEqual({ [canonical]: value });
    expect(await parse({ [alias]: null, [canonical]: null })).toEqual({ [canonical]: null });
  });

  it.each(aliases)("rejects conflicting %s rather than accepting a valid companion", async (alias, canonical, value, different) => {
    await invalid(parse({ bio: "Valid companion", [alias]: value, [canonical]: different }), 422, alias);
    await invalid(parse({ [alias]: value, [canonical]: null }), 422, alias);
  });

  it("compares alias values before trimming or blank normalization", async () => {
    await invalid(parse({ favoriteBibleVerse: " verse ", favorite_bible_verse: "verse" }), 422, "favoriteBibleVerse");
    await invalid(parse({ favoriteBibleVerse: " ", favorite_bible_verse: null }), 422, "favoriteBibleVerse");
  });

  it.each(["first_name", "last_name", "gender", "date_of_birth"])("rejects null required-when-provided %s", async (field) => {
    await invalid(parse({ [field]: null }), 422, field);
  });

  it("preserves explicit null on nullable scalars and relations, unlike omission or []", async () => {
    const fields = ["height", "bio", "favorite_bible_verse", "denomination_id", "profession_id", "faith_level",
      "church_name", "education_level", "marital_status", "marriage_intention", "looking_for_gender",
      "min_age_preference", "max_age_preference", "relationship_goals", "location_display", "interests", "personality_traits"];
    const body = Object.fromEntries(fields.map((field) => [field, null]));
    expect(await parse(body)).toEqual(body);
    expect(await parse({ interests: [], personality_traits: [] })).toEqual({ interests: [], personality_traits: [] });
  });

  it.each(["bio", "favorite_bible_verse", "church_name", "location_display"])("normalizes blank optional %s to null", async (field) => {
    for (const value of ["", " \t\n ", "\u2003"]) expect(await parse({ [field]: value })).toEqual({ [field]: null });
    expect(await parse({ [field]: " text " })).toEqual({ [field]: "text" });
  });

  it.each(["first_name", "last_name"])("trims %s but rejects blank names", async (field) => {
    expect(await parse({ [field]: " Alice " })).toEqual({ [field]: "Alice" });
    for (const value of ["", " \t ", "\u2003"]) await invalid(parse({ [field]: value }), 422, field);
  });

  it.each([
    ["first_name", 100], ["last_name", 100], ["bio", 1000], ["favorite_bible_verse", 1000],
    ["church_name", 200], ["location_display", 500], ["relationship_goals", 500],
  ] as const)("counts Unicode code points at the %s limit of %i", async (field, maximum) => {
    const value = emoji.repeat(maximum);
    expect(await parse({ [field]: value })).toEqual({ [field]: value });
    await invalid(parse({ [field]: value + emoji }), 422, field);
    // Combining marks are separate code points, not a single grapheme.
    await invalid(parse({ [field]: "e\u0301".repeat(maximum) }), 422, field);
  });

  it.each(["denomination_id", "profession_id", "interests", "personality_traits"])("bounds safe-integer IDs in %s", async (field) => {
    const body = (value: unknown) => ({ [field]: field.endsWith("_id") ? value : [value] });
    for (const value of [1, Number.MAX_SAFE_INTEGER]) expect(await parse(body(value))).toEqual(body(value));
    for (const value of [0, -1, 1.5, "1", true, Number.MAX_SAFE_INTEGER + 1]) await invalid(parse(body(value)), 422, field);
    if (!field.endsWith("_id")) await invalid(parse(body(null)), 422, field);
  });

  it.each(["interests", "personality_traits"])("requires distinct arrays of at most 10 IDs for %s", async (field) => {
    const ten = Array.from({ length: 10 }, (_, index) => index + 1);
    expect(await parse({ [field]: ten })).toEqual({ [field]: ten });
    for (const value of [[...ten, 11], [1, 1], "1", 1, {}]) await invalid(parse({ [field]: value }), 422, field);
  });

  it("keeps goals independent of marriage intention and bounds arrays and their strings", async () => {
    for (const relationship_goals of ["friendship", "", [], Array(10).fill(emoji.repeat(500))]) {
      expect(await parse({ relationship_goals })).toEqual({ relationship_goals });
    }
    expect(await parse({ marriage_intention: "immediately" })).toEqual({ marriage_intention: "immediately" });
    for (const relationship_goals of [Array(11).fill("friendship"), [emoji.repeat(501)], [1], [null], {}]) {
      await invalid(parse({ relationship_goals }), 422, "relationship_goals");
    }
  });

  it("accepts inclusive height and preference limits without supplying a missing bound", async () => {
    for (const height of [50, 250]) expect(await parse({ height })).toEqual({ height });
    for (const field of ["min_age_preference", "max_age_preference"]) {
      for (const value of [18, 100]) expect(await parse({ [field]: value })).toEqual({ [field]: value });
      for (const value of [17, 101, 18.5, "18"]) await invalid(parse({ [field]: value }), 422, field);
    }
    for (const height of [49, 251, 50.5, "50"]) await invalid(parse({ height }), 422, "height");
    expect(await parse({ min_age_preference: 18, max_age_preference: 18 })).toEqual({ min_age_preference: 18, max_age_preference: 18 });
    await invalid(parse({ min_age_preference: 40, max_age_preference: 30 }), 422, "max_age_preference");
  });

  it.each(["gender", "faith_level", "education_level", "marital_status", "marriage_intention", "looking_for_gender"])(
    "rejects unrecognized enum %s", async (field) => { await invalid(parse({ [field]: "unknown" }), 422, field); },
  );
});

describe("profile UTC calendar validation", () => {
  it.each(["2008-12-28", "1926-12-28", "1925-12-29", "2000-02-29", "2004-02-29"])(
    "accepts real date %s at inclusive ages 18 through 100", async (date_of_birth) => {
      expect(await parse({ date_of_birth })).toEqual({ date_of_birth });
    },
  );

  it.each(["2008-12-29", "1925-12-28", "2027-01-01", "2001-02-29", "1900-02-29", "2000-02-30",
    "2000-04-31", "2000-00-01", "2000-13-01", "2000-01-00", "2000-2-01", "00-01-01",
    "2000-01-01T00:00:00Z", "2000-01-01\n", " 2000-01-01", "not-a-date", ""])(
    "rejects invalid or out-of-age date %j", async (date_of_birth) => { await invalid(parse({ date_of_birth }), 422, "date_of_birth"); },
  );

  it("turns 18 on the UTC date, not the clock's offset-local date", async () => {
    const clock = new Date("2026-12-29T00:30:00+02:00");
    await invalid(parse({ date_of_birth: "2008-12-29" }, clock), 422, "date_of_birth");
    expect(await parse({ date_of_birth: "2008-12-28" }, clock)).toEqual({ date_of_birth: "2008-12-28" });
  });

  it("handles a leap-day eighteenth birthday and the day before it", async () => {
    await invalid(parse({ date_of_birth: "2008-02-29" }, new Date("2026-02-28T23:59:59Z")), 422, "date_of_birth");
    expect(await parse({ date_of_birth: "2008-02-29" }, new Date("2026-03-01T00:00:00Z"))).toEqual({ date_of_birth: "2008-02-29" });
    expect(await parse({ date_of_birth: "2000-02-29" }, new Date("2024-02-29T00:00:00Z"))).toEqual({ date_of_birth: "2000-02-29" });
  });

  it.each([{}, { date_of_birth: "2000-02-29" }])("treats an invalid clock as a technical error for %j", async (body) => {
    const error = await parse(body, new Date(NaN)).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ProfileInputError);
    expect(error).toMatchObject({ message: "Invalid profile clock" });
  });
});

describe("profile OpenAPI examples", () => {
  it("validates canonical, aliased, omitted and null input examples", async () => {
    const validate = apiValidator(api.components.schemas.ProfileUpdateInput);
    const examples = [{}, { first_name: "Alice", date_of_birth: "2000-02-29", height: 50,
      bio: emoji.repeat(1000), denomination_id: Number.MAX_SAFE_INTEGER, interests: [1, 2], personality_traits: [] },
    { education: "master", marriageIntention: "few-years", favoriteBibleVerse: "verse", personalityTraits: [1] },
    { bio: null, profession_id: null, interests: null, personality_traits: null, relationship_goals: Array(10).fill("friendship") }];
    for (const example of examples) {
      expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
      await expect(parse(example)).resolves.toEqual(expect.any(Object));
    }
    for (const example of [{ occupation: "free text" }, { first_name: null }, { profession_id: Number.MAX_SAFE_INTEGER + 1 },
      { interests: [1, 1] }, { relationship_goals: Array(11).fill("friendship") }, { date_of_birth: "2001-02-29" }]) {
      expect(validate(example), JSON.stringify(example)).toBe(false);
    }
  });

  it("validates the complete update response and requires its message and own-profile additions", () => {
    const validate = apiValidator(api.components.schemas.ProfileUpdateResponse);
    const data = { ...me.profile, profileImage: "http://localhost:3000/profile-photos/main.jpg",
      personalityTraits: [{ id: 7, label: "Patient", emoji: "" }] };
    const response = { success: true, message: "Profile updated", data };
    expect(validate(response), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...response, data: { ...data, profileImage: null, personalityTraits: [] } }), JSON.stringify(validate.errors)).toBe(true);
    const { message, ...withoutMessage } = response;
    void message;
    expect(validate(withoutMessage)).toBe(false);
    expect(validate({ ...response, success: false })).toBe(false);
    expect(validate({ ...response, unexpected: true })).toBe(false);
    expect(validate({ ...response, data: me.profile })).toBe(false);
    expect(validate({ ...response, data: { ...data, unexpected: true } })).toBe(false);
  });
});
