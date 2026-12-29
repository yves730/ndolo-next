import { handlePasswordRequest } from "@/server/auth/password-handler";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const DELETE = (request: Request) => handlePasswordRequest(request, "delete");
