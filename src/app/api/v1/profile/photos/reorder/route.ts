import { handlePhotoMutation } from "@/server/photo-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const PUT = (request: Request) => handlePhotoMutation(request, "reorder");
