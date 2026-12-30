import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const services = vi.hoisted(() => ({ verify: vi.fn(), conversations: vi.fn(), history: vi.fn(), send: vi.fn() }));
vi.mock("@/server/auth/sanctum-database", () => ({ verifyDatabaseSanctumPersonalToken: services.verify }));
vi.mock("@/server/messaging-queries", () => ({ getConversations: services.conversations, getHistory: services.history }));
vi.mock("@/server/messaging-send", () => ({ sendTextMessage: services.send }));

import * as send from "@/app/api/v1/messages/route";
import * as conversations from "@/app/api/v1/messages/conversations/route";
import * as history from "@/app/api/v1/messages/conversation/[matchId]/route";
import { UnauthenticatedError } from "@/server/auth/errors";
import { MatchingError } from "@/server/matching-errors";
import { MessagingError } from "@/server/messaging-errors";
import openapi from "../contracts/openapi.json";

const credential = "101|synthetic-message-token";
const input = { match_id: "00091", receiver_profile_id: "00802", content: " Bonjour ", message_type: "text" };
const parsed = { matchId: "91", receiverProfileId: "802", content: "Bonjour", messageType: "text" };
const context = () => ({ params: Promise.resolve({ matchId: "00091" }) });
const routes = [
  { path: "messages", method: "POST", run: send.POST, config: send, service: services.send,
    args: [credential, parsed], status: 201, body: openapi.components.responses.MessagingSent.content["application/json"].example },
  { path: "messages/conversations", method: "GET", run: conversations.GET, config: conversations, service: services.conversations,
    args: [credential], status: 200, body: openapi.components.responses.MessagingConversations.content["application/json"].example },
  { path: "messages/conversation/00091", method: "GET", run: history.GET, config: history, service: services.history,
    args: [credential, "00091"], status: 200, body: openapi.components.responses.MessagingHistory.content["application/json"].example },
] as const;

function request(method = "POST", body: BodyInit = JSON.stringify(input), headers: Record<string, string> = {}, query = "") {
  return new Request(`http://localhost/api/v1/messages${query}`, {
    method, headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json", ...headers },
    ...(method === "GET" ? {} : { body, duplex: "half" }),
  } as RequestInit);
}

function privateResponse(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("WWW-Authenticate")).toBe(status === 401 ? "Bearer" : null);
}

