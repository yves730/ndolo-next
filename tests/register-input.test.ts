import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { parseRegistrationInput, RegistrationInputError } from "@/server/auth/register-input";

const now = new Date("2026-12-28T12:00:00Z");
const minimal = {
  email: "alice@example.invalid", password: "synthetic-password", password_confirmation: "synthetic-password",
  first_name: "Alice", last_name: "Example", gender: "female", date_of_birth: "2000-02-29",
};
const request = (body: unknown) => new Request("http://localhost/api/v1/auth/register", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const parse = (body: unknown) => parseRegistrationInput(request(body), now);

describe("registration input without storage", () => {
  it("accepts the audited mobile final payload", async () => {
    const mobile = {
      ...minimal, name: "Alice Example", denomination_id: 1, profession_id: 2, faith_level: "growing_disciple",
      church_name: "Example church", location_display: "Douala, Cameroon", education_level: "bachelor",
      bio: "Synthetic biography", looking_for_gender: "male", min_age_preference: 25, max_age_preference: 40,
      relationship_goals: "within-year", photos: [{ data: "aGVsbG8=", is_main: true }], interests: [1, 2],
      height: 170, marital_status: "single",
    };
    const input = await parse(mobile);
    const { password_confirmation: confirmation, ...expected } = mobile;
    void confirmation;
    expect(input).toEqual(expected);
  });

  it("accepts optional omissions without invented values", async () => {
    const input = await parse(minimal);
    expect(input.name).toBe("Alice Example");
    for (const key of ["photos", "location_display", "relationship_goals", "faith_level", "profession_id", "interests"]) {
      expect(input).not.toHaveProperty(key);
    }
  });

  it("preserves raw names, passwords and unstructured locations but trims email", async () => {
    const password = "  synthetic password  ";
    const input = await parse({ ...minimal, email: " alice@example.invalid ", first_name: " Alice ",
      password, password_confirmation: password, location_display: "  Somewhere / unknown  " });
    expect(input).toMatchObject({ email: minimal.email, first_name: " Alice ", password, location_display: "  Somewhere / unknown  " });
  });

  it("strips privileged and unrelated fields", async () => {
    expect(await parse({ ...minimal, is_verified: true, is_premium: true, roles: ["admin"],
      email_verified_at: "2020-01-01", phone_verified_at: "2020-01-01", latitude: 1, longitude: 2,
      marriage_intention: "immediately", favoriteBibleVerse: "not sent" })).toEqual(await parse(minimal));
  });

  it.each(["phone", "phone_verification_token", "verification_token"])("rejects unsupported nonempty %s", async (field) => {
    await expect(parse({ ...minimal, [field]: "untrusted" })).rejects.toMatchObject({ status: 422, body: { errors: { [field]: expect.any(Array) } } });
    for (const value of [null, ""]) expect(await parse({ ...minimal, [field]: value })).not.toHaveProperty(field);
  });

  it.each(["2001-02-29", "2000-02-30", "2000-13-01", "2000-2-01", "2000-01-01T00:00:00Z", "2000-01-01\n", "2020-01-01", "1925-12-28"])("rejects invalid or out-of-policy DOB %s", async (date_of_birth) => {
    await expect(parse({ ...minimal, date_of_birth })).rejects.toMatchObject({ status: 422 });
  });

  it.each(["2008-12-28", "1925-12-29", "1926-12-28"])("accepts inclusive age boundaries %s", async (date_of_birth) => {
    expect((await parse({ ...minimal, date_of_birth })).date_of_birth).toBe(date_of_birth);
  });

  it("rejects a birthday tomorrow for someone still 17", async () => {
    await expect(parse({ ...minimal, date_of_birth: "2008-12-29" })).rejects.toMatchObject({ status: 422 });
  });

  it.each(["1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null])("rejects unsafe/non-numeric reference syntax %s", async (value) => {
    for (const field of ["denomination_id", "profession_id"]) {
      await expect(parse({ ...minimal, [field]: value })).rejects.toMatchObject({ status: 422 });
    }
    await expect(parse({ ...minimal, interests: [value] })).rejects.toMatchObject({ status: 422 });
  });

  it("preserves string or array goals without inventing a marriage intention", async () => {
    for (const relationship_goals of ["within-year", "An unstructured goal", ["friendship", "marriage"], []]) {
      const input = await parse({ ...minimal, relationship_goals });
      expect(input.relationship_goals).toEqual(relationship_goals);
      expect(input).not.toHaveProperty("marriage_intention");
    }
  });

  it.each([
    {}, [], null, { ...minimal, email: "invalid" }, { ...minimal, first_name: " A " },
    { ...minimal, last_name: "x".repeat(256) }, { ...minimal, password_confirmation: "different" },
    { ...minimal, password: "short", password_confirmation: "short" },
    { ...minimal, min_age_preference: 40, max_age_preference: 25 }, { ...minimal, height: 89 },
    { ...minimal, interests: [1, 1] }, { ...minimal, interests: Array.from({ length: 11 }, (_, i) => i + 1) },
    { ...minimal, faith_level: "devout" }, { ...minimal, education_level: "college" },
    { ...minimal, marital_status: "married" }, { ...minimal, bio: "x".repeat(501) },
    { ...minimal, photos: [{ data: "not base64" }] },
    { ...minimal, photos: [{ data: "YQ==", is_main: true }, { data: "Yg==", is_main: true }] },
    { ...minimal, photos: Array.from({ length: 7 }, () => ({ data: "YQ==" })) },
  ])("rejects invalid input", async (body) => {
    await expect(parse(body)).rejects.toBeInstanceOf(RegistrationInputError);
    await expect(parse(body)).rejects.toMatchObject({ status: 422 });
  });

  it("counts password Unicode code points rather than UTF-16 units", async () => {
    for (const count of [7, 1025]) {
      const password = "\ud83d\ude00".repeat(count);
      await expect(parse({ ...minimal, password, password_confirmation: password })).rejects.toMatchObject({ status: 422 });
    }
    for (const count of [8, 1024]) {
      const password = "\ud83d\ude00".repeat(count);
      expect((await parse({ ...minimal, password, password_confirmation: password })).password).toBe(password);
    }
  });

  it("requires JSON and rejects malformed JSON, empty bodies and invalid UTF-8", async () => {
    await expect(parseRegistrationInput(new Request("http://localhost", { method: "POST", body: "{}" }), now)).rejects.toMatchObject({ status: 415 });
    for (const body of ["{", "", new Uint8Array([0xff])]) {
      await expect(parseRegistrationInput(new Request("http://localhost", {
        method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body,
      }), now)).rejects.toMatchObject({ status: 400 });
    }
  });

  it("rejects oversized declared bodies without reading them", async () => {
    const read = vi.fn();
    const incoming = { headers: new Headers({ "Content-Type": "application/json", "Content-Length": String(42 * 1024 * 1024 + 1) }), body: { getReader: read } } as unknown as Request;
    await expect(parseRegistrationInput(incoming, now)).rejects.toMatchObject({ status: 413 });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([undefined, "1"])("bounds streamed bytes even with Content-Length=%s", async (length) => {
    let reads = 0;
    const cancel = vi.fn(async () => {});
    const releaseLock = vi.fn();
    const chunk = new Uint8Array(1024 * 1024);
    const incoming = {
      headers: new Headers({ "Content-Type": "application/json", ...(length ? { "Content-Length": length } : {}) }),
      body: { getReader: () => ({ read: async () => { reads++; return { done: false, value: chunk }; }, cancel, releaseLock }) },
    } as unknown as Request;
    await expect(parseRegistrationInput(incoming, now)).rejects.toMatchObject({ status: 413 });
    expect(reads).toBe(43);
    expect(cancel).toHaveBeenCalledOnce();
    expect(releaseLock).toHaveBeenCalledOnce();
  });

  it("rejects photo strings above the encoded 5 MiB bound", async () => {
    await expect(parse({ ...minimal, photos: [{ data: "A".repeat(4 * Math.ceil(5 * 1024 * 1024 / 3) + 4) }] })).rejects.toMatchObject({ status: 422 });
  });
});
