import "server-only";
import { withAuthenticatedAccount } from "./auth/authenticated";
import { projectOwnProfile } from "./auth/me-profile";

export class ProfileNotConfiguredError extends Error {}

export async function getOwnProfile(credential: string, now = new Date()) {
  return withAuthenticatedAccount(credential, async (database, identity, clock) => {
    const profile = await projectOwnProfile(database, identity, clock, true);
    if (profile === null) throw new ProfileNotConfiguredError();
    return profile;
  }, now);
}
