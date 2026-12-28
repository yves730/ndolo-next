import { refreshCurrentToken } from "@/server/auth/refresh";
import { UnauthenticatedError } from "@/server/auth/authenticated";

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
    return Response.json({ success: true, message: "Token rafra\u00eechi avec succ\u00e8s", data: await refreshCurrentToken(credential) }, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    console.error("Token rotation unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
