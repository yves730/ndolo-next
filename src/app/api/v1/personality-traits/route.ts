import { listPersonalityTraits } from "@/server/public-references";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    return Response.json({ success: true, data: await listPersonalityTraits() }, { headers });
  } catch {
    console.error("Personality traits reference data unavailable");
    return Response.json(
      { success: false, message: "Service temporarily unavailable" },
      { status: 503, headers },
    );
  }
}
