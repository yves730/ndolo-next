import { refreshCurrentToken } from "@/server/auth/refresh";
import { UnauthenticatedError } from "@/server/auth/authenticated";
import { refreshMobileSession, RefreshRateLimitError } from "@/server/auth/mobile-sessions";
import { readMobileRefreshCredential, RefreshInputError } from "@/server/auth/refresh-input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, {
    status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" },
  });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  try {
    const refreshToken = await readMobileRefreshCredential(request);
    if (refreshToken !== null) return Response.json(await refreshMobileSession(refreshToken), { headers });
    if (!credential) return unauthorized();
    return Response.json({ success: true, message: "Token rafra\u00eechi avec succ\u00e8s", data: await refreshCurrentToken(credential) }, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof RefreshInputError) return Response.json({ success: false, message: "Invalid refresh request" }, { status: error.status, headers });
    if (error instanceof RefreshRateLimitError) return Response.json({ success: false, message: "Trop de tentatives. Reessayez plus tard." }, {
      status: 429, headers: { ...headers, "Retry-After": String(error.retryAfter) },
    });
    console.error("Token rotation unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
