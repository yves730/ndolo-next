import { handlePhotoMutation } from "@/server/photo-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function PUT(request: Request, context: { params: Promise<{ id: string }> }) {
  return handlePhotoMutation(request, "main", (await context.params).id);
}
