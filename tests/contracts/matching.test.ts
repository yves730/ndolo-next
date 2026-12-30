import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import openapi from "../../contracts/openapi.json";
import schema from "../../contracts/matching-responses.schema.json";
import meSchema from "../../contracts/auth-me-response.schema.json";
import otherSchema from "../../contracts/other-profile-response.schema.json";
import me from "../fixtures/auth-me.expected.json";

const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true }))
  .addSchema(meSchema, "auth-me-response.schema.json")
  .addSchema(otherSchema, "other-profile-response.schema.json")
  .addSchema(schema, "matching-responses.schema.json");
const validate = (name: keyof typeof schema.$defs) => ajv.compile({ $ref: `matching-responses.schema.json#/$defs/${name}` });
const responses = openapi.components.responses;
const fullProfile = { ...me.profile, profileImage: "http://localhost:3000/profile-photos/main.jpg" };
const match = responses.MatchingCollection.content["application/json"].example.data[0];
const discovery = responses.MatchingDiscovery.content["application/json"].example;
const like = responses.MatchingLike.content["application/json"].example;

const operations = [
  ["/api/v1/matches", "get", "MatchingDiscovery"],
  ["/api/v1/matches/discover", "get", "MatchingDiscovery"],
  ["/api/v1/matches/my-matches", "get", "MatchingCollection"],
  ["/api/v1/my-matches", "get", "MatchingCollection"],
  ["/api/v1/matches/requests", "get", "MatchingCollection"],
  ["/api/v1/matches/sent", "get", "MatchingCollection"],
  ["/api/v1/matches/recent", "get", "MatchingRecent"],
  ["/api/v1/matches/who-liked-me", "get", "MatchingLikes"],
  ["/api/v1/matches/like/{profileId}", "post", "MatchingLike"],
  ["/api/v1/matches/pass/{profileId}", "post", "MatchingMessage"],
  ["/api/v1/matches/{matchId}/accept", "post", "MatchingTransition"],
  ["/api/v1/matches/{matchId}/decline", "post", "MatchingTransition"],
  ["/api/v1/matches/{matchId}/block", "post", "MatchingTransition"],
  ["/api/v1/matches/{matchId}", "delete", "MatchingMessage"],
] as const;

describe("matching OpenAPI contracts (synthetic examples, no backend execution)", () => {
  it.each(operations)("documents %s %s with guarded, private responses", (path, method, responseName) => {
    const pathItem = openapi.paths[path];
    const operation = pathItem[method as keyof typeof pathItem] as {
      operationId: string; security: unknown; responses: Record<string, { $ref: string }>; requestBody?: unknown;
    };
    expect(operation.security).toEqual([{ sanctumBearer: [] }]);
    expect(operation.responses[200].$ref).toBe(`#/components/responses/${responseName}`);
    expect(operation.responses[401].$ref).toBe("#/components/responses/Unauthenticated");
    expect(operation.responses[503].$ref).toBe("#/components/responses/ReferenceUnavailable");
    expect(operation).not.toHaveProperty("requestBody");
    for (const response of Object.values(operation.responses)) {
      const name = response.$ref.split("/").at(-1)! as keyof typeof responses;
      expect(responses[name]).toHaveProperty("headers.Cache-Control.$ref", "#/components/headers/PrivateNoStore");
    }
    const success = responses[responseName].content["application/json"];
    const check = ajv.compile(success.schema);
    expect(check(success.example), JSON.stringify(check.errors)).toBe(true);
  });

  it("has distinct matching operation IDs", () => {
    const ids = operations.map(([path, method]) => {
      const pathItem = openapi.paths[path];
      return (pathItem[method as keyof typeof pathItem] as { operationId: string }).operationId;
    });
    expect(new Set(ids).size).toBe(operations.length);
  });

  it.each(["MatchingFailure", "MatchingValidation"] as const)("validates documented %s example strictly", (name) => {
    const response = responses[name].content["application/json"];
    const check = ajv.compile(response.schema);
    expect(check(response.example), JSON.stringify(check.errors)).toBe(true);
    expect(check({ ...response.example, sql: "must not leak" })).toBe(false);
  });

  it("documents exactly the three authorized fixes and no actual notification delivery", () => {
    expect(schema.description).toContain("read faith enums correctly");
    expect(schema.description).toContain("compare city/country without missing methods");
    expect(schema.description).toContain("string relationship goal as one goal");
    expect(schema.description).toContain("No actual push/email notifications");
  });
});

