import "server-only";
import { withAuthenticatedAccount, UnauthenticatedError } from "./auth/authenticated";
import { verifySanctumForWrite } from "./auth/sanctum-database";
import { projectOtherProfile } from "./auth/me-profile";

export class OtherProfileNotFoundError extends Error {}

export async function getOtherProfile(credential: string, profileId: string, now?: Date) {
  return withAuthenticatedAccount(credential, async (database, identity) => {
    const revalidate = async () => {
      const clock = now ?? new Date();
      const current = await verifySanctumForWrite(credential, database, { now: clock });
      if (!current || current.userId !== identity.userId || current.tokenId !== identity.tokenId) throw new UnauthenticatedError();
      return clock;
    };
    const clock = await revalidate();
    // This route intentionally retains Laravel's authenticated-by-ID visibility rules.
    const profile = await projectOtherProfile(database, profileId, clock);
    if (profile === null) throw new OtherProfileNotFoundError();
    await revalidate();
    return profile;
  }, now, "READ COMMITTED");
}
