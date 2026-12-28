import { readRegistrationPhoto } from "@/server/registration-photos";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ filename: string }> }) {
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  try {
    const { filename } = await context.params;
    const photo = await readRegistrationPhoto(filename);
    if (!photo) return new Response(null, { status: 404, headers });
    return new Response(new Uint8Array(photo), { headers: { ...headers, "Content-Type": "image/jpeg" } });
  } catch {
    return Response.json({ message: "Service temporarily unavailable" }, { status: 503, headers });
  }
}
