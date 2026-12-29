import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/password-recovery", () => ({
  changeAccountPassword: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetAccountPassword: vi.fn(),
}));
vi.mock("@/server/auth/password", () => ({ PasswordCapacityError: class extends Error {} }));
vi.mock("@/server/auth/login-rate-limit", () => ({ LoginRateLimitError: class extends Error {} }));

import { handlePasswordRequest } from "@/server/auth/password-handler";
import { PasswordInputError } from "@/server/auth/password-input";
import { requestPasswordReset, resetAccountPassword } from "@/server/auth/password-recovery";

const json = (body: unknown) => new Request("http://localhost/api/v1/auth/forgot-password", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

it("releases all four public forgot slots after stalled bodies time out", async () => {
  vi.useFakeTimers();
  vi.mocked(requestPasswordReset).mockResolvedValue(undefined);
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const bodies: ReadableStream<Uint8Array>[] = [];
  const cancellations: ReturnType<typeof vi.fn>[] = [];
  const pending: Promise<Response>[] = [];
  try {
    for (let index = 0; index < 4; index++) {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({ start(controller) { controllers.push(controller); }, cancel });
      bodies.push(body);
      cancellations.push(cancel);
      pending.push(handlePasswordRequest({ headers: new Headers({ "Content-Type": "application/json" }), body } as Request, "forgot"));
    }
    expect(vi.getTimerCount()).toBe(4);
    const fifth = await handlePasswordRequest(json({ email: "alice@example.invalid" }), "forgot");
    expect(fifth.status).toBe(429);
    expect(fifth.headers.get("Retry-After")).toBe("1");
    expect(await fifth.json()).toEqual({ success: false, message: "Reessayez plus tard." });
    expect(requestPasswordReset).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5001);
    const responses = await Promise.all(pending);
    for (const response of responses) {
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ message: "Malformed JSON" });
    }
    for (const cancel of cancellations) expect(cancel).toHaveBeenCalledOnce();
    for (const body of bodies) expect(body.locked).toBe(false);
    expect(requestPasswordReset).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Four replacements prove every slot was released, not merely one slot.
    const replacements = await Promise.all(Array.from({ length: 4 }, () =>
      handlePasswordRequest(json({ email: "alice@example.invalid" }), "forgot")));
    for (const response of replacements) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, message: expect.any(String) });
    }
    expect(requestPasswordReset).toHaveBeenCalledTimes(4);
    expect(requestPasswordReset).toHaveBeenCalledWith({ email: "alice@example.invalid" });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    // Settle parser promises even if an assertion fails, so the module counter resets.
    for (const controller of controllers) {
      try { controller.close(); } catch { /* Timeout cancellation already closed the stream. */ }
    }
    await vi.advanceTimersByTimeAsync(5001);
    await Promise.allSettled(pending);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.mocked(requestPasswordReset).mockReset();
  }
});

it("passes a 101-supplementary-character token to the core and returns its generic invalid-proof 400", async () => {
  const input = { token: "\ud83d\ude00".repeat(101), password: "synthetic-new-password" };
  vi.mocked(resetAccountPassword).mockRejectedValueOnce(new PasswordInputError(400, {
    success: false, message: "Invalid proof",
  }));
  try {
    const response = await handlePasswordRequest(json(input), "reset");
    expect(resetAccountPassword).toHaveBeenCalledExactlyOnceWith(input);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ success: false, message: "Invalid proof" });
  } finally {
    vi.mocked(resetAccountPassword).mockReset();
  }
});
