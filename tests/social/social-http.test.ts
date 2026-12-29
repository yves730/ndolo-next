import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHttpFixture } from "../../scripts/auth-http-fixture.mjs";
import { createSocialJwksFixture } from "../support/social-jwks-fixture.mjs";

type Provider = "google" | "apple";
type Fixture = Awaited<ReturnType<typeof createAuthHttpFixture>>;
type Jwks = Awaited<ReturnType<typeof createSocialJwksFixture>>;
type Auth = { user: { id: number; email: string }; profile: unknown; token: string; refreshToken: string; is_new_user: boolean };
const enabled = process.env.SOCIAL_HTTP_TEST === "1";
const providers = ["google", "apple"] as const;
const onboarding = { first_name: "Explicit", last_name: "Onboarding", gender: "female", date_of_birth: "1994-06-15" };
const execute = promisify(execFile);

describe.skipIf(!enabled)("social preload isolation", () => {
  it("maps only exact official JWKS URLs, strips credentials and declines external fetches", async () => {
    const jwks = await createSocialJwksFixture();
    try {
      await execute(process.execPath, ["--import", new URL("../support/social-fetch-preload.mjs", import.meta.url).href,
        "--input-type=module", "--eval", `
          import assert from 'node:assert/strict';
          for (const url of ['https://www.googleapis.com/oauth2/v3/certs', 'https://appleid.apple.com/auth/keys']) {
            const response = await fetch(new Request(url, { headers: { Authorization: 'Bearer synthetic-only', Cookie: 'synthetic=only' } }));
            assert.equal(response.status, 200);
            assert.equal((await response.json()).keys.length, 1);
          }
          for (const url of ['https://external.invalid/', 'https://www.googleapis.com/oauth2/v3/certs?extra=1',
            'https://appleid.apple.com/auth/keys/', 'https://www.googleapis.com/other']) {
            await assert.rejects(fetch(url), /External fetch refused/);
          }
          await assert.rejects(fetch('https://appleid.apple.com/auth/keys', { method: 'POST' }), /only accepts GET/);
        `], { env: { ...process.env, SOCIAL_JWKS_FIXTURE_ORIGIN: jwks.origin }, timeout: 15000 });
      expect(jwks.requests).toEqual([{ path: "/google/oauth2/v3/certs" }, { path: "/apple/auth/keys" }]);
    } finally { await jwks.close(); }
  });

  it.each(["https://127.0.0.1:1234", "http://external.invalid:1234", "http://127.0.0.1:1234/path",
    "http://user:password@localhost:1234", "http://localhost:1234?query=1", "http://localhost:1234#hash"])
    ("rejects unsafe origin %s before database access and in the preload", async (socialJwksOrigin) => {
      await expect(createAuthHttpFixture({ socialJwksOrigin })).rejects.toThrow("loopback HTTP origin");
      await expect(execute(process.execPath, ["--import", new URL("../support/social-fetch-preload.mjs", import.meta.url).href,
        "--eval", "process.exit(0)"], {
        env: { ...process.env, SOCIAL_JWKS_FIXTURE_ORIGIN: socialJwksOrigin }, timeout: 15000,
      })).rejects.toThrow();
    });
});

