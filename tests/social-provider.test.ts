import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSocialJwksFixture, type SocialJwksMode } from "./support/social-jwks-fixture.mjs";

vi.mock("server-only", () => ({}));

const realFetch = globalThis.fetch;
const nonce = "challenge-nonce-".repeat(4);
const now = new Date("2026-12-29T12:00:00Z");
const seconds = now.getTime() / 1000;
const claims = { nonce, iat: seconds, exp: seconds + 300 };
const urls: Record<string, string> = {
  "https://www.googleapis.com/oauth2/v3/certs": "/google/oauth2/v3/certs",
  "https://appleid.apple.com/auth/keys": "/apple/auth/keys",
};
let fixture: Awaited<ReturnType<typeof createSocialJwksFixture>>;
let api: typeof import("@/server/auth/social-provider");
let fetchStub: ReturnType<typeof vi.fn<typeof fetch>>;

beforeAll(async () => { fixture = await createSocialJwksFixture(); });
afterAll(async () => { await fixture.close(); });
beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("GOOGLE_CLIENT_IDS", "google-client.apps.googleusercontent.com");
  vi.stubEnv("APPLE_CLIENT_IDS", "com.ndolo.fixture");
  fixture.setMode("ok");
  fixture.requests.length = 0;
  fetchStub = vi.fn<typeof fetch>(async (input, init) => {
    const path = urls[String(input)];
    if (!path) throw new Error("External request forbidden");
    return realFetch(`${fixture.origin}${path}`, init);
  });
  vi.stubGlobal("fetch", fetchStub);
  api = await import("@/server/auth/social-provider");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

async function invalid(token: string, provider: "google" | "apple" = "google") {
  const error = await api.verifySocialIdToken(provider, token, now).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(api.SocialProofError);
  expect(error).toMatchObject({ status: 401, message: "Invalid social proof" });
}

