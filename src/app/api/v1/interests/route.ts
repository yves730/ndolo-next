import { listInterests } from "@/server/public-references";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    return Response.json({ success: true, data: listInterests() }, { headers });
  } catch {
    console.error("Interests reference data unavailable");
    return Response.json(
      { success: false, message: "Service temporarily unavailable" },
      { status: 503, headers },
    );
  }
}
