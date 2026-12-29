import { handlePasswordRequest } from "@/server/auth/password-handler";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = (request: Request) => handlePasswordRequest(request, "change");
