import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import openapi from "../../contracts/openapi.json";
import schema from "../../contracts/messaging-responses.schema.json";
import matchingSchema from "../../contracts/matching-responses.schema.json";
import otherSchema from "../../contracts/other-profile-response.schema.json";
import meSchema from "../../contracts/auth-me-response.schema.json";
import me from "../fixtures/auth-me.expected.json";

const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true }))
  .addSchema(meSchema, "auth-me-response.schema.json")
  .addSchema(otherSchema, "other-profile-response.schema.json")
  .addSchema(matchingSchema, "matching-responses.schema.json")
  .addSchema(schema, "messaging-responses.schema.json");
const validate = (name: keyof typeof schema.$defs) => ajv.compile({ $ref: `messaging-responses.schema.json#/$defs/${name}` });
const responses = openapi.components.responses;
const conversations = responses.MessagingConversations.content["application/json"].example;
const conversation = conversations.data[0];
const history = responses.MessagingHistory.content["application/json"].example;
const sent = responses.MessagingSent.content["application/json"].example;
const profile = { ...me.profile, profileImage: "http://localhost:3000/storage/profile-photos/synthetic.jpg" };
const photo = me.profile.photos[0];
const operations = [
  ["/api/v1/messages", "post", 201, "MessagingSent"],
  ["/api/v1/messages/conversations", "get", 200, "MessagingConversations"],
  ["/api/v1/messages/conversation/{matchId}", "get", 200, "MessagingHistory"],
] as const;

describe("messaging OpenAPI (synthetic service-wrapper examples, no live parity claim)", () => {
  it.each(operations)("documents %s %s strictly with private errors", (path, method, status, responseName) => {
    const pathItem = openapi.paths[path];
    expect(Object.keys(pathItem)).toEqual([method]);
    const operation = pathItem[method as keyof typeof pathItem] as {
      operationId: string; security: unknown; parameters?: { in: string }[]; requestBody?: unknown;
      responses: Record<string, { $ref?: string; headers?: Record<string, unknown>; content?: unknown }>;
    };
    expect(operation.security).toEqual([{ sanctumBearer: [] }]);
    expect(operation.responses[status]).toEqual({ $ref: `#/components/responses/${responseName}` });
    expect(operation.responses[401]).toEqual({ $ref: "#/components/responses/Unauthenticated" });
    expect(operation.responses[503]).toEqual({ $ref: "#/components/responses/ReferenceUnavailable" });
    if (method === "get") {
      expect(operation).not.toHaveProperty("requestBody");
      expect(operation.parameters?.some((parameter) => parameter.in === "query") ?? false).toBe(false);
    }
    for (const response of Object.values(operation.responses)) {
      const resolved = response.$ref ? responses[response.$ref.split("/").at(-1)! as keyof typeof responses] : response;
      expect(resolved).toHaveProperty("headers.Cache-Control.$ref", "#/components/headers/PrivateNoStore");
    }
    const success = responses[responseName].content["application/json"];
    const check = ajv.compile(success.schema);
    expect(check(success.example), JSON.stringify(check.errors)).toBe(true);
    expect(check({ data: success.example })).toBe(false);
    expect(check({ ...success.example, isPremium: true })).toBe(false);
  });

  it("has unique operation IDs and no out-of-perimeter messaging routes", () => {
    const ids = operations.map(([path, method]) => (openapi.paths[path][method as keyof typeof openapi.paths[typeof path]] as { operationId: string }).operationId);
    expect(new Set(ids).size).toBe(3);
    expect(Object.keys(openapi.paths).filter((path) => path.startsWith("/api/v1/messages")).sort()).toEqual(operations.map(([path]) => path).sort());
  });

  it.each(["MessagingFailure", "MessagingValidation", "MessagingCapacity"] as const)("strictly validates %s example", (name) => {
    const response = responses[name].content["application/json"];
    const check = ajv.compile(response.schema);
    expect(check(response.example), JSON.stringify(check.errors)).toBe(true);
    expect(check({ ...response.example, sql: "private" })).toBe(false);
  });

  it("documents transport capacity separately from unchanged source business rights", () => {
    expect(openapi.components.schemas.MessageInput.description).toContain("65536");
    expect(openapi.components.schemas.MessageInput.description).toContain("advisory");
    expect(responses.MessagingCapacity.headers["Retry-After"].schema.const).toBe("1");
    expect(responses.MessagingSent.description).toContain("queued, not delivered");
    expect(responses.MessagingHistory.description).toContain("GET never marks read");
    const check = ajv.compile({
      ...openapi.components.schemas.MessageInput,
      $defs: { participant: openapi.components.schemas.MessageParticipantId },
      properties: { ...openapi.components.schemas.MessageInput.properties,
        match_id: { $ref: "#/$defs/participant" }, receiver_profile_id: { $ref: "#/$defs/participant" } },
    });
    expect(check({ match_id: "00091", receiver_profile_id: 802, content: "Bonjour" })).toBe(true);
    expect(check({ match_id: 91, receiver_profile_id: "802", content: "Bonjour", message_type: "image" })).toBe(false);
  });
});

