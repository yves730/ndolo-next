import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import api from "../contracts/openapi.json";

vi.mock("server-only", () => ({}));

import { PasswordInputError, parseChangePasswordInput, parseForgotPasswordInput, parseResetPasswordInput } from "@/server/auth/password-input";

const password = "synthetic-new-password";
const email = "alice@example.invalid";
const change = { current_password: "synthetic-current-password", password, password_confirmation: password };
const reset = { token: "synthetic-proof", password };
const maximumBytes = 16 * 1024;
const emoji = "\ud83d\ude00";
const encoder = new TextEncoder();
const parsers = [
  { name: "change", parse: parseChangePasswordInput, valid: change },
  { name: "forgot", parse: parseForgotPasswordInput, valid: { email } },
  { name: "reset", parse: parseResetPasswordInput, valid: reset },
];
const request = (body: BodyInit | null, headers: HeadersInit = { "Content-Type": "application/json" }) =>
  new Request("http://localhost/api/v1/auth/password-test", { method: "POST", headers, body });
const json = (body: unknown) => request(JSON.stringify(body));

async function invalid(promise: Promise<unknown>, status: number, field?: string) {
  const error: unknown = await promise.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(PasswordInputError);
  const failure = error as PasswordInputError;
  expect(failure.status).toBe(status);
  expect(failure.body).toEqual(status === 422
    ? { message: expect.any(String), errors: expect.any(Object) }
    : { message: expect.any(String) });
  if (status === 422) {
    const errors = failure.body.errors as Record<string, unknown>;
    expect(Object.keys(errors).length).toBeGreaterThan(0);
    for (const messages of Object.values(errors)) {
      expect(messages).toEqual(expect.arrayContaining([expect.any(String)]));
    }
    if (field !== undefined) expect(Object.hasOwn(errors, field)).toBe(true);
  }
  for (const secret of [password, change.current_password, reset.token, email, "synthetic private stream failure"]) {
    expect(JSON.stringify(failure.body)).not.toContain(secret);
  }
  return failure;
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

describe.each(parsers)("$name password input transport and strict objects", ({ parse, valid }) => {
  it.each([undefined, "text/plain", "application/jsonp", "application/problem+json", "application/x-www-form-urlencoded"])(
    "rejects MIME %s before acquiring a reader", async (mime) => {
      const stream = streamed([]);
      stream.incoming.headers.delete("Content-Type");
      if (mime !== undefined) stream.incoming.headers.set("Content-Type", mime);
      await invalid(parse(stream.incoming), 415);
      expect(stream.getReader).not.toHaveBeenCalled();
    },
  );

  it.each(["application/json", "application/json; charset=utf-8", "Application/JSON; Charset=UTF-8"])(
    "accepts JSON MIME %s", async (mime) => {
      await expect(parse(request(JSON.stringify(valid), { "Content-Type": mime }))).resolves.toEqual(valid);
    },
  );

  it.each(["", "{", "{} trailing", '{"email":}', '{"email":"x",}'])("rejects malformed JSON %j", async (raw) => {
    await invalid(parse(request(raw)), 400);
  });

  it("rejects missing bodies and invalid UTF-8 even inside a JSON string", async () => {
    await invalid(parse(request(null)), 400);
    const prefix = encoder.encode('{"email":"');
    const suffix = encoder.encode('"}');
    const stream = streamed([prefix, new Uint8Array([0xc3, 0x28]), suffix]);
    await invalid(parse(stream.incoming), 400);
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it.each([null, [], [1], true, false, 0, "text"].map((body) => ({ body })))("rejects non-object root $body with a validation envelope", async ({ body }) => {
    // Forgot intentionally uses an email error rather than a root-specific field.
    await invalid(parse(json(body)), 422);
  });

  it.each(["unexpected", "user_id", "access_token", "refreshToken"])("rejects unknown own key %s", async (key) => {
    await invalid(parse(json({ ...valid, [key]: "synthetic-unaccepted-value" })), 422);
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects JSON-owned %s without prototype pollution", async (key) => {
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    const raw = JSON.stringify(valid).slice(0, -1) + `,"${key}":{"passwordInputPolluted":true}}`;
    expect(Object.hasOwn(JSON.parse(raw), key)).toBe(true);
    try {
      await invalid(parse(request(raw)), 422);
    } finally {
      expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(before);
      expect(({} as Record<string, unknown>).passwordInputPolluted).toBeUndefined();
    }
  });

  it("rejects oversized Content-Length before acquiring a reader", async () => {
    const stream = streamed([], String(maximumBytes + 1));
    await invalid(parse(stream.incoming), 413);
    expect(stream.getReader).not.toHaveBeenCalled();
  });

  it.each([undefined, "1", String(maximumBytes)])("accepts exactly 16 KiB, declared length %s", async (length) => {
    const raw = JSON.stringify(valid);
    const bytes = encoder.encode(raw + " ".repeat(maximumBytes - encoder.encode(raw).byteLength));
    expect(bytes.byteLength).toBe(maximumBytes);
    const stream = streamed([bytes.slice(0, 3), bytes.slice(3, 8192), bytes.slice(8192)], length);
    await expect(parse(stream.incoming)).resolves.toEqual(valid);
    expect(stream.cancel).not.toHaveBeenCalled();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it.each([undefined, "1", String(maximumBytes)])("stops at the first overflowing chunk, declared length %s", async (length) => {
    const stream = streamed([new Uint8Array(maximumBytes), new Uint8Array(1), encoder.encode(JSON.stringify(valid))], length);
    await invalid(parse(stream.incoming), 413);
    expect(stream.read).toHaveBeenCalledTimes(2);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("counts UTF-8 bytes rather than JavaScript string length", async () => {
    const raw = JSON.stringify({ ...valid, padding: emoji.repeat(4100) });
    expect(raw.length).toBeLessThan(maximumBytes);
    expect(encoder.encode(raw).byteLength).toBeGreaterThan(maximumBytes);
    const stream = streamed([encoder.encode(raw)]);
    await invalid(parse(stream.incoming), 413);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("preserves 413 when cancellation rejects", async () => {
    const stream = streamed([new Uint8Array(maximumBytes + 1)]);
    stream.cancel.mockRejectedValueOnce(new Error("synthetic private stream failure"));
    await invalid(parse(stream.incoming), 413);
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("maps a read rejection after partial data to generic 400 and releases the reader", async () => {
    const stream = streamed([]);
    stream.read.mockResolvedValueOnce({ done: false, value: encoder.encode("{") });
    stream.read.mockRejectedValueOnce(new Error("synthetic private stream failure"));
    await invalid(parse(stream.incoming), 400);
    expect(stream.read).toHaveBeenCalledTimes(2);
    expect(stream.cancel).not.toHaveBeenCalled();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("releases a real errored stream lock", async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("synthetic private stream failure")); } });
    await invalid(parse({ headers: new Headers({ "Content-Type": "application/json" }), body } as Request), 400);
    expect(body.locked).toBe(false);
  });

  describe("absolute body deadline", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

    it.each([false, true])("cancels a stalled body at 5000 ms, cancellation rejection=%s", async (rejectCancel) => {
      const stream = streamed([]);
      stream.read.mockImplementation(() => new Promise(() => {}));
      if (rejectCancel) stream.cancel.mockRejectedValueOnce(new Error("synthetic private stream failure"));
      const settled = vi.fn();
      const outcome = parse(stream.incoming).then(settled, settled);
      try {
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(4999);
        expect(settled).not.toHaveBeenCalled();
        expect(stream.cancel).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledOnce();
        const error = await invalid(Promise.reject(settled.mock.calls[0][0]), 400);
        expect(error.body).toEqual({ message: "Malformed JSON" });
        expect(stream.cancel).toHaveBeenCalledOnce();
        expect(stream.releaseLock).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        await outcome;
      } finally {
        vi.clearAllTimers();
      }
    });

    it("does not extend the original total deadline when chunks keep arriving", async () => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel });
      const settled = vi.fn();
      const outcome = parse({ headers: new Headers({ "Content-Type": "application/json" }), body } as Request).then(settled, settled);
      try {
        for (let elapsed = 1000; elapsed <= 4000; elapsed += 1000) {
          await vi.advanceTimersByTimeAsync(1000);
          controller.enqueue(encoder.encode(" "));
          await vi.advanceTimersByTimeAsync(0);
          expect(settled).not.toHaveBeenCalled();
          expect(vi.getTimerCount()).toBe(1);
        }
        await vi.advanceTimersByTimeAsync(999);
        controller.enqueue(encoder.encode(JSON.stringify(valid)));
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledOnce();
        const error = await invalid(Promise.reject(settled.mock.calls[0][0]), 400);
        expect(error.body).toEqual({ message: "Malformed JSON" });
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        try { controller.close(); } catch { /* Timeout cancellation already closed the stream. */ }
        await outcome;
      }
    });

    it("clears its deadline on success, validation, transport and decoding failures", async () => {
      await expect(parse(json(valid))).resolves.toEqual(valid);
      expect(vi.getTimerCount()).toBe(0);
      await invalid(parse(json({ ...valid, unknown: true })), 422);
      expect(vi.getTimerCount()).toBe(0);
      await invalid(parse(request("{")), 400);
      expect(vi.getTimerCount()).toBe(0);
      await invalid(parse(request(new Uint8Array([0xff]))), 400);
      expect(vi.getTimerCount()).toBe(0);
      const overflow = streamed([new Uint8Array(maximumBytes + 1)]);
      await invalid(parse(overflow.incoming), 413);
      expect(vi.getTimerCount()).toBe(0);
      const broken = streamed([]);
      broken.read.mockRejectedValueOnce(new Error("synthetic private stream failure"));
      await invalid(parse(broken.incoming), 400);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("password fields and mobile aliases", () => {
  it.each([
    { current_password: change.current_password, new_password: password, new_password_confirmation: password },
    { ...change, new_password: password, new_password_confirmation: password },
    { current_password: change.current_password, password, new_password_confirmation: password },
    { current_password: change.current_password, new_password: password, password_confirmation: password },
  ])("canonicalizes mobile and mixed names without retaining aliases", async (body) => {
    await expect(parseChangePasswordInput(json(body))).resolves.toEqual(change);
  });

  it.each([["new_password", "password"], ["new_password_confirmation", "password_confirmation"]])(
    "rejects conflicting %s before normalization", async (alias, canonical) => {
      for (const value of [` ${password} `, "different-password", null, 42]) {
        await invalid(parseChangePasswordInput(json({ ...change, [canonical]: password, [alias]: value })), 422, alias);
      }
    },
  );

  it.each(["password", "new_password"])("requires confirmation for change with %s", async (key) => {
    await invalid(parseChangePasswordInput(json({ current_password: "x", [key]: password })), 422, "password_confirmation");
  });

  it("requires current and new passwords and exact confirmation", async () => {
    await invalid(parseChangePasswordInput(json({ password, password_confirmation: password })), 422, "current_password");
    await invalid(parseChangePasswordInput(json({ current_password: "x", password_confirmation: password })), 422, "password");
    await invalid(parseChangePasswordInput(json({ ...change, password_confirmation: ` ${password}` })), 422, "password_confirmation");
    await invalid(parseChangePasswordInput(json({ current_password: "x", new_password: password, new_password_confirmation: "different-password" })), 422, "password_confirmation");
  });

  it("allows omitted reset confirmation but checks it when supplied", async () => {
    await expect(parseResetPasswordInput(json(reset))).resolves.toEqual(reset);
    await expect(parseResetPasswordInput(json({ ...reset, password_confirmation: password }))).resolves.toEqual({ ...reset, password_confirmation: password });
    for (const value of ["", ` ${password}`, null, 1, true, [], {}]) {
      await invalid(parseResetPasswordInput(json({ ...reset, password_confirmation: value })), 422, "password_confirmation");
    }
  });

  it.each(["new_password", "new_password_confirmation"])("does not accept change alias %s on reset or forgot", async (alias) => {
    await invalid(parseResetPasswordInput(json({ ...reset, [alias]: password })), 422, alias);
    await invalid(parseForgotPasswordInput(json({ email, [alias]: password })), 422);
  });

  it.each([parseChangePasswordInput, parseResetPasswordInput])("counts new-password Unicode points, not UTF-16 units or graphemes", async (parse) => {
    for (const value of ["a".repeat(8), emoji.repeat(8), "e\u0301".repeat(4), emoji.repeat(1024)]) {
      const body = parse === parseChangePasswordInput ? { ...change, password: value, password_confirmation: value } : { ...reset, password: value };
      await expect(parse(json(body))).resolves.toMatchObject({ password: value });
    }
    for (const value of ["", "a".repeat(7), emoji.repeat(7), emoji.repeat(1025), "e\u0301".repeat(513), null, 8, true, [], {}]) {
      await invalid(parse(json({ ...(parse === parseChangePasswordInput ? change : reset), password: value })), 422, "password");
    }
  });

  it("keeps whitespace and decomposed passwords unchanged, and compares confirmation without Unicode normalization", async () => {
    const value = "  e\u0301 secret  ";
    const body = { current_password: " \te\u0301\n", password: value, password_confirmation: value };
    await expect(parseChangePasswordInput(json(body))).resolves.toEqual(body);
    await expect(parseResetPasswordInput(json({ ...reset, password: value }))).resolves.toEqual({ ...reset, password: value });
    await invalid(parseResetPasswordInput(json({ ...reset, password: value, password_confirmation: value.normalize("NFC") })), 422, "password_confirmation");
  });

  it("accepts nonempty current passwords through 1024 points without applying creation policy", async () => {
    for (const current_password of ["x", " ", "\t\n", emoji.repeat(1024)]) {
      await expect(parseChangePasswordInput(json({ ...change, current_password }))).resolves.toEqual({ ...change, current_password });
    }
    for (const current_password of ["", emoji.repeat(1025), null, 1, false, [], {}]) {
      await invalid(parseChangePasswordInput(json({ ...change, current_password })), 422, "current_password");
    }
  });

  it("leaves the bcrypt 72-byte creation policy to the hasher, not this validator", async () => {
    for (const value of ["a".repeat(73), emoji.repeat(19)]) {
      expect(encoder.encode(value).byteLength).toBeGreaterThan(72);
      await expect(parseChangePasswordInput(json({ ...change, password: value, password_confirmation: value }))).resolves.toMatchObject({ password: value });
      await expect(parseResetPasswordInput(json({ ...reset, password: value }))).resolves.toMatchObject({ password: value });
    }
  });

  it("requires a bounded token but leaves proof syntax and authenticity to recovery", async () => {
    for (const token of ["x", " ", "not-a-server-proof", "x".repeat(200), emoji.repeat(101), emoji.repeat(200)]) {
      await expect(parseResetPasswordInput(json({ ...reset, token }))).resolves.toEqual({ ...reset, token });
    }
    await invalid(parseResetPasswordInput(json({ password })), 422, "token");
    for (const token of ["", "x".repeat(201), emoji.repeat(201), null, 1, [], {}]) await invalid(parseResetPasswordInput(json({ ...reset, token })), 422, "token");
  });

  it("decodes a multibyte password split inside a UTF-8 sequence", async () => {
    const body = { ...reset, password: emoji.repeat(8) };
    const bytes = encoder.encode(JSON.stringify(body));
    const split = bytes.indexOf(0xf0) + 1;
    const stream = streamed([bytes.slice(0, split), bytes.slice(split, split + 1), bytes.slice(split + 1)]);
    await expect(parseResetPasswordInput(stream.incoming)).resolves.toEqual(body);
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });
});

describe("forgot and optional reset email", () => {
  const emailAtLength = (length: number) => `a@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(length - 198)}.com`;

  it.each([parseForgotPasswordInput, parseResetPasswordInput])("trims email and enforces the 255-character bound", async (parse) => {
    for (const value of [email, emailAtLength(255)]) {
      expect(value.length).toBeLessThanOrEqual(255);
      const body = { ...(parse === parseResetPasswordInput ? reset : {}), email: ` \t${value}\n ` };
      await expect(parse(json(body))).resolves.toEqual({ ...body, email: value });
    }
    expect(emailAtLength(256)).toHaveLength(256);
    for (const value of [emailAtLength(256), "", " ", "invalid", "a@@example.invalid", null, 1, true, [], {}]) {
      await invalid(parse(json({ ...(parse === parseResetPasswordInput ? reset : {}), email: value })), 422, "email");
    }
  });

  it("requires forgot email, while reset omission adds no email", async () => {
    await invalid(parseForgotPasswordInput(json({})), 422, "email");
    const result = await parseResetPasswordInput(json(reset));
    expect(Object.hasOwn(result, "email")).toBe(false);
  });
});

describe("password OpenAPI schemas (no route or service calls)", () => {
  // Alias branches require properties declared by the parent, valid JSON Schema.
  const ajv = addFormats(new Ajv2020({ strict: true, strictRequired: false, allErrors: true }));
  const apiValidator = (schema: object) => ajv.compile(JSON.parse(JSON.stringify({
    ...schema, $defs: api.components.schemas,
  }).replaceAll("#/components/schemas/", "#/$defs/")));

  it.each([
    { schema: api.components.schemas.ForgotPasswordInput, valid: { email }, invalid: [{}, { email, extra: true }, { email: "bad" }] },
    { schema: api.components.schemas.ResetPasswordInput, valid: reset, invalid: [{ password }, { token: "", password }, { ...reset, new_password: password }] },
    { schema: api.components.schemas.ChangePasswordInput, valid: change, invalid: [{ current_password: "x", password }, { ...change, extra: true }] },
  ])("validates strict input examples and rejects non-object roots", ({ schema, valid, invalid: rejected }) => {
    const validate = apiValidator(schema);
    expect(validate(valid), JSON.stringify(validate.errors)).toBe(true);
    for (const body of [...rejected, null, [], true, 1, "text"]) expect(validate(body), JSON.stringify(body)).toBe(false);
  });

  it("documents Unicode point limits without asserting a bcrypt byte limit", () => {
    const validate = apiValidator(api.components.schemas.NewPassword);
    for (const value of [emoji.repeat(8), "e\u0301".repeat(4), emoji.repeat(1024), "a".repeat(73)]) expect(validate(value)).toBe(true);
    for (const value of [emoji.repeat(7), emoji.repeat(1025), null, 8]) expect(validate(value)).toBe(false);
  });

  it("permits mobile, mixed and identical aliases while leaving equality checks to runtime", () => {
    const validate = apiValidator(api.components.schemas.ChangePasswordInput);
    for (const body of [
      { current_password: "x", new_password: password, new_password_confirmation: password },
      { current_password: "x", password, new_password_confirmation: password },
      { ...change, new_password: password, new_password_confirmation: password },
    ]) expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([
    { schema: api.components.schemas.PasswordSuccess, success: true },
    { schema: api.components.schemas.PasswordWrongCurrent, success: false },
    { schema: api.components.schemas.PasswordResetInvalidProof, success: false },
  ])("requires message-only response envelopes without credentials", ({ schema, success }) => {
    const validate = apiValidator(schema);
    const body = { success, message: "Synthetic public message" };
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    for (const rejected of [{ success }, { message: body.message }, { ...body, success: !success }, { ...body, message: null }, null, []]) {
      expect(validate(rejected)).toBe(false);
    }
    for (const key of ["token", "access_token", "accessToken", "refresh_token", "refreshToken", "session", "password", "current_password", "reset_token", "url", "link", "data"]) {
      expect(validate({ ...body, [key]: "synthetic-secret" }), key).toBe(false);
    }
  });
});
