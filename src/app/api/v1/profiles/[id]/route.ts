import { getOtherProfile, OtherProfileNotFoundError } from "@/server/other-profile";
import { UnauthenticatedError } from "@/server/auth/authenticated";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, {
    status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" },
  });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!credential) return unauthorized();
  try {
    const { id } = await context.params;
    return Response.json({ success: true, data: await getOtherProfile(credential, id) }, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof OtherProfileNotFoundError) return Response.json({ success: false, message: "Profil introuvable" }, { status: 404, headers });
    console.error("Profile details unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
