import { GET as readPhoto } from "../../storage/profile-photos/[filename]/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = readPhoto;
