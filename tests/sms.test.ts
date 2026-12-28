import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ create: vi.fn(), client: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("twilio", () => ({ default: sdk.client }));

import { smsDelivery, SmsUnavailableError } from "@/server/auth/sms";

const sid = `AC${"a".repeat(32)}`;
const messageSid = `SM${"b".repeat(32)}`;

beforeEach(() => {
  vi.stubEnv("SMS_PROVIDER", "twilio");
  vi.stubEnv("TWILIO_ACCOUNT_SID", sid);
  vi.stubEnv("TWILIO_AUTH_TOKEN", "synthetic-token-only");
  vi.stubEnv("TWILIO_FROM", "+12025550100");
  sdk.client.mockReset().mockReturnValue({ messages: { create: sdk.create } });
  sdk.create.mockReset().mockResolvedValue({ sid: messageSid, status: "queued" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("SMS adapter (SDK mocked, no real provider calls)", () => {
  it.each([
    ["SMS_PROVIDER", undefined], ["SMS_PROVIDER", ""], ["SMS_PROVIDER", "disabled"],
    ["TWILIO_ACCOUNT_SID", undefined], ["TWILIO_ACCOUNT_SID", `AC${"g".repeat(32)}`],
    ["TWILIO_ACCOUNT_SID", `${sid}\n`], ["TWILIO_AUTH_TOKEN", undefined],
    ["TWILIO_AUTH_TOKEN", ""], ["TWILIO_AUTH_TOKEN", "   "],
    ["TWILIO_FROM", undefined], ["TWILIO_FROM", ""], ["TWILIO_FROM", "12025550100"],
    ["TWILIO_FROM", "+0123456"], ["TWILIO_FROM", "+1234567890123456"],
    ["TWILIO_FROM", `MG${"a".repeat(32)}`], ["TWILIO_FROM", "+12025550100\n"],
  ])("rejects invalid %s configuration before SDK construction (%#)", (key, value) => {
    vi.stubEnv(key!, value);
    expect(() => smsDelivery()).toThrow(SmsUnavailableError);
    expect(sdk.client).not.toHaveBeenCalled();
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it.each(["accepted", "queued", "sending", "sent", "delivered"])("accepts provider status %s with exact payload", async (status) => {
    sdk.create.mockResolvedValue({ sid: messageSid, status });
    const send = smsDelivery();
    expect(sdk.client).toHaveBeenCalledWith(sid, "synthetic-token-only", {
      timeout: 5000, autoRetry: false, logLevel: "silent",
    });
    expect(sdk.create).not.toHaveBeenCalled();
    await expect(send("+12025550101", "123456")).resolves.toBeUndefined();
    expect(sdk.create).toHaveBeenCalledExactlyOnceWith({
      to: "+12025550101", from: "+12025550100",
      body: "Votre code Ndolo : 123456. Valable 10 minutes.",
    });
  });

  it.each([
    { sid: messageSid, status: "failed" }, { sid: messageSid, status: "undelivered" },
    { sid: messageSid, status: "unknown" }, { sid: messageSid, status: undefined },
    { sid: "invalid", status: "queued" }, { sid: `${messageSid}\n`, status: "queued" },
    {}, null,
  ])("rejects nonthrowing unsuccessful responses (%#)", async (response) => {
    sdk.create.mockResolvedValue(response);
    await expect(smsDelivery()("+12025550101", "123456")).rejects.toThrow(SmsUnavailableError);
  });

  it("sanitizes SDK construction/send errors without logging", async () => {
    const logs = ["log", "info", "warn", "error", "debug", "trace"].map((method) =>
      vi.spyOn(console, method as "log").mockImplementation(() => {}),
    );
    const sensitive = "synthetic-token-only +12025550101 123456 provider-error";
    sdk.create.mockRejectedValue(new Error(sensitive));
    const error = await smsDelivery()("+12025550101", "123456").catch((error: unknown) => error);
    expect(error).toBeInstanceOf(SmsUnavailableError);
    expect((error as Error).message).toBe("SMS delivery unavailable");
    expect((error as Error).cause).toBeUndefined();
    expect((error as Error).stack).not.toContain(sensitive);
    sdk.client.mockImplementation(() => { throw new Error(sensitive); });
    expect(() => smsDelivery()).toThrow("SMS delivery unavailable");
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});
