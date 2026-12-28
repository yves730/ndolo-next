import legacy from "../fixtures/sanctum-schema.json";
import mobile from "../fixtures/mobile-sessions-schema.json";

export const authSchema = { schema: [...legacy.schema, ...mobile.schema] };
