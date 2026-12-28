import { parseLoginInput, LoginInputError } from "@/server/auth/login-input";
import { loginAccount, InvalidCredentialsError } from "@/server/auth/sessions";
import { LoginRateLimitError } from "@/server/auth/login-rate-limit";
import { PasswordCapacityError } from "@/server/auth/password";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const credentials = await parseLoginInput(request);
    return Response.json({ success: true, message: "Connexion r\u00e9ussie", data: await loginAccount(credentials) }, { headers });
  } catch (error) {
    if (error instanceof LoginInputError) return Response.json(error.body, { status: error.status, headers });
    if (error instanceof InvalidCredentialsError) return Response.json({ success: false, message: "Identifiants incorrects" }, { status: 401, headers });
    if (error instanceof LoginRateLimitError || error instanceof PasswordCapacityError) {
      const retryAfter = error instanceof LoginRateLimitError ? error.retryAfter : 1;
      return Response.json({ success: false, message: "Trop de tentatives. Reessayez plus tard." }, {
        status: 429, headers: { ...headers, "Retry-After": String(retryAfter) },
      });
    }
    console.error("Login service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
