/** Explicit user-facing validation error whose message is safe to display in the UI. */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}
