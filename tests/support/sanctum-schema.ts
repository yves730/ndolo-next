import legacy from "../fixtures/sanctum-schema.json";
import mobile from "../fixtures/mobile-sessions-schema.json";
import registration from "../fixtures/registration-otp-schema.json";
import profileUpdate from "../fixtures/profile-update-schema.json";
import profilePhotos from "../fixtures/profile-photos-schema.json";
import passwordRecovery from "../fixtures/password-recovery-schema.json";
import accountDeletion from "../fixtures/account-deletion-schema.json";
import social from "../fixtures/social-auth-schema.json";
import matching from "../fixtures/matching-schema.json";
import messaging from "../fixtures/messaging-schema.json";

export const authSchema = { schema: [...legacy.schema, ...mobile.schema, ...registration.schema, ...profileUpdate.schema, ...profilePhotos.schema, ...passwordRecovery.schema, ...accountDeletion.schema, ...social.schema, ...matching.schema, ...messaging.schema] };
