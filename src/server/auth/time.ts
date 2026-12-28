import "server-only";

export function sqlAuthTime(now: Date): string {
  if (!Number.isFinite(now.getTime()) || now.getUTCFullYear() < 1000 || now.getUTCFullYear() > 9999) {
    throw new Error("Invalid authentication clock");
  }
  return `${now.toISOString().replace("T", " ").slice(0, -1)}000`;
}
