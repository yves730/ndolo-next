import "server-only";
import { parseChangePasswordInput, parseForgotPasswordInput, parseResetPasswordInput, parseAccountDeletionInput, PasswordInputError } from "./password-input";
import { deleteOwnAccount } from "./account-deletion";
import { changeAccountPassword, requestPasswordReset, resetAccountPassword } from "./password-recovery";
import { PasswordCapacityError } from "./password";
import { LoginRateLimitError } from "./login-rate-limit";
import { UnauthenticatedError } from "./errors";

let activeRequests = 0;
export async function handlePasswordRequest(request: Request, kind: "change" | "forgot" | "reset" | "delete") {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, { status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" } });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if ((kind === "change" || kind === "delete") && !credential) return unauthorized();
  if (activeRequests >= 4) return Response.json({ success: false, message: "Reessayez plus tard." }, { status: 429, headers: { ...headers, "Retry-After": "1" } });
  activeRequests++;
  try {
    let message: string;
    if (kind === "delete") {
      await deleteOwnAccount(credential!, await parseAccountDeletionInput(request));
      message = "Compte supprim\u00e9 avec succ\u00e8s.";
    } else if (kind === "change") {
      await changeAccountPassword(credential!, await parseChangePasswordInput(request));
      message = "Mot de passe modifi\u00e9 avec succ\u00e8s. Veuillez vous reconnecter.";
    } else if (kind === "forgot") {
      await requestPasswordReset(await parseForgotPasswordInput(request));
      message = "Si un compte correspond, une demande de r\u00e9initialisation a \u00e9t\u00e9 prise en compte.";
    } else {
      await resetAccountPassword(await parseResetPasswordInput(request));
      message = "Mot de passe r\u00e9initialis\u00e9 avec succ\u00e8s";
    }
    return Response.json({ success: true, message }, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof PasswordInputError) return Response.json(error.body, { status: error.status, headers });
    if (error instanceof LoginRateLimitError || error instanceof PasswordCapacityError) return Response.json({ success: false, message: "Reessayez plus tard." }, { status: 429, headers: { ...headers, "Retry-After": String(error instanceof LoginRateLimitError ? error.retryAfter : 1) } });
    console.error("Password service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  } finally { activeRequests--; }
}