beforeEach(() => {
  for (const service of Object.values(services)) service.mockReset();
  services.verify.mockResolvedValue({ userId: "1", tokenId: "101" });
  for (const route of routes) route.service.mockResolvedValue(route.body);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe.each(routes)("$method $path (mocked services)", (route) => {
  it("dispatches once and preserves the complete core response", async () => {
    const response = await route.run(request(route.method), context());
    privateResponse(response, route.status);
    expect(await response.json()).toEqual(route.body);
    expect(route.config).toMatchObject({ runtime: "nodejs", dynamic: "force-dynamic" });
    expect(Object.keys(route.config).sort()).toEqual([route.method, "dynamic", "runtime"].sort());
    expect(route.service).toHaveBeenCalledExactlyOnceWith(...route.args);
    for (const other of [services.conversations, services.history, services.send].filter((service) => service !== route.service)) {
      expect(other).not.toHaveBeenCalled();
    }
    if (route.method === "POST") expect(services.verify).toHaveBeenCalledExactlyOnceWith(credential);
    else expect(services.verify).not.toHaveBeenCalled();
  });

  it.each(["", "Basic x", "Bearer", "Bearer token,other", "Bearer token extra", "Bearer one, Bearer two", "Bearer token\nx", "Bearer token\n"])(
    "rejects malformed Bearer before database/body access: %s", async (authorization) => {
      // Plain facade preserves raw values which native Headers would normalize/reject.
      const read = vi.fn(() => { throw new Error("must not read"); });
      const raw = { headers: { get: () => authorization }, get body() { return read(); } } as unknown as Request;
      const response = await route.run(raw, context());
      privateResponse(response, 401);
      expect(await response.json()).toEqual({ message: "Unauthenticated." });
      expect(read).not.toHaveBeenCalled();
      for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
    },
  );

  it("accepts case-insensitive Bearer and horizontal whitespace", async () => {
    const response = await route.run(request(route.method, undefined, { Authorization: `bEaReR\t ${credential}` }), context());
    privateResponse(response, route.status);
    expect(route.service).toHaveBeenCalledExactlyOnceWith(...route.args);
  });

  it("maps service authentication failure to private 401", async () => {
    route.service.mockRejectedValueOnce(new UnauthenticatedError());
    const response = await route.run(request(route.method), context());
    privateResponse(response, 401);
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
  });

  it.each([400, 403, 409, 422] as const)("preserves MessagingError %i", async (status) => {
    const body = { success: false as const, message: "Safe domain failure", ...(status === 422 ? { errors: { content: ["Filtered"] } } : {}) };
    route.service.mockRejectedValueOnce(new MessagingError(status, body));
    const response = await route.run(request(route.method), context());
    privateResponse(response, status);
    expect(await response.json()).toEqual(body);
  });

  it("preserves shared MatchingError for missing own profile", async () => {
    const body = { success: false, message: "Profil non configure" };
    route.service.mockRejectedValueOnce(new MatchingError(400, body));
    const response = await route.run(request(route.method), context());
    privateResponse(response, 400);
    expect(await response.json()).toEqual(body);
  });

  it("conceals unexpected exceptions without logging their contents", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    route.service.mockRejectedValueOnce(new Error("SQL password OTP synthetic-secret"));
    const response = await route.run(request(route.method), context());
    privateResponse(response, 503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(log).toHaveBeenCalledExactlyOnceWith("Messaging service unavailable");
  });
});

it.each(routes.filter((route) => route.method === "GET"))("ignores every query and never reads a GET body: $path", async (route) => {
  const raw = request("GET", undefined, {}, "?page[]=bad&page=1&page=2&per_page[x]=bad&limit=bad&matchId=999&source[x]=bad");
  const body = vi.spyOn(raw, "body", "get").mockImplementation(() => { throw new Error("must not access body"); });
  const response = await route.run(raw, context());
  privateResponse(response, 200);
  expect(route.service).toHaveBeenCalledExactlyOnceWith(...route.args);
  expect(body).not.toHaveBeenCalled();
});

it("contains rejected async route params inside the safe boundary", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const response = await history.GET(request("GET"), { params: Promise.reject(new Error("private detail")) });
  privateResponse(response, 503);
  expect(services.history).not.toHaveBeenCalled();
});

describe("POST credential and bounded transport", () => {
  it("checks the actual credential before inspecting malformed body or media type", async () => {
    services.verify.mockResolvedValueOnce(null);
    const raw = request("POST", "{", { "Content-Type": "text/plain" });
    const body = vi.spyOn(raw, "body", "get");
    const response = await send.POST(raw);
    privateResponse(response, 401);
    expect(body).not.toHaveBeenCalled();
    expect(services.verify).toHaveBeenCalledExactlyOnceWith(credential);
    expect(services.send).not.toHaveBeenCalled();
    privateResponse(await send.POST(request()), 201);
  });

  it("conceals verifier failure and frees its slot", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    services.verify.mockRejectedValueOnce(new Error("SQL secret"));
    privateResponse(await send.POST(request()), 503);
    privateResponse(await send.POST(request()), 201);
  });

  it.each([
    ["{", {}, 400, "Malformed JSON"],
    ["", {}, 400, "Malformed JSON"],
    [new Uint8Array([0xff]), {}, 400, "Malformed JSON"],
    [JSON.stringify(input), { "Content-Type": "text/plain" }, 415, "Content-Type must be application/json"],
    [JSON.stringify(input), { "Content-Length": "65537" }, 413, "Request body too large"],
    [" ".repeat(65537), {}, 413, "Request body too large"],
  ] as const)("handles bounded transport failure %i", async (body, headers, status, message) => {
    const response = await send.POST(request("POST", body, headers));
    privateResponse(response, status);
    expect(await response.json()).toEqual({ message });
    expect(services.send).not.toHaveBeenCalled();
    privateResponse(await send.POST(request()), 201);
  });

  it("accepts exactly 64 KiB with media type parameters", async () => {
    const body = JSON.stringify(input);
    const response = await send.POST(request("POST", body + " ".repeat(65536 - Buffer.byteLength(body)), { "Content-Type": "Application/JSON; charset=utf-8" }));
    privateResponse(response, 201);
  });

  it("maps stream failures to 400", async () => {
    const stream = new ReadableStream({ start(controller) { controller.error(new Error("private read failure")); } });
    const response = await send.POST(request("POST", stream));
    privateResponse(response, 400);
    expect(await response.json()).toEqual({ message: "Malformed JSON" });
    expect(services.send).not.toHaveBeenCalled();
  });

  it.each([null, [], {}, { ...input, content: " " }, { ...input, content: "x".repeat(2001) },
    { ...input, message_type: "image" }, { ...input, attachments: ["file://phone.jpg"] }])("returns 422 for invalid messaging input: %j", async (body) => {
    const response = await send.POST(request("POST", JSON.stringify(body)));
    privateResponse(response, 422);
    expect(await response.json()).toMatchObject({ success: false, errors: expect.any(Object) });
    expect(services.send).not.toHaveBeenCalled();
  });

  it.each(["text", "prayer", "verse"])("delegates %s and never passes privileged fields", async (messageType) => {
    privateResponse(await send.POST(request("POST", JSON.stringify({ ...input, message_type: messageType,
      attachments: [], sender_profile_id: 999, is_read: true, isPremium: true }))), 201);
    expect(services.send).toHaveBeenCalledExactlyOnceWith(credential, { ...parsed, messageType });
  });
});

