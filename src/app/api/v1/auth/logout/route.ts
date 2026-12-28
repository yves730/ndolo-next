import { logoutCurrentToken } from "@/server/auth/sessions";
import { UnauthenticatedError } from "@/server/auth/me";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, {
    status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" },
  });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!credential) return unauthorized();
  try {
    await logoutCurrentToken(credential);
    return Response.json({ success: true, message: "D\u00e9connexion r\u00e9ussie" }, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    console.error("Logout service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
