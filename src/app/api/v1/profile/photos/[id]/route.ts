import { handlePhotoMutation } from "@/server/photo-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  return handlePhotoMutation(request, "delete", (await context.params).id);
}
