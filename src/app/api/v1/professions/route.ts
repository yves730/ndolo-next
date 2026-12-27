import { listProfessions } from "@/server/professions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const headers = { "Cache-Control": "no-store" };

  try {
    return Response.json({ data: await listProfessions() }, { headers });
  } catch {
    console.error("Professions reference data unavailable");
    return Response.json(
      { message: "Service temporarily unavailable" },
      { status: 503, headers },
    );
  }
}