describe("social provider verification", () => {
  it.each(["google", "apple"] as const)("verifies real %s signatures with seconds and no credential transport", async (provider) => {
    const token = await fixture.sign(provider, claims);
    await expect(api.verifySocialIdToken(provider, token, now)).resolves.toEqual({
      provider, subject: `${provider}-fixture-subject`, email: `${provider}@example.invalid`,
      emailVerified: true, displayName: "Fixture User", nonce, issuedAt: seconds, expiresAt: seconds + 300,
    });
    expect(fixture.requests).toEqual([{ path: provider === "google" ? urls["https://www.googleapis.com/oauth2/v3/certs"] : urls["https://appleid.apple.com/auth/keys"] }]);
    expect(fetchStub.mock.calls[0][1]).toMatchObject({ method: "GET", redirect: "manual", credentials: "omit" });
    expect(new Headers(fetchStub.mock.calls[0][1]?.headers).has("authorization")).toBe(false);
  });

  it("accepts Google's alternate issuer and configured multi-audience azp", async () => {
    vi.stubEnv("GOOGLE_CLIENT_IDS", "google-client.apps.googleusercontent.com, second-client");
    const token = await fixture.sign("google", { ...claims, iss: "accounts.google.com", aud: ["unrelated", "google-client.apps.googleusercontent.com"], azp: "second-client" });
    await expect(api.verifySocialIdToken("google", token, now)).resolves.toMatchObject({ provider: "google" });
  });

  it("accepts omitted email/name without inventing data or fetching an avatar", async () => {
    const token = await fixture.sign("apple", { ...claims, email: undefined, email_verified: undefined, name: undefined, picture: "https://untrusted.invalid/avatar" });
    await expect(api.verifySocialIdToken("apple", token, now)).resolves.toEqual({ provider: "apple", subject: "apple-fixture-subject", nonce, issuedAt: seconds, expiresAt: seconds + 300, emailVerified: false });
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it.each([true, "true", false, "false", 1, "TRUE", undefined, null])("strictly interprets email_verified=%j", async (value) => {
    const token = await fixture.sign("google", { ...claims, email_verified: value });
    await expect(api.verifySocialIdToken("google", token, now)).resolves.toMatchObject({ emailVerified: value === true || value === "true" });
  });

  it.each([
    { iss: "https://attacker.invalid" }, { iss: undefined }, { aud: "another-client" }, { aud: undefined },
    { aud: ["google-client.apps.googleusercontent.com", "other"] }, { azp: "other" }, { azp: 1 },
    { aud: ["google-client.apps.googleusercontent.com", 1], azp: "google-client.apps.googleusercontent.com" },
    { exp: undefined }, { exp: seconds }, { exp: seconds - 1 }, { exp: "9999999999" }, { exp: seconds + 0.5 },
    { iat: undefined }, { iat: seconds + 1 }, { iat: seconds - 601 }, { iat: "0" }, { iat: seconds - 0.5 },
    { nbf: seconds + 1 }, { sub: undefined }, { sub: "" }, { sub: " " }, { sub: "x".repeat(256) }, { sub: "bad\nsubject" }, { sub: "\u00e9" }, { sub: 1 },
    { nonce: undefined }, { nonce: "x".repeat(31) }, { nonce: "x".repeat(257) }, { nonce: " ".repeat(32) }, { nonce: "x".repeat(32) + "\n" }, { nonce: 1 },
    { email: null }, { email: "invalid" }, { email: "a@@example.invalid" }, { email: "x".repeat(256) + "@example.invalid" },
    { name: null }, { name: " " }, { name: "x".repeat(256) }, { name: "bad\nname" },
  ])("rejects invalid claims %j", async (overrides) => {
    await invalid(await fixture.sign("google", { ...claims, ...overrides }));
  });

  it("accepts exact age and opaque printable bounds without normalization", async () => {
    const token = await fixture.sign("google", { ...claims, iat: seconds - 600, sub: "opaque !".padEnd(255, " "), nonce: "!".repeat(256), name: "\u00c9lodie" });
    await expect(api.verifySocialIdToken("google", token, now)).resolves.toMatchObject({ subject: "opaque !".padEnd(255, " "), nonce: "!".repeat(256), displayName: "\u00c9lodie" });
  });

  it("rejects wrong provider, modified signature/payload and malformed tokens", async () => {
    const token = await fixture.sign("google", claims);
    await invalid(token, "apple");
    const [header, payload, signature] = token.split(".");
    await invalid(`${header}.${payload}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`);
    await invalid(`${header}.${Buffer.from(JSON.stringify({ ...claims, sub: "forged" })).toString("base64url")}.${signature}`);
    for (const malformed of ["", "opaque-access-token", "a.b.c", "x".repeat(16385)]) await invalid(malformed);
  });

  it.each([{ alg: "HS256" }, { alg: "none" }, { kid: undefined }, { kid: "x".repeat(256) }, { kid: "\n" },
    { jku: "https://attacker.invalid/keys" }, { x5u: "https://attacker.invalid/cert" }, { crit: [] }, { b64: true }])(
    "rejects unsupported headers before any network %j", async (overrides) => {
      const token = await fixture.sign("google", claims);
      const [header, payload, signature] = token.split(".");
      const changed = { ...JSON.parse(Buffer.from(header, "base64url").toString()), ...overrides };
      await invalid(`${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${payload}.${signature}`);
      expect(fetchStub).not.toHaveBeenCalled();
    },
  );

  it("caches keys, enforces unknown-kid cooldown and refreshes rotated keys", async () => {
    const first = await fixture.sign("google", claims);
    await api.verifySocialIdToken("google", first, now);
    await api.verifySocialIdToken("google", first, now);
    expect(fetchStub).toHaveBeenCalledOnce();
    await fixture.rotate("google");
    const rotated = await fixture.sign("google", claims);
    await invalid(rotated);
    expect(fetchStub).toHaveBeenCalledOnce();
    const actualNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(actualNow + 31000);
    await expect(api.verifySocialIdToken("google", rotated, now)).resolves.toMatchObject({ provider: "google" });
    expect(fetchStub).toHaveBeenCalledTimes(2);
    await invalid(first);
  });
});

describe("configuration and provider availability", () => {
  it.each([undefined, "", " ", ",", "one,", "one,,two", Array(11).fill("id").join(","), "x".repeat(256), "bad\nid", "bad id"])("synchronously rejects invalid client lists %j", (value) => {
    vi.stubEnv("GOOGLE_CLIENT_IDS", value);
    expect(() => api.getSocialProviderConfig("google")).toThrow(api.SocialProviderUnavailableError);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("trims 1..10 bounded IDs, uses only fixed URLs and detects removed configuration", async () => {
    vi.stubEnv("GOOGLE_CLIENT_IDS", Array.from({ length: 10 }, (_, i) => `${i}${"x".repeat(254)}`).join(","));
    expect(api.getSocialProviderConfig("google").clientIds).toHaveLength(10);
    expect(api.getSocialProviderConfig("google").clientIds.every((id) => id.length === 255)).toBe(true);
    vi.stubEnv("GOOGLE_CLIENT_IDS", " first , second ");
    expect(api.getSocialProviderConfig("google")).toEqual({ clientIds: ["first", "second"], issuer: ["https://accounts.google.com", "accounts.google.com"], jwksUrl: "https://www.googleapis.com/oauth2/v3/certs" });
    vi.stubEnv("APPLE_CLIENT_IDS", undefined);
    await expect(api.verifySocialIdToken("apple", await fixture.sign("apple", claims), now)).rejects.toMatchObject({ status: 503 });
  });

  it.each(["failure", "redirect", "oversize", "oversize-stream", "malformed", "too-many-keys", "private-key", "non-rsa"] as SocialJwksMode[])("maps JWKS %s to generic 503 without following redirects", async (mode) => {
    fixture.setMode(mode);
    const token = await fixture.sign("google", claims);
    await expect(api.verifySocialIdToken("google", token, now)).rejects.toMatchObject({ status: 503, message: "Social provider unavailable" });
    expect(fixture.requests).toEqual([{ path: "/google/oauth2/v3/certs" }]);
  });

  it("maps a network failure to 503 without exposing details", async () => {
    fetchStub.mockRejectedValueOnce(new Error("private network details"));
    await expect(api.verifySocialIdToken("google", await fixture.sign("google", claims), now)).rejects.toMatchObject({ status: 503, message: "Social provider unavailable" });
  });

  it.each(["hang", "slow-body"] as const)("bounds total transport time including %s at five seconds", async (mode) => {
    fixture.setMode(mode);
    const start = performance.now();
    await expect(api.verifySocialIdToken("google", await fixture.sign("google", claims), now)).rejects.toMatchObject({ status: 503 });
    expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
    expect(performance.now() - start).toBeLessThan(6500);
  });
});
