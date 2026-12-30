export class MessagingError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly body: { success: false; message: string; errors?: Record<string, string[]> },
  ) {
    super(body.message);
  }
}