async function http(fixture: Fixture, path: string, body?: unknown, token?: string, method = "POST") {
  const response = await fetch(`${fixture.base}/api/v1${path}`, {
    method, signal: AbortSignal.timeout(15000), redirect: "error",
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return { status: response.status, body: await response.json() };
}

async function proof(fixture: Fixture, jwks: Jwks, provider: Provider, claims: Record<string, unknown> = {}) {
  const challenge = await http(fixture, "/auth/social-challenge", { provider });
  expect(challenge.status).toBe(200);
  expect(challenge.body.data).toMatchObject({ challenge_id: expect.any(String), nonce: expect.stringMatching(/^[a-f0-9]{64}$/), expires_in: 300 });
  return { provider, challenge_id: challenge.body.data.challenge_id as string,
    id_token: await jwks.sign(provider, { nonce: challenge.body.data.nonce, ...claims }) };
}

function auth(response: Awaited<ReturnType<typeof http>>, generic: boolean, isNew: boolean): Auth {
  expect(response.status).toBe(isNew ? 201 : 200);
  expect(response.body.success).toBe(true);
  const value = generic ? response.body.data : response.body;
  expect(value).toMatchObject({ user: { id: expect.any(Number) }, token: expect.stringMatching(/^\d+\|/),
    refreshToken: expect.stringMatching(/^r1\./), is_new_user: isNew });
  if (generic) expect(response.body).not.toHaveProperty("token");
  else expect(response.body).not.toHaveProperty("data");
  return value;
}

// The dedicated config opts in; discovery by the default config never starts MySQL/Next/Postman.
describe.skipIf(!enabled)("social auth over real HTTP with isolated MySQL and local JWKS", () => {
  let fixture: Fixture;
  let jwks: Jwks;
  beforeAll(async () => {
    vi.stubEnv("GOOGLE_CLIENT_IDS", "google-client.apps.googleusercontent.com");
    vi.stubEnv("APPLE_CLIENT_IDS", "com.ndolo.fixture");
    jwks = await createSocialJwksFixture();
    fixture = await createAuthHttpFixture({ socialJwksOrigin: jwks.origin });
  });
  beforeEach(async () => {
    // Separate scenarios must not exhaust each other's five-challenges/minute quota.
    await fixture.admin.execute("DELETE FROM auth_login_attempts");
  });
  afterAll(async () => {
    try { if (fixture) await fixture.close(); } finally {
      try { if (jwks) await jwks.close(); } finally { vi.unstubAllEnvs(); }
    }
  });

  for (const provider of providers) for (const generic of [true, false]) {
    it(`${provider} ${generic ? "generic" : "alias"}: new/returning identity, profile:null, refresh and explicit onboarding`, async () => {
      const sub = `${provider}-${generic ? "generic" : "alias"}-http`;
      const email = `${sub}@example.invalid`;
      const route = generic ? "/auth/social-login" : `/auth/${provider}`;
      const input = await proof(fixture, jwks, provider, { sub, email, picture: "https://external.invalid/avatar.jpg" });
      // Alias fixes the provider; no provider field is required.
      const { provider: ignored, ...aliasInput } = input;
      void ignored;
      const created = auth(await http(fixture, route, generic ? input : aliasInput), generic, true);
      expect(created.profile).toBeNull();
      expect((await http(fixture, "/auth/me", undefined, created.token, "GET")).body.data)
        .toMatchObject({ user: { id: created.user.id, email }, profile: null });
      expect((await http(fixture, "/profile", undefined, created.token, "GET")).status).toBe(404);
      expect((await http(fixture, "/profile", { bio: "No implicit profile" }, created.token, "PUT")).status).toBe(404);
      const [stored] = await fixture.admin.execute("SELECT password FROM users WHERE id=?", [created.user.id]);
      expect(stored).toEqual([{ password: "" }]);
      const [profiles] = await fixture.admin.execute("SELECT id FROM profiles WHERE user_id=?", [created.user.id]);
      expect(profiles).toEqual([]);
      const refreshed = await http(fixture, "/auth/refresh", { refreshToken: created.refreshToken });
      expect(refreshed.status).toBe(200);
      expect(refreshed.body).toMatchObject({ token: expect.stringMatching(/^\d+\|/), refreshToken: created.refreshToken });
      expect((await http(fixture, "/auth/me", undefined, refreshed.body.token, "GET")).body.data.profile).toBeNull();

      // A known subject needs no email/name on subsequent provider responses.
      const returning = auth(await http(fixture, route, await proof(fixture, jwks, provider,
        { sub, email: undefined, name: undefined, email_verified: undefined })), generic, false);
      expect(returning.user).toMatchObject({ id: created.user.id, email });
      expect(returning.profile).toBeNull();
      expect((await http(fixture, "/auth/refresh", { refreshToken: created.refreshToken })).status).toBe(401);
      for (const field of Object.keys(onboarding)) {
        const incomplete: Record<string, unknown> = { ...onboarding };
        delete incomplete[field];
        expect((await http(fixture, "/profile", incomplete, returning.token)).status).toBe(422);
      }
      expect((await http(fixture, "/auth/me", undefined, returning.token, "GET")).body.data.profile).toBeNull();
      const completed = await http(fixture, "/profile", onboarding, returning.token);
      expect(completed.status).toBe(201);
      expect(completed.body.data).toMatchObject({ firstName: "Explicit", lastName: "Onboarding", gender: "female",
        dateOfBirth: "1994-06-15T00:00:00.000000Z", isVerified: false, photos: [], profileImage: null, location: null });
      expect((await http(fixture, "/profile", undefined, returning.token, "GET")).body.data).toEqual(completed.body.data);
      expect((await http(fixture, "/profile", onboarding, returning.token)).status).toBe(409);
      const loginAgain = auth(await http(fixture, route, await proof(fixture, jwks, provider,
        { sub, email: `changed-${email}` })), generic, false);
      expect(loginAgain.user.email).toBe(email);
      expect(loginAgain.profile).toMatchObject({ id: completed.body.data.id, isVerified: false });
    });
  }

  it.each(providers)("%s email collision requires real-password explicit linking, never public Bearer auto-link", async (provider) => {
    const local = await http(fixture, "/auth/login", { email: fixture.email, password: fixture.password });
    expect(local.status).toBe(200);
    const token = local.body.data.token as string;
    const sub = `${provider}-local-link`;
    const input = await proof(fixture, jwks, provider, { sub, email: fixture.email });
    const collision = await http(fixture, "/auth/social-login", input, token);
    expect(collision.status).toBe(409);
    expect(collision.body.code).toBe("ACCOUNT_LINK_REQUIRED");
    const [before] = await fixture.admin.execute("SELECT id FROM auth_social_identities WHERE provider=? AND subject=?", [provider, sub]);
    expect(before).toEqual([]);
    expect((await http(fixture, "/auth/social-link", { ...input, current_password: fixture.password })).status).toBe(401);
    expect((await http(fixture, "/auth/social-link", { ...input, current_password: "Wrong-fixture-password!" }, token)).status).toBe(401);
    const linked = await http(fixture, "/auth/social-link", { ...input, current_password: fixture.password }, token);
    expect(linked.status).toBe(200);
    expect(linked.body).toEqual({ success: true, message: expect.any(String) });
    expect((await http(fixture, "/auth/me", undefined, token, "GET")).body.data.user.id).toBe(501);
    const [identities] = await fixture.admin.execute("SELECT CAST(user_id AS CHAR) AS user_id FROM auth_social_identities WHERE provider=? AND subject=?", [provider, sub]);
    expect(identities).toEqual([{ user_id: "501" }]);
    const returning = auth(await http(fixture, `/auth/${provider}`, await proof(fixture, jwks, provider,
      { sub, email: undefined, name: undefined })), false, false);
    expect(returning.user.id).toBe(501);
    expect(returning.user.email).toBe(fixture.email);
  });

  it.each(providers)("%s rejects nonce mismatch, replay and signed bad proof without account writes", async (provider) => {
    const sub = `${provider}-negative`;
    for (const claims of [{ nonce: "0".repeat(64) }, { aud: "untrusted-client" }, { exp: Math.floor(Date.now() / 1000) - 1 }]) {
      const result = await http(fixture, "/auth/social-login", await proof(fixture, jwks, provider,
        { sub, email: `${sub}@example.invalid`, ...claims }));
      expect(result.status).toBe(401);
      expect(result.body).toEqual({ success: false, message: "Preuve sociale invalide." });
    }
    const [absent] = await fixture.admin.execute("SELECT id FROM users WHERE email=?", [`${sub}@example.invalid`]);
    expect(absent).toEqual([]);
    const valid = await proof(fixture, jwks, provider, { sub, email: `${sub}@example.invalid` });
    const parts = valid.id_token.split(".");
    parts[2] = `${parts[2][0] === "A" ? "B" : "A"}${parts[2].slice(1)}`;
    expect((await http(fixture, "/auth/social-login", { ...valid, id_token: parts.join(".") })).status).toBe(401);
    auth(await http(fixture, "/auth/social-login", valid), true, true);
    expect((await http(fixture, "/auth/social-login", valid)).status).toBe(401);
    const [identities] = await fixture.admin.execute("SELECT id FROM auth_social_identities WHERE provider=? AND subject=?", [provider, sub]);
    expect(identities).toHaveLength(1);
  });

  it("refuses bodyless alias HTTP requests (actual mobile helper regression is owned by the mobile contract suite)", async () => {
    for (const provider of providers) {
      expect((await http(fixture, `/auth/${provider}`)).status).toBe(415);
      const response = await fetch(`${fixture.base}/api/v1/auth/${provider}`, { method: "POST", headers: { "Content-Type": "application/json" } });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Malformed JSON" });
    }
  });

  it.each(providers)("%s cold-cache provider outage is 503, then recovers without consuming the challenge", async (provider) => {
    const input = await proof(fixture, jwks, provider,
      { sub: `${provider}-outage`, email: `${provider}-outage@example.invalid` });
    jwks.setMode("failure");
    try {
      await fixture.restart(); // Drop jose's successful key cache, not just the mock response.
      const before = jwks.requests.length;
      const unavailable = await http(fixture, "/auth/social-login", input);
      expect(unavailable.status).toBe(503);
      expect(unavailable.body).toEqual({ success: false, message: "Service temporarily unavailable" });
      expect(jwks.requests.length).toBeGreaterThan(before);
      const [rows] = await fixture.admin.execute("SELECT consumed_at FROM auth_social_challenges WHERE id=?", [input.challenge_id]);
      expect(rows).toEqual([{ consumed_at: null }]);
    } finally { jwks.setMode("ok"); }
    await fixture.restart();
    auth(await http(fixture, "/auth/social-login", input), true, true);
  });

  it("fetched both exact public key paths without forwarding Authorization", () => {
    for (const path of ["/google/oauth2/v3/certs", "/apple/auth/keys"]) {
      expect(jwks.requests.some((request) => request.path === path)).toBe(true);
    }
    expect(jwks.requests.every((request) => request.authorization === undefined)).toBe(true);
    expect(jwks.requests.every((request) => ["/google/oauth2/v3/certs", "/apple/auth/keys"].includes(request.path))).toBe(true);
  });
});

async function createPostmanFixture(jwks: Jwks) {
  const directory = await mkdtemp(join(tmpdir(), "ndolo-social-postman-"));
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  const events: Record<string, unknown>[] = [];
  async function close() {
    if (child && child.exitCode === null && child.pid) {
      child.kill();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 5000); })]);
      } finally { clearTimeout(timer); }
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    }
    await rm(directory, { recursive: true, force: true });
  }
  try {
    const values = [];
    for (const provider of providers) {
      const path = provider === "google" ? "/google/oauth2/v3/certs" : "/apple/auth/keys";
      const keys = await (await fetch(`${jwks.origin}${path}`)).json();
      values.push({ key: `social_${provider}_jwks`, value: JSON.stringify(keys), enabled: true });
    }
    const globals = join(directory, "globals.json");
    await writeFile(globals, JSON.stringify({ name: "Ephemeral public JWKS only", values }));
    child = spawn("postman", ["simulation", "run", "postman/simulations/social-jwks.sim.yaml", "--no-history",
      "--port", "auto", "--output", "ndjson", "--globals", globals], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)), stdio: ["ignore", "pipe", "pipe"],
    });
    exited = new Promise((resolve) => child!.once("exit", resolve));
    const origin = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      let diagnostics = "";
      const timer = setTimeout(() => reject(new Error(`Postman simulation did not report a loopback listening URL: ${JSON.stringify(events)} ${diagnostics}`)), 20000);
      child!.once("error", () => { clearTimeout(timer); reject(new Error("Postman CLI is required for this optional test")); });
      child!.once("exit", () => { clearTimeout(timer); reject(new Error(`Postman simulation exited before readiness: ${diagnostics}`)); });
      child!.stderr!.on("data", (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-4000); });
      child!.stdout!.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          try {
            const event = JSON.parse(line) as Record<string, unknown>;
            events.push(event);
            if (event.type === "listening" || event.event === "listening") {
              if (typeof event.url === "string") {
                const url = new URL(event.url);
                if (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname) && url.port) {
                  // CLI advertises localhost but documents an IPv4-only bind.
                  clearTimeout(timer); resolve(`http://127.0.0.1:${url.port}`);
                }
              }
            }
          } catch { /* Ignore non-JSON CLI notices. */ }
        }
      });
    });
    return { origin, events, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// Separate opt-in command: SOCIAL_POSTMAN_TEST=1 vitest run --config vitest.social.config.ts -t "Postman JWKS".
describe.skipIf(!enabled || process.env.SOCIAL_POSTMAN_TEST !== "1")("Postman JWKS standalone simulation", () => {
  it("standalone public JWKS surface uses ephemeral globals, rejects credentials and unmodeled paths", async () => {
    const jwks = await createSocialJwksFixture();
    let simulation: Awaited<ReturnType<typeof createPostmanFixture>> | undefined;
    try {
      simulation = await createPostmanFixture(jwks);
      for (const provider of providers) {
        const path = provider === "google" ? "/google/oauth2/v3/certs" : "/apple/auth/keys";
        const response = await fetch(`${simulation.origin}${path}`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(await (await fetch(`${jwks.origin}${path}`)).json());
        expect((await fetch(`${simulation.origin}${path}`, { headers: { Authorization: "Bearer synthetic-test-only" } })).status).toBe(400);
        expect((await fetch(`${simulation.origin}/${provider}/unmodeled`)).status).toBe(501);
      }
      await vi.waitFor(() => {
        const requests = simulation!.events.filter((event) => event.type === "request" || event.event === "request");
        for (const provider of providers) expect(requests.some((event) => JSON.stringify(event).includes(provider))).toBe(true);
      });
    } finally {
      try { if (simulation) await simulation.close(); } finally { await jwks.close(); }
    }
  });

  it("serves ephemeral public keys to the real verifier for both providers", async () => {
    const jwks = await createSocialJwksFixture();
    let fixture: Fixture | undefined;
    let simulation: Awaited<ReturnType<typeof createPostmanFixture>> | undefined;
    try {
      simulation = await createPostmanFixture(jwks);
      vi.stubEnv("GOOGLE_CLIENT_IDS", "google-client.apps.googleusercontent.com");
      vi.stubEnv("APPLE_CLIENT_IDS", "com.ndolo.fixture");
      fixture = await createAuthHttpFixture({ socialJwksOrigin: simulation.origin });
      for (const provider of providers) {
        auth(await http(fixture, "/auth/social-login", await proof(fixture, jwks, provider,
          { sub: `${provider}-postman`, email: `${provider}-postman@example.invalid` })), true, true);
      }
      // CLI request events, rather than startup alone, establish that both stand-ins were used.
      await vi.waitFor(() => {
        const requests = simulation!.events.filter((event) => event.type === "request" || event.event === "request");
        for (const provider of providers) expect(requests.some((event) => JSON.stringify(event).includes(provider))).toBe(true);
      });
    } finally {
      try { if (fixture) await fixture.close(); } finally {
        try { if (simulation) await simulation.close(); } finally {
          await jwks.close();
          vi.unstubAllEnvs();
        }
      }
    }
  });
});
