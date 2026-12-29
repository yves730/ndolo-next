import { afterEach, describe, expect, it, vi } from "vitest";
import api from "../contracts/openapi.json";
import expected from "./fixtures/auth-me.expected.json";
import { apiValidator } from "./support/api-validator.mjs";

vi.mock("server-only", () => ({}));

import {
  parseSocialChallengeInput, parseSocialLinkInput, parseSocialLoginInput, SocialInputError,
} from "@/server/auth/social-input";

const proof = {
  provider: "google" as const,
  id_token: "synthetic-unverified-proof",
  challenge_id: "12345678-1234-4234-8234-123456789abc",
};
const maximumBytes = 16 * 1024;
const encoder = new TextEncoder();
const emoji = "\ud83d\ude00";
const parsers = [parseSocialChallengeInput, parseSocialLoginInput, parseSocialLinkInput];

function request(body: BodyInit | null, headers: HeadersInit = { "Content-Type": "application/json" }) {
  return new Request("http://localhost/api/v1/auth/social-login", {
    method: "POST", headers, body, duplex: "half",
  } as RequestInit);
}

function json(body: unknown) { return request(JSON.stringify(body)); }

async function invalid(outcome: Promise<unknown>, status: number, field?: string) {
  await expect(outcome).rejects.toBeInstanceOf(SocialInputError);
  await expect(outcome).rejects.toMatchObject({ status, body: field
    ? { errors: { [field]: expect.any(Array) } }
    : { message: expect.any(String) } });
}

