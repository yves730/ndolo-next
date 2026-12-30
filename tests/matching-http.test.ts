import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const services = vi.hoisted(() => ({
  discovery: vi.fn(), collection: vi.fn(), like: vi.fn(), pass: vi.fn(), transition: vi.fn(),
}));
vi.mock("@/server/matching-discovery", () => ({ getDiscovery: services.discovery }));
vi.mock("@/server/matching-queries", () => ({ getMatchCollection: services.collection }));
vi.mock("@/server/matching-mutations", () => ({
  likeProfile: services.like, passProfile: services.pass, transitionMatch: services.transition,
}));

import * as root from "@/app/api/v1/matches/route";
import * as discover from "@/app/api/v1/matches/discover/route";
import * as matches from "@/app/api/v1/matches/my-matches/route";
import * as alias from "@/app/api/v1/my-matches/route";
import * as requests from "@/app/api/v1/matches/requests/route";
import * as sent from "@/app/api/v1/matches/sent/route";
import * as recent from "@/app/api/v1/matches/recent/route";
import * as likes from "@/app/api/v1/matches/who-liked-me/route";
import * as like from "@/app/api/v1/matches/like/[profileId]/route";
import * as pass from "@/app/api/v1/matches/pass/[profileId]/route";
import * as accept from "@/app/api/v1/matches/[matchId]/accept/route";
import * as decline from "@/app/api/v1/matches/[matchId]/decline/route";
import * as block from "@/app/api/v1/matches/[matchId]/block/route";
import * as unmatch from "@/app/api/v1/matches/[matchId]/route";
import { UnauthenticatedError } from "@/server/auth/errors";
import { MatchingError } from "@/server/matching-errors";

const credential = "101|synthetic-matching-token";
const context = () => ({ params: Promise.resolve({ profileId: "000802", matchId: "00091" }) });
const resource = {
  id: 91, profile: null, matchedProfile: null, matchScore: 65, status: "accepted", statusLabel: "Accept\u00e9",
  message: null, matchedAt: "2026-01-02T00:00:00.000000Z", isAccepted: true, isPending: false,
  isDeclined: false, isBlocked: false, createdAt: null, updatedAt: null,
};
const collectionBody = { success: true, data: [resource] };
const messageBody = { success: true, message: "Synthetic message" };
const transitionBody = { ...messageBody, data: resource };

type RouteCase = {
  path: string; method: "GET" | "POST" | "DELETE";
  run: (request: Request, routeContext: ReturnType<typeof context>) => Promise<Response>;
  config: { runtime: string; dynamic: string };
  service: ReturnType<typeof vi.fn>; args: unknown[]; body: unknown;
};
const routes: RouteCase[] = [
  { path: "matches", method: "GET", run: root.GET, config: root, service: services.discovery,
    args: [credential, {}], body: { success: true, data: [], meta: { count: 0, limit: 20 } } },
  { path: "matches/discover", method: "GET", run: discover.GET, config: discover, service: services.discovery,
    args: [credential, {}], body: { success: true, data: [], meta: { count: 0, limit: 20 } } },
  { path: "matches/my-matches", method: "GET", run: matches.GET, config: matches, service: services.collection,
    args: [credential, "matches", {}], body: collectionBody },
  { path: "my-matches", method: "GET", run: alias.GET, config: alias, service: services.collection,
    args: [credential, "matches", {}], body: collectionBody },
  { path: "matches/requests", method: "GET", run: requests.GET, config: requests, service: services.collection,
    args: [credential, "requests", {}], body: collectionBody },
  { path: "matches/sent", method: "GET", run: sent.GET, config: sent, service: services.collection,
    args: [credential, "sent", {}], body: collectionBody },
  { path: "matches/recent", method: "GET", run: recent.GET, config: recent, service: services.collection,
    args: [credential, "recent", {}], body: { success: true, data: [], meta: { count: 0, limit: 10, days: 7 } } },
  { path: "matches/who-liked-me", method: "GET", run: likes.GET, config: likes, service: services.collection,
    args: [credential, "likes", {}], body: { ...collectionBody, meta: { count: 1 } } },
  { path: "matches/like/000802", method: "POST", run: like.POST, config: like, service: services.like,
    args: [credential, "000802"], body: { ...messageBody, data: { status: "accepted", is_match: true }, matched: true, matchId: "91" } },
  { path: "matches/pass/000802", method: "POST", run: pass.POST, config: pass, service: services.pass,
    args: [credential, "000802"], body: messageBody },
  { path: "matches/00091/accept", method: "POST", run: accept.POST, config: accept, service: services.transition,
    args: [credential, "00091", "accept"], body: transitionBody },
  { path: "matches/00091/decline", method: "POST", run: decline.POST, config: decline, service: services.transition,
    args: [credential, "00091", "decline"], body: transitionBody },
  { path: "matches/00091/block", method: "POST", run: block.POST, config: block, service: services.transition,
    args: [credential, "00091", "block"], body: transitionBody },
  { path: "matches/00091", method: "DELETE", run: unmatch.DELETE, config: unmatch, service: services.transition,
    args: [credential, "00091", "unmatch"], body: messageBody },
];

function request(route: RouteCase, query = "", authorization: string | null = `Bearer ${credential}`, body?: string) {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (authorization !== null) headers.set("Authorization", authorization);
  return new Request(`http://localhost/api/v1/${route.path}${query}`, { method: route.method, headers, body });
}

