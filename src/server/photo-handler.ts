import "server-only";
import { verifyDatabaseSanctumPersonalToken } from "./auth/sanctum-database";
import { UnauthenticatedError } from "./auth/authenticated";
import { ProfileNotConfiguredError } from "./profile";
import { mutateOwnPhotos, type PhotoChange } from "./profile-photos";
import { parsePhotoUpload, parsePhotoOrder, parsePhotoId, PhotoMutationError } from "./photo-input";
import { RegistrationPhotoCapacityError, RegistrationPhotoError } from "./registration-photos";

let activeUploads = 0;

export async function handlePhotoMutation(request: Request, kind: PhotoChange["kind"], id?: string) {
  const headers = { "Cache-Control": "private, no-store" };
  const unauthorized = () => Response.json({ message: "Unauthenticated." }, { status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" } });
  const credential = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!credential) return unauthorized();
  if (kind === "upload" && activeUploads >= 2) return Response.json({ success: false, message: "Reessayez plus tard." }, { status: 429, headers: { ...headers, "Retry-After": "1" } });
  if (kind === "upload") activeUploads++;
  try {
    // Refuse invalid credentials before buffering/inspecting uploaded image bytes; revalidate under the write lock later.
    if (!await verifyDatabaseSanctumPersonalToken(credential)) return unauthorized();
    const change: PhotoChange = kind === "upload" ? { kind, photos: await parsePhotoUpload(request) }
      : kind === "reorder" ? { kind, photoIds: await parsePhotoOrder(request) }
        : { kind, id: parsePhotoId(id ?? "") };
    return Response.json({ success: true, message: "Photos mises \u00e0 jour avec succ\u00e8s", data: await mutateOwnPhotos(credential, change) }, { headers });
  } catch (error) {
    if (error instanceof UnauthenticatedError) return unauthorized();
    if (error instanceof PhotoMutationError) return Response.json(error.body, { status: error.status, headers });
    if (error instanceof ProfileNotConfiguredError) return Response.json({ success: false, message: "Profil non configur\u00e9" }, { status: 404, headers });
    if (error instanceof RegistrationPhotoError) return Response.json({ message: "Images invalides.", errors: { photos: ["Images invalides."] } }, { status: 422, headers });
    if (error instanceof RegistrationPhotoCapacityError) return Response.json({ success: false, message: "Reessayez plus tard." }, { status: 429, headers: { ...headers, "Retry-After": "1" } });
    console.error("Photo mutation service unavailable");
    return Response.json({ success: false, message: "Service temporarily unavailable" }, { status: 503, headers });
  } finally { if (kind === "upload") activeUploads--; }
}
