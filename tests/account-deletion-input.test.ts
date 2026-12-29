import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import api from "../contracts/openapi.json";
import { apiValidator } from "./support/api-validator.mjs";

vi.mock("server-only", () => ({}));

import { PasswordInputError, parseAccountDeletionInput } from "@/server/auth/password-input";

const password = "synthetic-current-password";
const valid = { password };
const maximumBytes = 16 * 1024;
const emoji = "\ud83d\ude00";
const encoder = new TextEncoder();
const unknownKeys = ["userId", "current_password", "password_confirmation", "reason", "confirm", "__proto__", "constructor", "prototype"];
const request = (body: BodyInit | null, headers: HeadersInit = { "Content-Type": "application/json" }) =>
  new Request("http://localhost/api/v1/auth/delete-account", { method: "DELETE", headers, body });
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
  for (const secret of [password, "synthetic-unaccepted-value", "synthetic private stream failure"]) {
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

describe("account deletion password input", () => {
  it.each(["x", " ", "\t\n", "  e\u0301 secret  ", "a".repeat(73), "a".repeat(1024), emoji.repeat(1024), "e\u0301".repeat(512)])(
    "preserves a nonempty password without trimming, normalization or creation policy (%#)", async (value) => {
      await expect(parseAccountDeletionInput(json({ password: value }))).resolves.toEqual({ password: value });
    },
  );

  it("requires password", async () => {
    await invalid(parseAccountDeletionInput(json({})), 422, "password");
  });

  it.each(["", "a".repeat(1025), emoji.repeat(1025), "e\u0301".repeat(512) + "x", null, 1, true, [], {}])(
    "rejects empty, over-1024-code-point and non-string passwords (%#)", async (value) => {
      await invalid(parseAccountDeletionInput(json({ password: value })), 422, "password");
    },
  );

  it.each(unknownKeys)("rejects unknown JSON-owned key %s without prototype pollution", async (key) => {
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    const raw = JSON.stringify({ ...valid, [key]: "synthetic-unaccepted-value" });
    expect(Object.hasOwn(JSON.parse(raw), key)).toBe(true);
    try {
      await invalid(parseAccountDeletionInput(request(raw)), 422, key);
    } finally {
      expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(before);
    }
  });

  it.each([null, [], [1], true, false, 0, "text"].map((body) => ({ body })))("rejects non-object root $body", async ({ body }) => {
    await invalid(parseAccountDeletionInput(json(body)), 422, "body");
  });
});

describe("account deletion JSON transport", () => {
  it.each([undefined, "text/plain", "application/jsonp", "application/problem+json", "application/x-www-form-urlencoded"])(
    "rejects MIME %s before reading", async (mime) => {
      const stream = streamed([]);
      stream.incoming.headers.delete("Content-Type");
      if (mime !== undefined) stream.incoming.headers.set("Content-Type", mime);
      await invalid(parseAccountDeletionInput(stream.incoming), 415);
      expect(stream.getReader).not.toHaveBeenCalled();
    },
  );

  it.each(["application/json", "application/json; charset=utf-8", "Application/JSON; Charset=UTF-8"])(
    "accepts JSON MIME %s", async (mime) => {
      await expect(parseAccountDeletionInput(request(JSON.stringify(valid), { "Content-Type": mime }))).resolves.toEqual(valid);
    },
  );

  it.each(["", "{", "{} trailing", '{"password":}', '{"password":"x",}'])("rejects malformed JSON %j", async (raw) => {
    await invalid(parseAccountDeletionInput(request(raw)), 400);
  });

  it("rejects a missing body", async () => {
    await invalid(parseAccountDeletionInput(request(null)), 400);
  });

  it.each([{ bytes: [0xff] }, { bytes: [0xc3, 0x28] }, { bytes: [0xf0, 0x9f] }])("rejects invalid UTF-8 inside a JSON password (%#)", async ({ bytes }) => {
    const stream = streamed([encoder.encode('{"password":"'), new Uint8Array(bytes), encoder.encode('"}')]);
    await invalid(parseAccountDeletionInput(stream.incoming), 400);
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("decodes a password split inside a multibyte UTF-8 sequence", async () => {
    const body = { password: emoji };
    const bytes = encoder.encode(JSON.stringify(body));
    const split = bytes.indexOf(0xf0) + 1;
    const stream = streamed([bytes.slice(0, split), bytes.slice(split, split + 1), bytes.slice(split + 1)]);
    await expect(parseAccountDeletionInput(stream.incoming)).resolves.toEqual(body);
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("rejects oversized Content-Length before acquiring a reader", async () => {
    const stream = streamed([], String(maximumBytes + 1));
    await invalid(parseAccountDeletionInput(stream.incoming), 413);
    expect(stream.getReader).not.toHaveBeenCalled();
  });

  it.each([undefined, "1", String(maximumBytes)])("accepts exactly 16 KiB with declared length %s", async (length) => {
    const raw = JSON.stringify({ password: emoji.repeat(1024) });
    const bytes = encoder.encode(raw + " ".repeat(maximumBytes - encoder.encode(raw).byteLength));
    expect(bytes.byteLength).toBe(maximumBytes);
    const stream = streamed([bytes.slice(0, 3), bytes.slice(3, 8192), bytes.slice(8192)], length);
    await expect(parseAccountDeletionInput(stream.incoming)).resolves.toEqual({ password: emoji.repeat(1024) });
    expect(stream.cancel).not.toHaveBeenCalled();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it.each([undefined, "1", String(maximumBytes)])("stops at the first overflowing chunk with declared length %s", async (length) => {
    const stream = streamed([new Uint8Array(maximumBytes), new Uint8Array(1), encoder.encode(JSON.stringify(valid))], length);
    await invalid(parseAccountDeletionInput(stream.incoming), 413);
    expect(stream.read).toHaveBeenCalledTimes(2);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("counts UTF-8 bytes rather than UTF-16 units before validating fields", async () => {
    const raw = JSON.stringify({ password: emoji.repeat(4100) });
    expect(raw.length).toBeLessThan(maximumBytes);
    expect(encoder.encode(raw).byteLength).toBeGreaterThan(maximumBytes);
    const stream = streamed([encoder.encode(raw)]);
    await invalid(parseAccountDeletionInput(stream.incoming), 413);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("preserves 413 when overflow cancellation rejects", async () => {
    const stream = streamed([new Uint8Array(maximumBytes + 1)]);
    stream.cancel.mockRejectedValueOnce(new Error("synthetic private stream failure"));
    await invalid(parseAccountDeletionInput(stream.incoming), 413);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("maps read failures after partial data to generic 400 and releases the reader", async () => {
    const stream = streamed([]);
    stream.read.mockResolvedValueOnce({ done: false, value: encoder.encode("{") });
    stream.read.mockRejectedValueOnce(new Error("synthetic private stream failure"));
    const error = await invalid(parseAccountDeletionInput(stream.incoming), 400);
    expect(error.body).toEqual({ message: "Malformed JSON" });
    expect(stream.read).toHaveBeenCalledTimes(2);
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });
});

describe("account deletion absolute body deadline", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it.each([false, true])("cancels a stalled reader at exactly 5000 ms, cancellation rejection=%s", async (rejectCancel) => {
    const stream = streamed([]);
    stream.read.mockImplementation(() => new Promise(() => {}));
    if (rejectCancel) stream.cancel.mockRejectedValueOnce(new Error("synthetic private stream failure"));
    const settled = vi.fn();
    const outcome = parseAccountDeletionInput(stream.incoming).then(settled, settled);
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
  });

  it("does not reset the deadline as chunks arrive and releases a real stream lock", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel });
    const settled = vi.fn();
    const outcome = parseAccountDeletionInput({ headers: new Headers({ "Content-Type": "application/json" }), body } as Request).then(settled, settled);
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
    await invalid(Promise.reject(settled.mock.calls[0][0]), 400);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await outcome;
  });

  it("clears timers after success and every non-timeout failure", async () => {
    await expect(parseAccountDeletionInput(json(valid))).resolves.toEqual(valid);
    expect(vi.getTimerCount()).toBe(0);
    for (const [incoming, status] of [
      [json({}), 422], [request("{"), 400], [request(new Uint8Array([0xff])), 400],
      [request("{}", { "Content-Type": "text/plain" }), 415],
      [streamed([], String(maximumBytes + 1)).incoming, 413],
      [streamed([new Uint8Array(maximumBytes + 1)]).incoming, 413],
    ] as const) {
      await invalid(parseAccountDeletionInput(incoming), status);
      expect(vi.getTimerCount()).toBe(0);
    }
    const broken = streamed([]);
    broken.read.mockRejectedValueOnce(new Error("synthetic private stream failure"));
    await invalid(parseAccountDeletionInput(broken.incoming), 400);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("account deletion OpenAPI schemas without route or service calls", () => {
  const operation = api.paths["/api/v1/auth/delete-account"].delete;

  it("binds DELETE to the strict password-only input schema", () => {
    expect(operation.requestBody.required).toBe(true);
    expect(operation.requestBody.content["application/json"].schema).toEqual({ $ref: "#/components/schemas/DeleteAccountInput" });
    const validate = apiValidator(api.components.schemas.DeleteAccountInput);
    for (const value of ["x", " ", "\t\n", "  e\u0301  ", "a".repeat(73), emoji.repeat(1024), "e\u0301".repeat(512)]) {
      expect(validate({ password: value }), JSON.stringify(validate.errors)).toBe(true);
    }
    for (const body of [{}, null, [], true, 1, "text", ...["", emoji.repeat(1025), "e\u0301".repeat(512) + "x", null, 1, true, [], {}].map((value) => ({ password: value }))]) {
      expect(validate(body), JSON.stringify(body)).toBe(false);
    }
    for (const key of unknownKeys) expect(validate({ ...valid, [key]: "synthetic-unaccepted-value" }), key).toBe(false);
  });

  it.each([
    { schema: api.components.schemas.PasswordSuccess, success: true, response: operation.responses["200"].content["application/json"].schema.allOf, ref: "PasswordSuccess", message: "Compte supprim\u00e9 avec succ\u00e8s." },
    { schema: api.components.schemas.PasswordWrongCurrent, success: false, response: operation.responses["422"].content["application/json"].schema.oneOf[0].allOf, ref: "PasswordWrongCurrent", message: "Le mot de passe est incorrect." },
  ])("documents success=$success as a message-only envelope", ({ schema, success, response, ref, message }) => {
    expect(response).toEqual([{ $ref: `#/components/schemas/${ref}` }, { properties: { message: { const: message } } }]);
    const validate = apiValidator(schema);
    const body = { success, message };
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    for (const rejected of [{ success }, { message }, { ...body, success: !success }, { ...body, message: null }, null, [], "text"]) {
      expect(validate(rejected), JSON.stringify(rejected)).toBe(false);
    }
    for (const key of ["userId", "user_id", "email", "data", "token", "access_token", "accessToken", "refresh_token", "refreshToken", "session", "password", "current_password", "marker", "url"]) {
      expect(validate({ ...body, [key]: "synthetic-secret" }), key).toBe(false);
    }
  });
});
