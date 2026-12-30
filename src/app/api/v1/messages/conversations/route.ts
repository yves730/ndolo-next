import { handleMessagingRequest } from "@/server/messaging-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleMessagingRequest(request, "conversations");
}
