import { createOwnProfile, getOwnProfile, updateOwnProfile, ProfileAlreadyExistsError, ProfileNotConfiguredError } from "@/server/profile";
import { UnauthenticatedError } from "@/server/auth/authenticated";
import { parseProfileInput, ProfileInputError } from "@/server/profile-input";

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

export async function PUT(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, {
    status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" },
  });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!credential) return unauthorized();
  try {
    const now = new Date();
    const input = await parseProfileInput(request, now);
    return Response.json({ success: true, message: "Profil mis \u00e0 jour avec succ\u00e8s", data: await updateOwnProfile(credential, input, now) }, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof ProfileInputError) return Response.json(error.body, { status: error.status, headers });
    if (error instanceof ProfileNotConfiguredError) {
      return Response.json({ success: false, message: "Profil non configur\u00e9" }, { status: 404, headers });
    }
    console.error("Profile update service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}

export async function POST(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, {
    status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" },
  });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!credential) return unauthorized();
  try {
    const now = new Date();
    const input = await parseProfileInput(request, now);
    return Response.json({ success: true, message: "Profil cr\u00e9\u00e9 avec succ\u00e8s", data: await createOwnProfile(credential, input) }, { status: 201, headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof ProfileInputError) return Response.json(error.body, { status: error.status, headers });
    if (error instanceof ProfileAlreadyExistsError) {
      return Response.json({ success: false, message: "Profil d\u00e9j\u00e0 configur\u00e9" }, { status: 409, headers });
    }
    console.error("Profile creation service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
