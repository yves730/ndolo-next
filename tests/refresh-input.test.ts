import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { POST } from "@/app/api/v1/auth/refresh/route";
import { readMobileRefreshCredential } from "@/server/auth/refresh-input";

it.each([undefined, "text/plain", "application/x-www-form-urlencoded"])(
  "does not fall back to Bearer for a nonempty refresh body with Content-Type %s",
  async (contentType) => {
    const headers: Record<string, string> = { Authorization: "Bearer 101|synthetic" };
    if (contentType) headers["Content-Type"] = contentType;
    const response = await POST(new Request("http://localhost/api/v1/auth/refresh", {
      method: "POST", headers, body: '{"refreshToken":"invalid"}',
    }));
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ success: false, message: "Invalid refresh request" });
  },
);

it("keeps genuinely empty requests on the legacy selection path", async () => {
  const request = new Request("http://localhost/api/v1/auth/refresh", { method: "POST", body: "" });
  expect(await readMobileRefreshCredential(request)).toBeNull();
});

it("rejects malformed JSON and oversized JSON without echoing credentials", async () => {
  const headers = { "Content-Type": "application/json" };
  expect((await POST(new Request("http://localhost", { method: "POST", headers, body: "{" }))).status).toBe(400);
  expect((await POST(new Request("http://localhost", { method: "POST", headers, body: JSON.stringify({ refreshToken: "x".repeat(4097) }) }))).status).toBe(413);
});