describe("strict messaging DTOs", () => {
  it("requires every legacy/mobile conversation field, string match id and no invented metadata", () => {
    const check = validate("conversation");
    expect(check(conversation), JSON.stringify(check.errors)).toBe(true);
    for (const key of Object.keys(conversation)) {
      const incomplete: Record<string, unknown> = { ...conversation };
      delete incomplete[key];
      expect(check(incomplete), key).toBe(false);
    }
    expect(check({ ...conversation, id: 91 })).toBe(false);
    expect(check({ ...conversation, user: { ...conversation.user, id: 802 } })).toBe(false);
    for (const key of ["email", "password", "user_id", "token", "isPremium", "canMessage"]) {
      expect(check({ ...conversation, [key]: null }), key).toBe(false);
      expect(check({ ...conversation, user: { ...conversation.user, [key]: null } }), key).toBe(false);
    }
    expect(validate("conversations")({ ...conversations, meta: { page: 1 } })).toBe(false);
    expect(check({ ...conversation, content: null, lastMessage: "" })).toBe(true);
  });

  it("accepts full consultation profiles in both orientations with optional photo and closes nested objects", () => {
    const check = validate("conversation");
    for (const value of [profile, { ...profile, photo }, null]) {
      for (const key of ["profile", "matchedProfile"] as const) {
        expect(check({ ...conversation, [key]: value }), JSON.stringify(check.errors)).toBe(true);
      }
    }
    const incomplete: Record<string, unknown> = { ...profile };
    delete incomplete.profileImage;
    for (const key of ["profile", "matchedProfile"] as const) {
      expect(check({ ...conversation, [key]: incomplete })).toBe(false);
      for (const extra of ["personalityTraits", "email", "user_id", "user", "isPremium"]) {
        expect(check({ ...conversation, [key]: { ...profile, [extra]: null } }), extra).toBe(false);
      }
      expect(check({ ...conversation, [key]: { ...profile, photo: { ...photo, physical_path: "private" } } })).toBe(false);
      expect(check({ ...conversation, [key]: { ...profile, photos: [{ ...photo, token: "private" }] } })).toBe(false);
      expect(check({ ...conversation, [key]: { ...profile, photo: null } })).toBe(false);
    }
  });

  it("does not loosen the original other-profile or matching schemas to add photo", () => {
    const other = ajv.compile({ $ref: "other-profile-response.schema.json#/$defs/otherProfile" });
    expect(other(profile)).toBe(true);
    expect(other({ ...profile, photo })).toBe(false);
    const matching = ajv.compile({ $ref: "matching-responses.schema.json#/$defs/userMatch" });
    const match = responses.MatchingCollection.content["application/json"].example.data[0];
    expect(matching({ ...match, profile })).toBe(true);
    expect(matching({ ...match, profile: { ...profile, photo } })).toBe(false);
  });

  it("keeps complete history at root with numeric raw IDs and no extra fields", () => {
    const check = validate("history");
    expect(check(history)).toBe(true);
    expect(check({ success: true, messages: [] })).toBe(true);
    expect(check({ success: true, data: history.messages })).toBe(false);
    expect(check({ ...history, page: 1 })).toBe(false);
    const message = history.messages[0];
    for (const key of Object.keys(message)) {
      const incomplete: Record<string, unknown> = { ...message };
      delete incomplete[key];
      expect(check({ ...history, messages: [incomplete] }), key).toBe(false);
    }
    for (const key of ["id", "sender_id", "receiver_id"] as const) {
      expect(check({ ...history, messages: [{ ...message, [key]: String(message[key]) }] })).toBe(false);
    }
    for (const extra of ["sender", "receiver", "user", "deleted_at", "delivery_status"]) {
      expect(check({ ...history, messages: [{ ...message, [extra]: null }] }), extra).toBe(false);
    }
    expect(check({ ...history, messages: [{ ...message, is_blocked: true }] })).toBe(false);
    // Legacy media remains readable; it is not a supported send type in this lot.
    expect(check({ ...history, messages: [{ ...message, message_type: "image" }] })).toBe(true);
  });

  it("keeps the source data summary and explicit snake_case message, without SQL relations", () => {
    const check = validate("sent");
    expect(check(sent), JSON.stringify(check.errors)).toBe(true);
    for (const section of ["message", "data"] as const) {
      for (const key of Object.keys(sent[section])) {
        const incomplete: Record<string, unknown> = { ...sent[section] };
        delete incomplete[key];
        expect(check({ ...sent, [section]: incomplete }), `${section}.${key}`).toBe(false);
      }
      for (const extra of ["sender", "receiver", "user", "token", "password", "isPremium", "createdAt"]) {
        expect(check({ ...sent, [section]: { ...sent[section], [extra]: null } }), extra).toBe(false);
      }
    }
    for (const key of ["id", "sender_profile_id", "receiver_profile_id", "match_id"] as const) {
      expect(check({ ...sent, message: { ...sent.message, [key]: String(sent.message[key]) } })).toBe(false);
    }
    for (const message of [
      { ...sent.message, delivery_status: "delivered" }, { ...sent.message, is_read: true },
      { ...sent.message, attachments: ["file://phone.jpg"] }, { ...sent.message, message_type: "audio" },
      { ...sent.message, content: "" }, { ...sent.message, created_at: "2026-01-01" },
    ]) expect(check({ ...sent, message })).toBe(false);
    expect(check({ ...sent, data: { ...sent.data, id: "7" } })).toBe(false);
  });
});
