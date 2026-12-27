import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import openapi from "../../contracts/openapi.json";
import schema from "../../contracts/professions-response.schema.json";

const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
const operation = openapi.paths["/api/v1/professions"].get;
const success = operation.responses["200"].content["application/json"];

describe("Professions contract (synthetic payloads, no backend execution)", () => {
  it("keeps the pilot public and references the tested response schema", () => {
    expect(openapi.openapi).toBe("3.1.0");
    expect(operation.security).toEqual([]);
    expect(success.schema.$ref).toBe("./professions-response.schema.json");
  });

  it("accepts the documented synthetic example with non-sequential IDs", () => {
    expect(validate(success.example), JSON.stringify(validate.errors)).toBe(true);
    expect(success.example.data.map(({ id }) => id)).toEqual([42, 7, 103]);
  });

  it("accepts an empty reference table", () => {
    expect(validate({ data: [] })).toBe(true);
  });

  it("accepts unmodified names without adding a database constraint", () => {
    expect(validate({ data: [{ id: 8, name: "" }] })).toBe(true);
    expect(validate({ data: [{ id: 8, name: "D\u00e9veloppeur" }] })).toBe(true);
  });

  it.each([
    ["bare array", [{ id: 1, name: "Architecte" }]],
    ["missing data", {}],
    ["null data", { data: null }],
    ["nested paginator", { data: { data: [] } }],
    ["success flag", { success: true, data: [] }],
    ["pagination metadata", { data: [], meta: { count: 0 } }],
    ["string ID", { data: [{ id: "1", name: "Architecte" }] }],
    ["fractional ID", { data: [{ id: 1.5, name: "Architecte" }] }],
    ["zero ID", { data: [{ id: 0, name: "Architecte" }] }],
    ["negative ID", { data: [{ id: -1, name: "Architecte" }] }],
    ["missing ID", { data: [{ name: "Architecte" }] }],
    ["missing name", { data: [{ id: 1 }] }],
    ["null name", { data: [{ id: 1, name: null }] }],
    ["numeric name", { data: [{ id: 1, name: 123 }] }],
    ["timestamp leakage", { data: [{ id: 1, name: "Architecte", created_at: "2026-01-01" }] }],
  ])("rejects %s", (_label, payload) => {
    expect(validate(payload)).toBe(false);
  });
});
