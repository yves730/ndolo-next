import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import api from "../../contracts/openapi.json" with { type: "json" };
import me from "../../contracts/auth-me-response.schema.json" with { type: "json" };
import profile from "../../contracts/profile-response.schema.json" with { type: "json" };
import otherProfile from "../../contracts/other-profile-response.schema.json" with { type: "json" };

const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true }))
  .addSchema(me, "auth-me-response.schema.json")
  .addSchema(profile, "profile-response.schema.json")
  .addSchema(otherProfile, "other-profile-response.schema.json");

function localDefinitions(value) {
  if (Array.isArray(value)) return value.map(localDefinitions);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key,
    key === "$ref" && typeof entry === "string" && entry.startsWith("#/components/schemas/")
      ? entry.replace("#/components/schemas/", "#/$defs/")
      : localDefinitions(entry),
  ]));
}

export function apiValidator(schema) {
  return ajv.compile(localDefinitions({ ...schema, $defs: { ...api.components.schemas, ...schema.$defs } }));
}
