import { parseRegistrationInput, RegistrationInputError } from "@/server/auth/register-input";
import { registerAccount } from "@/server/auth/register";
import { LoginRateLimitError } from "@/server/auth/login-rate-limit";
import { PasswordCapacityError } from "@/server/auth/password";
import { RegistrationPhotoCapacityError, RegistrationPhotoError } from "@/server/registration-photos";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
let activeRequests = 0;

export async function POST(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  if (activeRequests >= 2) return Response.json({ success: false, message: "Reessayez plus tard." }, { status: 429, headers: { ...headers, "Retry-After": "1" } });
  activeRequests++;
  try {
    const input = await parseRegistrationInput(request);
    return Response.json({ success: true, message: "Inscription r\u00e9ussie", data: await registerAccount(input) }, { status: 201, headers });
  } catch (error) {
    if (error instanceof RegistrationInputError) return Response.json(error.body, { status: error.status, headers });
    if (error instanceof RegistrationPhotoError) return Response.json({
      message: "Les donn\u00e9es fournies sont invalides.", errors: { photos: ["Images invalides ou trop volumineuses."] },
    }, { status: 422, headers });
    if (error instanceof LoginRateLimitError || error instanceof PasswordCapacityError || error instanceof RegistrationPhotoCapacityError) {
      return Response.json({ success: false, message: "Trop de tentatives. Reessayez plus tard." }, {
        status: 429, headers: { ...headers, "Retry-After": String(error instanceof LoginRateLimitError ? error.retryAfter : 1) },
      });
    }
    console.error("Registration service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  } finally {
    activeRequests--;
  }
}
