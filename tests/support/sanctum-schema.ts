import legacy from "../fixtures/sanctum-schema.json";
import mobile from "../fixtures/mobile-sessions-schema.json";
import registration from "../fixtures/registration-otp-schema.json";

export const authSchema = { schema: [...legacy.schema, ...mobile.schema, ...registration.schema] };
