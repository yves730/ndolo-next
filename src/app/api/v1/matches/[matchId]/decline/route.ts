import { handleMatchingRequest } from "@/server/matching-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request, context: { params: Promise<{ matchId: string }> }) {
  return handleMatchingRequest(request, "decline", context.params);
}
