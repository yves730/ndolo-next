import { handlePhotoMutation } from "@/server/photo-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = (request: Request) => handlePhotoMutation(request, "upload");
