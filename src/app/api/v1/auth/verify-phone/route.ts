import { handlePhoneVerification } from "@/server/auth/otp-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = (request: Request) => handlePhoneVerification(request, "verify");
