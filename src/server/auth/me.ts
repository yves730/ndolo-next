import "server-only";
import { withAuthenticatedAccount } from "./authenticated";
import { projectAuthMe } from "./me-profile";

export { UnauthenticatedError } from "./authenticated";

export async function getAuthMe(credential: string, now = new Date()) {
  return withAuthenticatedAccount(credential, projectAuthMe, now);
}
