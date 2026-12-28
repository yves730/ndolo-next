import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { parseLoginInput } from "@/server/auth/login-input";
import { POST } from "@/app/api/v1/auth/login/route";

const credentials = { email: "alice@example.invalid", password: "synthetic-password" };
const request = (body: unknown) => new Request("http://localhost/api/v1/auth/login", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

describe("bounded login input, no database", () => {
  it.each([true, false, 0, 1, "0", "1"])("accepts source remember=%s without changing persistence", async (remember) => {
    expect(await parseLoginInput(request({ ...credentials, remember }))).toEqual(credentials);
  });

  it("accepts mobile rememberMe and strips unknown fields", async () => {
    expect(await parseLoginInput(request({ ...credentials, email: ` ${credentials.email} `, rememberMe: true, admin: true }))).toEqual(credentials);
  });

  it.each([{}, [], null, { ...credentials, password: "short" }, { ...credentials, password: "\ud83d\ude00".repeat(4) }, { ...credentials, rememberMe: "true" }, { ...credentials, email: "bad" }])("returns 422 for invalid input", async (body) => {
    const response = await POST(request(body));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ message: "Les donn\u00e9es fournies sont invalides.", errors: expect.any(Object) });
  });

  it("does not trim passwords", async () => {
    expect((await parseLoginInput(request({ ...credentials, password: "  synthetic-password  " }))).password).toBe("  synthetic-password  ");
  });

  it("rejects unsupported Content-Type and malformed JSON before storage", async () => {
    expect((await POST(new Request("http://localhost", { method: "POST", body: "bad" }))).status).toBe(415);
    expect((await POST(new Request("http://localhost", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" }))).status).toBe(400);
  });

  it("enforces the actual byte bound when Content-Length is absent or false", async () => {
    const response = await POST(new Request("http://localhost", {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "1" },
      body: JSON.stringify({ ...credentials, padding: "x".repeat(17_000) }),
    }));
    expect(response.status).toBe(413);
  });
});