function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel });
  return { body, controller, cancel };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("social input without service, database or provider calls", () => {
  it.each(["google", "apple"])("accepts a %s challenge and arbitrary nonempty proof", async (provider) => {
    await expect(parseSocialChallengeInput(json({ provider }))).resolves.toEqual({ provider });
    await expect(parseSocialLoginInput(json({ ...proof, provider }))).resolves.toEqual({ ...proof, provider });
  });

  it("rejects Facebook and other unsupported provider spellings", async () => {
    for (const provider of ["facebook", "Google", "APPLE", "", null, 1]) {
      await invalid(parseSocialChallengeInput(json({ provider })), 422, "provider");
      await invalid(parseSocialLoginInput(json({ ...proof, provider })), 422, "provider");
      await invalid(parseSocialLinkInput(json({ ...proof, provider, current_password: "x" })), 422, "provider");
    }
  });

  it("rejects non-object JSON rather than coercing it", async () => {
    for (const body of [null, [], "google", 1, true]) {
      for (const parse of parsers) await invalid(parse(json(body)), 422);
    }
  });

  it("returns 400 for bodyless requests even without a JSON media type", async () => {
    for (const parse of parsers) {
      await invalid(parse(request(null)), 400);
      await invalid(parse(request(null, { Authorization: "Bearer synthetic" })), 400);
    }
  });

  it("returns 422 for missing proof fields, never accepting a Bearer fallback", async () => {
    for (const field of ["provider", "id_token", "challenge_id"] as const) {
      const body: Record<string, unknown> = { ...proof };
      delete body[field];
      await invalid(parseSocialLoginInput(request(JSON.stringify(body), {
        "Content-Type": "application/json", Authorization: "Bearer synthetic",
      })), 422, field);
    }
    await invalid(parseSocialChallengeInput(json({})), 422, "provider");
    await invalid(parseSocialLinkInput(json(proof)), 422, "current_password");
  });

  it("rejects unknown and wrong-scope fields on every input", async () => {
    for (const key of ["email", "name", "nonce", "user_id", "access_token", "is_new_user", "admin"]) {
      await invalid(parseSocialChallengeInput(json({ provider: "google", [key]: "synthetic" })), 422, key);
      await invalid(parseSocialLoginInput(json({ ...proof, [key]: "synthetic" })), 422, key);
      await invalid(parseSocialLinkInput(json({ ...proof, current_password: "x", [key]: "synthetic" })), 422, key);
    }
    await invalid(parseSocialLoginInput(json({ ...proof, current_password: "x" })), 422, "current_password");
    await invalid(parseSocialChallengeInput(json(proof)), 422, "id_token");
  });

  it("rejects prototype-related own keys without polluting prototypes", async () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      for (const [parse, body] of [
        [parseSocialChallengeInput, { provider: "google" }],
        [parseSocialLoginInput, proof],
        [parseSocialLinkInput, { ...proof, current_password: "x" }],
      ] as const) {
        await invalid(parse(json({ ...body, [key]: { socialInputPolluted: true } })), 422, key);
      }
    }
    expect(Object.hasOwn(Object.prototype, "socialInputPolluted")).toBe(false);
  });

  it.each(["login", "link"])("normalizes identical and token-only aliases for %s", async (kind) => {
    const parse = kind === "login" ? parseSocialLoginInput : parseSocialLinkInput;
    const extra = kind === "link" ? { current_password: "x" } : {};
    const { id_token, ...rest } = proof;
    for (const body of [{ ...rest, token: id_token }, { ...proof, token: id_token }]) {
      await expect(parse(json({ ...body, ...extra }))).resolves.toEqual({ ...proof, ...extra });
    }
  });

  it("rejects conflicting aliases including invalid types instead of preferring one", async () => {
    for (const token of ["different", null, 1, {}, []]) {
      await invalid(parseSocialLoginInput(json({ ...proof, token })), 422, "token");
      await invalid(parseSocialLinkInput(json({ ...proof, token, current_password: "x" })), 422, "token");
    }
  });

  it.each(["google", "apple"] as const)("injects fixed %s provider and accepts a matching provider", async (provider) => {
    const { id_token, challenge_id } = proof;
    for (const body of [{ id_token, challenge_id }, { token: id_token, challenge_id }, { ...proof, provider }]) {
      await expect(parseSocialLoginInput(json(body), provider)).resolves.toEqual({ ...proof, provider });
    }
  });

  it.each(["google", "apple"] as const)("rejects contradictory or invalid provider on fixed %s route", async (provider) => {
    for (const supplied of [provider === "google" ? "apple" : "google", "facebook", null, 1]) {
      await invalid(parseSocialLoginInput(json({ ...proof, provider: supplied }), provider), 422, "provider");
    }
  });

  it("requires an actual UUID challenge, not a UUID-looking substring or coerced value", async () => {
    for (const challenge_id of ["not-a-uuid", "12345678123442348234123456789abc", ` ${proof.challenge_id}`, `${proof.challenge_id}x`, null, 1, {}]) {
      await invalid(parseSocialLoginInput(json({ ...proof, challenge_id })), 422, "challenge_id");
      await invalid(parseSocialLinkInput(json({ ...proof, challenge_id, current_password: "x" })), 422, "challenge_id");
    }
  });

  it("bounds canonical and alias token strings at 1..15000 without trimming", async () => {
    const { provider, challenge_id } = proof;
    for (const field of ["id_token", "token"]) {
      for (const value of ["x", " ", "  unverified  ", "x".repeat(15000)]) {
        await expect(parseSocialLoginInput(json({ provider, challenge_id, [field]: value }))).resolves.toEqual({ ...proof, id_token: value });
      }
      for (const value of ["", "x".repeat(15001), null, 1, true, {}, []]) {
        await invalid(parseSocialLoginInput(json({ provider, challenge_id, [field]: value })), 422, "id_token");
      }
    }
  });

  it("preserves current password whitespace and Unicode without normalization", async () => {
    for (const current_password of ["x", " ", "\t\n", "  e\u0301  ", "\u00e9", "a".repeat(1024), emoji.repeat(1024), "e\u0301".repeat(512)]) {
      await expect(parseSocialLinkInput(json({ ...proof, current_password }))).resolves.toEqual({ ...proof, current_password });
    }
  });

  it("rejects empty, over-1024-code-point and non-string current passwords", async () => {
    for (const current_password of ["", "a".repeat(1025), emoji.repeat(1025), "e\u0301".repeat(512) + "x", null, 1, true, {}, []]) {
      await invalid(parseSocialLinkInput(json({ ...proof, current_password })), 422, "current_password");
    }
  });

  it("rejects missing and unsupported MIME types when a body exists", async () => {
    for (const headers of [new Headers(), new Headers({ "Content-Type": "text/plain" }), new Headers({ "Content-Type": "application/problem+json" })]) {
      for (const parse of parsers) await invalid(parse(request("{}", headers)), 415);
    }
  });

  it("accepts case-insensitive JSON MIME with charset parameters", async () => {
    await expect(parseSocialLoginInput(request(JSON.stringify(proof), {
      "Content-Type": "Application/JSON; charset=utf-8",
    }))).resolves.toEqual(proof);
  });

  it("maps malformed JSON, empty bodies and invalid UTF-8 to social 400 errors", async () => {
    for (const body of ["", "{", "{}{}", new Uint8Array([0xff])]) {
      for (const parse of parsers) await invalid(parse(request(body)), 400);
    }
  });

  it("accepts exactly 16 KiB including trailing JSON whitespace", async () => {
    const body = JSON.stringify(proof);
    await expect(parseSocialLoginInput(request(body + " ".repeat(maximumBytes - encoder.encode(body).length))))
      .resolves.toEqual(proof);
  });

  it("rejects advertised oversize bodies before obtaining a stream reader", async () => {
    const incoming = json(proof);
    incoming.headers.set("Content-Length", String(maximumBytes + 1));
    const getReader = vi.spyOn(incoming.body!, "getReader");
    await invalid(parseSocialLoginInput(incoming), 413);
    expect(getReader).not.toHaveBeenCalled();
  });

  it.each([undefined, "1"])("caps actual streamed bytes with Content-Length=%s", async (length) => {
    const { body, controller, cancel } = stream();
    const headers = new Headers({ "Content-Type": "application/json" });
    if (length) headers.set("Content-Length", length);
    const outcome = parseSocialLoginInput(request(body, headers));
    controller.enqueue(encoder.encode(JSON.stringify(proof)));
    controller.enqueue(new Uint8Array(maximumBytes).fill(32));
    await invalid(outcome, 413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("counts UTF-8 bytes rather than JavaScript characters toward the cap", async () => {
    const body = JSON.stringify({ ...proof, id_token: emoji.repeat(4200) });
    expect(body.length).toBeLessThan(maximumBytes);
    expect(encoder.encode(body).length).toBeGreaterThan(maximumBytes);
    await invalid(parseSocialLoginInput(request(body)), 413);
  });

  it("maps stream failures to generic social 400 errors and releases the reader", async () => {
    const { body, controller } = stream();
    const outcome = parseSocialLoginInput(request(body));
    controller.error(new Error("synthetic private transport detail"));
    await invalid(outcome, 400);
    await expect(outcome).rejects.toMatchObject({ body: { message: "Malformed JSON" } });
    expect(body.locked).toBe(false);
  });
});

describe("social body absolute five-second deadline", () => {
  it.each([
    { name: "challenge", parse: parseSocialChallengeInput },
    { name: "login", parse: parseSocialLoginInput },
    { name: "link", parse: parseSocialLinkInput },
  ])("cancels a stalled $name stream at exactly five seconds", async ({ parse }) => {
    vi.useFakeTimers();
    const { body, cancel } = stream();
    const outcome = parse(request(body));
    const settled = vi.fn();
    const observed = outcome.then(settled, settled);
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await invalid(outcome, 400);
    await observed;
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not restart the deadline when chunks arrive or complete JSON lacks EOF", async () => {
    vi.useFakeTimers();
    const { body, controller, cancel } = stream();
    const outcome = parseSocialLoginInput(request(body));
    const settled = vi.fn();
    const observed = outcome.then(settled, settled);
    await vi.advanceTimersByTimeAsync(4000);
    controller.enqueue(encoder.encode(JSON.stringify(proof)));
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await invalid(outcome, 400);
    await observed;
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts EOF before the deadline and clears the timer", async () => {
    vi.useFakeTimers();
    const { body, controller, cancel } = stream();
    const outcome = parseSocialLoginInput(request(body));
    await vi.advanceTimersByTimeAsync(4999);
    controller.enqueue(encoder.encode(JSON.stringify(proof)));
    controller.close();
    await expect(outcome).resolves.toEqual(proof);
    expect(cancel).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears timers on validation, decoding, MIME and size failures", async () => {
    vi.useFakeTimers();
    for (const [incoming, status] of [
      [json({}), 422], [request("{"), 400], [request(new Uint8Array([0xff])), 400],
      [request("{}", { "Content-Type": "text/plain" }), 415],
      [request(" ".repeat(maximumBytes + 1)), 413],
    ] as const) {
      await invalid(parseSocialLoginInput(incoming), status);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

describe("social OpenAPI contracts using the shared strict Ajv validator", () => {
  it.each([
    ["/api/v1/auth/social-challenge", "SocialChallengeInput", { provider: "google" }],
    ["/api/v1/auth/social-login", "SocialLoginInput", proof],
    ["/api/v1/auth/google", "GoogleLoginInput", { id_token: proof.id_token, challenge_id: proof.challenge_id }],
    ["/api/v1/auth/apple", "AppleLoginInput", { token: proof.id_token, challenge_id: proof.challenge_id }],
    ["/api/v1/auth/social-link", "SocialLinkInput", { ...proof, current_password: emoji.repeat(1024) }],
  ] as const)("binds %s to its strict %s request schema", (path, name, body) => {
    const operation = api.paths[path].post;
    expect(operation.requestBody.required).toBe(true);
    expect(operation.requestBody.content["application/json"].schema).toEqual({ $ref: `#/components/schemas/${name}` });
    const validate = apiValidator(api.components.schemas[name]);
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    for (const value of [{}, null, [], { ...body, email: "synthetic@example.invalid" }, { ...body, provider: "facebook" }]) {
      expect(validate(value), JSON.stringify(value)).toBe(false);
    }
  });

  it("documents both token spellings and rejects missing or invalid proof fields", () => {
    const validate = apiValidator(api.components.schemas.SocialLoginInput);
    const { id_token, ...rest } = proof;
    for (const value of [proof, { ...rest, token: id_token }, { ...proof, token: id_token }]) {
      expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
    }
    for (const value of [rest, { ...proof, id_token: "" }, { ...proof, id_token: "x".repeat(15001) }, { ...proof, challenge_id: "not-a-uuid" }]) {
      expect(validate(value), JSON.stringify(value)).toBe(false);
    }
  });

  it("documents fixed providers and Unicode current-password limits", () => {
    for (const [name, provider] of [["GoogleLoginInput", "google"], ["AppleLoginInput", "apple"]] as const) {
      const validate = apiValidator(api.components.schemas[name]);
      expect(validate({ ...proof, provider })).toBe(true);
      expect(validate({ ...proof, provider: provider === "google" ? "apple" : "google" })).toBe(false);
    }
    const validate = apiValidator(api.components.schemas.SocialLinkInput);
    for (const current_password of [" ", "  e\u0301  ", emoji.repeat(1024)]) expect(validate({ ...proof, current_password })).toBe(true);
    for (const current_password of ["", emoji.repeat(1025), null, 1]) expect(validate({ ...proof, current_password })).toBe(false);
  });

  it("validates the strict nonce challenge response", () => {
    const schema = api.paths["/api/v1/auth/social-challenge"].post.responses["200"].content["application/json"].schema;
    const validate = apiValidator(schema);
    const data = { challenge_id: proof.challenge_id, nonce: "a".repeat(64), expires_in: 300 };
    expect(validate({ success: true, data }), JSON.stringify(validate.errors)).toBe(true);
    for (const changed of [{ nonce: "A".repeat(64) }, { nonce: "a".repeat(63) }, { challenge_id: "bad" }, { expires_in: 301 }, { token: "synthetic" }]) {
      expect(validate({ success: true, data: { ...data, ...changed } })).toBe(false);
    }
    expect(validate({ success: true, data, token: "synthetic" })).toBe(false);
  });

  const credentials = { ...expected, token: "1|synthetic-access", token_type: "Bearer", refreshToken: `r1.${proof.challenge_id}.${"a".repeat(64)}` };

  it("keeps is_new_user out of existing auth/me, login and registration DTOs", () => {
    const validateMe = apiValidator({ $ref: "auth-me-response.schema.json" });
    expect(validateMe({ success: true, data: expected }), JSON.stringify(validateMe.errors)).toBe(true);
    expect(validateMe({ success: true, data: { ...expected, is_new_user: true } })).toBe(false);
    expect(validateMe({ success: true, data: expected, is_new_user: true })).toBe(false);
    const validate = apiValidator(api.components.schemas.AccountCredentials);
    expect(validate(credentials), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...credentials, is_new_user: true })).toBe(false);
    for (const schema of [
      api.paths["/api/v1/auth/login"].post.responses["200"].content["application/json"].schema,
      api.paths["/api/v1/auth/register"].post.responses["201"].content["application/json"].schema,
    ]) {
      const validateResponse = apiValidator(schema);
      const response = { success: true, message: schema.properties.message.const, data: credentials };
      expect(validateResponse(response), JSON.stringify(validateResponse.errors)).toBe(true);
      expect(validateResponse({ ...response, data: { ...credentials, is_new_user: true } })).toBe(false);
    }
  });

  it("allows social-only is_new_user with nested generic versus root alias envelopes", () => {
    const nested = apiValidator(api.components.schemas.SocialLoginResponse);
    const root = apiValidator(api.components.schemas.SocialAliasResponse);
    for (const is_new_user of [true, false]) {
      const data = { ...credentials, profile: is_new_user ? null : expected.profile, is_new_user };
      const generic = { success: true, message: "Synthetic success", data };
      const alias = { success: true, message: "Synthetic success", ...data };
      expect(nested(generic), JSON.stringify(nested.errors)).toBe(true);
      expect(root(alias), JSON.stringify(root.errors)).toBe(true);
      expect(nested(alias)).toBe(false);
      expect(root(generic)).toBe(false);
      expect(nested({ ...generic, is_new_user })).toBe(false);
      expect(root({ ...alias, data })).toBe(false);
      expect(nested({ ...generic, data: { ...data, is_new_user: "true" } })).toBe(false);
      expect(nested({ ...generic, data: credentials })).toBe(false);
      expect(root({ ...alias, password: "synthetic" })).toBe(false);
    }
    for (const status of ["200", "201"] as const) {
      expect(api.paths["/api/v1/auth/social-login"].post.responses[status].$ref).toBe("#/components/responses/SocialLoginSuccess");
      for (const path of ["/api/v1/auth/google", "/api/v1/auth/apple"] as const) {
        expect(api.paths[path].post.responses[status].$ref).toBe("#/components/responses/SocialAliasSuccess");
      }
    }
    expect(api.components.responses.SocialLoginSuccess.content["application/json"].schema).toEqual({ $ref: "#/components/schemas/SocialLoginResponse" });
    expect(api.components.responses.SocialAliasSuccess.content["application/json"].schema).toEqual({ $ref: "#/components/schemas/SocialAliasResponse" });
  });

  it("documents link success as message-only with no replacement credentials", () => {
    const schema = api.paths["/api/v1/auth/social-link"].post.responses["200"].content["application/json"].schema;
    const validate = apiValidator(schema);
    const response = { success: true, message: "Synthetic link success" };
    expect(validate(response), JSON.stringify(validate.errors)).toBe(true);
    for (const key of ["data", "token", "refreshToken", "is_new_user"]) {
      expect(validate({ ...response, [key]: "synthetic" })).toBe(false);
    }
  });
});
