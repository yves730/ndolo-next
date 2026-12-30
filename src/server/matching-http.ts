import "server-only";
import { UnauthenticatedError } from "./auth/errors";
import { getDiscovery } from "./matching-discovery";
import { MatchingError } from "./matching-errors";
import { likeProfile, passProfile, transitionMatch } from "./matching-mutations";
import { getMatchCollection } from "./matching-queries";

type Operation = "discover" | "matches" | "requests" | "sent" | "recent" | "likes"
  | "like" | "pass" | "accept" | "decline" | "block" | "unmatch";

export async function handleMatchingRequest(
  request: Request,
  operation: Operation,
  params: Promise<{ profileId?: string; matchId?: string }> = Promise.resolve({}),
) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, {
    status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" },
  });
  const authorization = request.headers.get("Authorization") ?? "";
  const bearer = /^Bearer[ \t]+([^\s,]+)$/i.exec(authorization);
  if (!bearer || bearer[0] !== authorization) return unauthorized();
  const credential = bearer[1];
  try {
    const options: { limit?: string; days?: string } = {};
    if (operation === "discover" || operation === "recent") {
      const query = new URL(request.url).searchParams;
      for (const field of operation === "recent" ? ["limit", "days"] as const : ["limit"] as const) {
        if (query.getAll(field).length > 1 || Array.from(query.keys()).some((key) =>
          key.startsWith(`${field}[`) || key.startsWith(`${field}]`))) {
          throw new MatchingError(422, { success: false, message: "The given data was invalid.",
            errors: { [field]: [`The ${field} must be an integer.`] } });
        }
        const value = query.get(field);
        if (value !== null) options[field] = value;
      }
    }
    let body: unknown;
    if (operation === "discover") body = await getDiscovery(credential, options);
    else if (operation === "like" || operation === "pass") {
      const { profileId } = await params;
      if (!profileId) throw new Error("Missing profile route parameter");
      body = await (operation === "like" ? likeProfile : passProfile)(credential, profileId);
    } else if (operation === "accept" || operation === "decline" || operation === "block" || operation === "unmatch") {
      const { matchId } = await params;
      if (!matchId) throw new Error("Missing match route parameter");
      body = await transitionMatch(credential, matchId, operation);
    } else body = await getMatchCollection(credential, operation, options);
    return Response.json(body, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof MatchingError) return Response.json(error.body, { status: error.status, headers });
    console.error("Matching service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
