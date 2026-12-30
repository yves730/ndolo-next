import { handleMatchingRequest } from "@/server/matching-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleMatchingRequest(request, "requests");
}
