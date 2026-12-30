import { handleMessagingRequest } from "@/server/messaging-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request, context: { params: Promise<{ matchId: string }> }) {
  return handleMessagingRequest(request, "history", context.params);
}
