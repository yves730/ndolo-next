import { getOwnProfile, ProfileNotConfiguredError } from "@/server/profile";
import { UnauthenticatedError } from "@/server/auth/authenticated";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, {
    status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" },
  });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!credential) return unauthorized();
  try {
    return Response.json({ success: true, data: await getOwnProfile(credential) }, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof ProfileNotConfiguredError) {
      return Response.json({ success: false, message: "Profil non configur\u00e9" }, { status: 404, headers });
    }
    console.error("Authenticated profile data unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
