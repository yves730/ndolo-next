import { handleMatchingRequest } from "@/server/matching-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function DELETE(request: Request, context: { params: Promise<{ matchId: string }> }) {
  return handleMatchingRequest(request, "unmatch", context.params);
}
