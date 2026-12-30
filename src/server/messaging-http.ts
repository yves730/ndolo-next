import "server-only";
import { UnauthenticatedError } from "./auth/errors";
import { verifyDatabaseSanctumPersonalToken } from "./auth/sanctum-database";
import { MatchingError } from "./matching-errors";
import { MessagingError } from "./messaging-errors";
import { parseMessageInput } from "./messaging-input";
import { getConversations, getHistory } from "./messaging-queries";
import { sendTextMessage } from "./messaging-send";
import { ProfileInputError, readJsonBody } from "./profile-input";

let activePosts = 0;

export async function handleMessagingRequest(
  request: Request,
  operation: "send" | "conversations" | "history",
  params: Promise<{ matchId: string }> = Promise.resolve({ matchId: "" }),
) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, {
    status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" },
  });
  const authorization = request.headers.get("Authorization") ?? "";
  const bearer = /^Bearer[ \t]+([^\s,]+)$/i.exec(authorization);
  if (!bearer || bearer[0] !== authorization) return unauthorized();
  const credential = bearer[1];
  if (operation === "send" && activePosts >= 4) {
    return Response.json({ success: false, message: "Reessayez plus tard." }, {
      status: 429, headers: { ...headers, "Retry-After": "1" },
    });
  }
  if (operation === "send") activePosts++;
  try {
    let body: unknown;
    if (operation === "send") {
      if (!await verifyDatabaseSanctumPersonalToken(credential)) return unauthorized();
      const input = parseMessageInput(await readJsonBody(request));
      // Do not freeze a pre-read clock: the send service reauthenticates under lock.
      body = await sendTextMessage(credential, input);
    } else if (operation === "conversations") body = await getConversations(credential);
    else body = await getHistory(credential, (await params).matchId);
    return Response.json(body, { status: operation === "send" ? 201 : 200, headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof MessagingError || error instanceof MatchingError || error instanceof ProfileInputError) {
      return Response.json(error.body, { status: error.status, headers });
    }
    console.error("Messaging service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  } finally { if (operation === "send") activePosts--; }
}