describe("strict matching response shapes", () => {
  it("accepts full consultation profiles in both legacy orientations and null on either side", () => {
    const check = validate("userMatch");
    for (const [profile, matchedProfile] of [[fullProfile, fullProfile], [fullProfile, null], [null, fullProfile], [null, null]]) {
      expect(check({ ...match, profile, matchedProfile }), JSON.stringify(check.errors)).toBe(true);
    }
    expect(check({ ...match, profile: { ...fullProfile, personalityTraits: [] } })).toBe(false);
    expect(check({ ...match, matchedProfile: { ...fullProfile, email: "synthetic@example.invalid" } })).toBe(false);
    const incomplete: Record<string, unknown> = { ...fullProfile };
    delete incomplete.profileImage;
    expect(check({ ...match, profile: incomplete })).toBe(false);
  });

  it("requires all UserMatchResource fields and rejects invented ones", () => {
    const check = validate("userMatch");
    for (const key of Object.keys(match)) {
      const incomplete = { ...match } as Record<string, unknown>;
      delete incomplete[key];
      expect(check(incomplete), key).toBe(false);
    }
    for (const extra of ["isPremium", "distance", "profile_id", "matched_profile_id", "deleted_at", "matched"]) {
      expect(check({ ...match, [extra]: null }), extra).toBe(false);
    }
    expect(check({ ...match, id: "91" })).toBe(false);
    expect(check({ ...match, status: "unknown" })).toBe(false);
    expect(check({ ...match, matchedAt: "2026-01-02" })).toBe(false);
    expect(check({ ...match, matchScore: 65.5 })).toBe(false);
  });

  it("validates the minimal discovery DTO without borrowing consultation-only fields", () => {
    const check = validate("discovery");
    expect(check(discovery), JSON.stringify(check.errors)).toBe(true);
    for (const key of Object.keys(discovery.data[0])) {
      const incomplete = { ...discovery.data[0] } as Record<string, unknown>;
      delete incomplete[key];
      expect(check({ ...discovery, data: [incomplete] }), key).toBe(false);
    }
    for (const extra of ["dateOfBirth", "gender", "locationPrecise", "personalityTraits", "isPremium"]) {
      expect(check({ ...discovery, data: [{ ...discovery.data[0], [extra]: null }] })).toBe(false);
    }
    expect(check({ ...discovery, data: [{ ...discovery.data[0], distance: 5 }] })).toBe(false);
    expect(check({ ...discovery, data: [{ ...discovery.data[0], photos: [{ id: 1, url: "synthetic", isMain: true, thumbnailUrl: null }] }] })).toBe(false);
  });

  it.each(["discovery", "recent"] as const)("preserves numeric defaults and raw signed strings in %s metadata", (name) => {
    const check = validate(name);
    for (const value of [0, 20, -3, "0", "-3", "+0020", "1000000"]) {
      const meta = { count: 0, limit: value, ...(name === "recent" ? { days: value } : {}) };
      expect(check({ success: true, data: [], meta }), JSON.stringify(check.errors)).toBe(true);
    }
    for (const value of [null, [], {}, true, "", "20.5", "bad"]) {
      const meta = { count: 0, limit: value, ...(name === "recent" ? { days: 7 } : {}) };
      expect(check({ success: true, data: [], meta })).toBe(false);
    }
  });

  it("keeps like aliases at root and only legacy status/is_match under data", () => {
    const check = validate("like");
    expect(check(like)).toBe(true);
    expect(check({ ...like, data: { status: "pending" } })).toBe(true);
    for (const payload of [
      { ...like, matchId: 91 }, { ...like, matched: 1 }, { ...like, data: match },
      { ...like, data: { status: "pending", matched: false, matchId: "91" } },
      { ...like, isPremium: true }, { success: true, message: "synthetic", data: { status: "pending" } },
    ]) expect(check(payload)).toBe(false);
  });

  it("keeps pass/unmatch message-only and transitions full-resource-only", () => {
    const message = validate("message");
    const transition = validate("transition");
    expect(message({ success: true, message: "Synthetic" })).toBe(true);
    expect(message({ success: true, message: "Synthetic", data: null })).toBe(false);
    expect(transition({ success: true, message: "Synthetic", data: { ...match, profile: fullProfile } })).toBe(true);
    expect(transition({ success: true, message: "Synthetic", data: { status: "accepted" } })).toBe(false);
  });

  it("does not fabricate Premium, mobile subscription wrappers or collection metadata", () => {
    expect(validate("collection")({ success: true, data: [match] })).toBe(true);
    expect(validate("collection")({ success: true, data: [], meta: { count: 0 } })).toBe(false);
    expect(validate("likes")({ success: true, data: [match], meta: { count: 1 } })).toBe(true);
    expect(validate("likes")({ success: true, data: [], meta: { count: 0 }, isPremium: true })).toBe(false);
    expect(validate("likes")({ likes: [], count: 0, isPremium: false })).toBe(false);
  });
});
