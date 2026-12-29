import "server-only";
import { SocialInputError, parseSocialChallengeInput, parseSocialLinkInput, parseSocialLoginInput } from "./social-input";
import { SocialConflictError, SocialProofError, issueSocialChallenge, linkSocialAccount, loginSocialAccount } from "./social-auth";
import { LoginRateLimitError } from "./login-rate-limit";
import { PasswordCapacityError } from "./password";
import { UnauthenticatedError } from "./errors";

let activeRequests = 0;

export async function handleSocialRequest(request: Request, kind: "challenge" | "login" | "google" | "apple" | "link") {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, { status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" } });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (kind === "link" && !credential) return unauthorized();
  if (activeRequests >= 4) return Response.json({ success: false, message: "Reessayez plus tard." }, { status: 429, headers: { ...headers, "Retry-After": "1" } });
  activeRequests++;
  try {
    if (kind === "challenge") {
      const { provider } = await parseSocialChallengeInput(request);
      return Response.json({ success: true, data: await issueSocialChallenge(provider) }, { headers });
    }
    if (kind === "link") {
      await linkSocialAccount(credential!, await parseSocialLinkInput(request));
      return Response.json({ success: true, message: "Compte associ\u00e9 avec succ\u00e8s." }, { headers });
    }
    const result = await loginSocialAccount(await parseSocialLoginInput(request, kind === "login" ? undefined : kind));
    const payload = kind === "login" ? { data: result.data } : result.data;
    return Response.json({ success: true, message: "Connexion r\u00e9ussie", ...payload }, { status: result.isNewUser ? 201 : 200, headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof SocialInputError || error instanceof SocialConflictError) return Response.json(error.body, { status: error.status, headers });
    if (error instanceof LoginRateLimitError || error instanceof PasswordCapacityError) return Response.json({ success: false, message: "Reessayez plus tard." }, { status: 429, headers: { ...headers, "Retry-After": String(error instanceof LoginRateLimitError ? error.retryAfter : 1) } });
    if (error instanceof SocialProofError) return Response.json({ success: false, message: "Preuve sociale invalide." }, { status: 401, headers });
    console.error("Social authentication service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  } finally { activeRequests--; }
}
