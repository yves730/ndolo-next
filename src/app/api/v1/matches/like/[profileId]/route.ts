import { handleMatchingRequest } from "@/server/matching-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request, context: { params: Promise<{ profileId: string }> }) {
  return handleMatchingRequest(request, "like", context.params);
}
