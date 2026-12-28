import "server-only";
import { OtpInputError, readOtpInput } from "./otp-input";
import { InvalidOtpError, sendPhoneCode, verifyPhoneCode } from "./otp";
import { LoginRateLimitError } from "./login-rate-limit";

export async function handlePhoneVerification(request: Request, operation: "send" | "resend" | "verify") {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const input = await readOtpInput(request, operation === "verify");
    const data = operation === "verify" ? await verifyPhoneCode(input.phone, input.code!) : await sendPhoneCode(input.phone);
    return Response.json({ success: true, message: operation === "verify" ? "Numero de telephone verifie." : "Code de verification pris en charge.", data }, { headers });
  } catch (error) {
    if (error instanceof OtpInputError) return Response.json(error.body, { status: error.status, headers });
    if (error instanceof InvalidOtpError) return Response.json({ success: false, message: "Code invalide ou expire." }, { status: 422, headers });
    if (error instanceof LoginRateLimitError) return Response.json({ success: false, message: "Trop de tentatives. Reessayez plus tard." }, {
      status: 429, headers: { ...headers, "Retry-After": String(error.retryAfter) },
    });
    console.error("Phone verification service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