describe("process-local POST capacity", () => {
  it("allows four stalled reads, rejects the fifth, leaves GET free and releases on deadline", async () => {
    vi.useFakeTimers();
    const cancellations = Array.from({ length: 4 }, () => vi.fn());
    const pending = cancellations.map((cancel) => send.POST(request("POST", new ReadableStream({ cancel }))));
    await vi.advanceTimersByTimeAsync(0);
    const fifth = await send.POST(request());
    privateResponse(fifth, 429);
    expect(fifth.headers.get("Retry-After")).toBe("1");
    expect(services.verify).toHaveBeenCalledTimes(4);
    expect(services.send).not.toHaveBeenCalled();
    privateResponse(await conversations.GET(request("GET")), 200);
    await vi.advanceTimersByTimeAsync(4999);
    privateResponse(await send.POST(request()), 429);
    await vi.advanceTimersByTimeAsync(1);
    for (const response of await Promise.all(pending)) {
      privateResponse(response, 400);
      expect(await response.json()).toEqual({ message: "Malformed JSON" });
    }
    for (const cancel of cancellations) expect(cancel).toHaveBeenCalledOnce();
    privateResponse(await send.POST(request()), 201);
  });

  it("holds slots through processing and releases them for success and service failure", async () => {
    const releases: (() => void)[] = [];
    services.send.mockImplementation(() => new Promise((resolve, reject) => {
      const index = releases.length;
      releases.push(() => index % 2 ? reject(new MessagingError(409, { success: false, message: "Changed" })) : resolve(routes[0].body));
    }));
    const pending = Array.from({ length: 4 }, () => send.POST(request()));
    await vi.waitFor(() => expect(releases).toHaveLength(4));
    privateResponse(await send.POST(request()), 429);
    releases.forEach((release) => release());
    expect((await Promise.all(pending)).map((response) => response.status)).toEqual([201, 409, 201, 409]);
    services.send.mockResolvedValue(routes[0].body);
    privateResponse(await send.POST(request()), 201);
  });

  it("does not reuse a clock sampled before the read (mocked service reauthentication)", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-01-01T00:00:00Z");
    vi.setSystemTime(start);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const pending = send.POST(request("POST", new ReadableStream({ start(value) { controller = value; } })));
    await vi.advanceTimersByTimeAsync(0);
    expect(services.verify).toHaveBeenCalledExactlyOnceWith(credential);
    services.send.mockImplementation(async (...args: unknown[]) => {
      expect(args).toEqual([credential, parsed]);
      expect(new Date().getTime()).toBe(start.getTime() + 1000);
      // Simulate the core's fresh under-lock check after expiry/revocation during read.
      if (!await services.verify(credential, { now: new Date() })) throw new UnauthenticatedError();
      return routes[0].body;
    });
    services.verify.mockResolvedValueOnce(null);
    await vi.advanceTimersByTimeAsync(1000);
    controller.enqueue(new TextEncoder().encode(JSON.stringify(input)));
    controller.close();
    privateResponse(await pending, 401);
    expect(services.verify).toHaveBeenLastCalledWith(credential, { now: new Date(start.getTime() + 1000) });
  });
});
