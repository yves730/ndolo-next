import "server-only";

export class MatchingError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409 | 422, public readonly body: Record<string, unknown>) {
    super(typeof body.message === "string" ? body.message : "Matching request failed");
  }
}