beforeEach(() => {
  for (const service of Object.values(services)) service.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe.each(routes)("$method /api/v1/$path (mock services)", (route) => {
  it("dispatches only to the designated service and preserves the complete response", async () => {
    route.service.mockResolvedValueOnce(route.body);
    const response = await route.run(request(route), context());
    expect(route.config).toMatchObject({ runtime: "nodejs", dynamic: "force-dynamic" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual(route.body);
    expect(route.service).toHaveBeenCalledExactlyOnceWith(...route.args);
    for (const service of Object.values(services).filter((service) => service !== route.service)) expect(service).not.toHaveBeenCalled();
  });

  it.each([null, "Basic synthetic", "Bearer", "Bearer token,other", "Bearer token extra", "Bearer one, Bearer two"])(
    "requires strict Bearer before dispatch: %s", async (authorization) => {
      const response = await route.run(request(route, "?limit[]=3&limit=1&limit=2", authorization), context());
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(await response.json()).toEqual({ message: "Unauthenticated." });
      for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
    },
  );

  it("accepts case-insensitive Bearer and horizontal whitespace", async () => {
    route.service.mockResolvedValueOnce(route.body);
    expect((await route.run(request(route, "", `bEaReR\t ${credential}`), context())).status).toBe(200);
    expect(route.service).toHaveBeenCalledExactlyOnceWith(...route.args);
  });

  it("uses the conventional 401 for service authentication failures", async () => {
    route.service.mockRejectedValueOnce(new UnauthenticatedError());
    const response = await route.run(request(route), context());
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
  });

  it.each([400, 403, 404, 409, 422] as const)("preserves MatchingError %i body and status", async (status) => {
    const body = { success: false, message: "Synthetic safe failure", ...(status === 422 ? { errors: { limit: ["Invalid limit"] } } : {}) };
    route.service.mockRejectedValueOnce(new MatchingError(status, body));
    const response = await route.run(request(route), context());
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.has("WWW-Authenticate")).toBe(false);
    expect(await response.json()).toEqual(body);
  });

  it("conceals all unexpected errors and never logs the exception", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    route.service.mockRejectedValueOnce(new Error("SQL SELECT private_profile; synthetic-secret"));
    const response = await route.run(request(route), context());
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(log).toHaveBeenCalledExactlyOnceWith("Matching service unavailable");
  });
});

describe("matching query boundaries", () => {
  for (const route of routes.filter((route) => ["matches", "matches/discover", "matches/recent"].includes(route.path))) {
    const fields = route.path === "matches/recent" ? ["limit", "days"] : ["limit"];
    describe(route.path, () => {
      for (const field of fields) {
        it.each([`${field}=1&${field}=2`, `${field}[]=2`, `${field}[0]=2`, `${field}[nested][key]=2`, `${field}=2&${field}[x]=3`, `${field}]=2`])(
          "rejects non-scalar recognized shape: %s", async (query) => {
            const response = await route.run(request(route, `?${query}`), context());
            expect(response.status).toBe(422);
            expect(response.headers.get("Cache-Control")).toBe("private, no-store");
            expect(await response.json()).toEqual({ success: false, message: "The given data was invalid.", errors: { [field]: [`The ${field} must be an integer.`] } });
            expect(route.service).not.toHaveBeenCalled();
          },
        );
      }
      it.each(["0", "-3", "+0020", "1000000", "", "not-an-integer"])("delegates raw scalars without business caps/defaults: %s", async (value) => {
        route.service.mockResolvedValueOnce(route.body);
        const options = Object.fromEntries(fields.map((field) => [field, value]));
        const query = new URLSearchParams({ ...options, profile_id: "999", isPremium: "true", "unknown[]": "ignored" });
        const response = await route.run(request(route, `?${query}`), context());
        expect(response.status).toBe(200);
        expect(route.service).toHaveBeenCalledExactlyOnceWith(...route.args.slice(0, -1), options);
      });
    });
  }

  it("ignores days even with invalid shape on discovery", async () => {
    services.discovery.mockResolvedValueOnce(routes[0].body);
    expect((await root.GET(request(routes[0], "?days[]=bad&days=bad&days=bad"))).status).toBe(200);
    expect(services.discovery).toHaveBeenCalledExactlyOnceWith(credential, {});
  });

  it.each(routes.filter((route) => !["matches", "matches/discover", "matches/recent"].includes(route.path)))(
    "ignores irrelevant query fields for $path", async (route) => {
      route.service.mockResolvedValueOnce(route.body);
      const response = await route.run(request(route, "?limit[]=bad&limit=1&limit=2&days[x]=bad&profile_id=999&matchId=999"), context());
      expect(response.status).toBe(200);
      expect(route.service).toHaveBeenCalledExactlyOnceWith(...route.args);
    },
  );
});

describe.each(routes.filter((route) => route.method !== "GET"))("ignored bodies: $path", (route) => {
  it.each([undefined, "{malformed", JSON.stringify({ superLike: true, profileId: "999", matchId: "999", status: "accepted", isPremium: true })])(
    "never parses or consumes the body: %s", async (body) => {
      route.service.mockResolvedValueOnce(route.body);
      const input = request(route, "", undefined, body);
      const json = vi.spyOn(input, "json");
      const text = vi.spyOn(input, "text");
      const response = await route.run(input, context());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(route.body);
      expect(json).not.toHaveBeenCalled();
      expect(text).not.toHaveBeenCalled();
      expect(input.bodyUsed).toBe(false);
      expect(route.service).toHaveBeenCalledExactlyOnceWith(...route.args);
    },
  );
});

it("handles asynchronous route-param failures through the safe boundary", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const response = await like.POST(request(routes[8]), { params: Promise.reject(new Error("synthetic internal detail")) });
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
  expect(services.like).not.toHaveBeenCalled();
});
