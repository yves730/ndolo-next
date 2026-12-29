import { handleSocialRequest } from "@/server/auth/social-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleSocialRequest(request, "challenge");
}
