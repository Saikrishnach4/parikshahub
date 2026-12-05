// Error types that decide what a queue consumer does with a failed message.

/** Retrying will never help (for example, a corrupt file). Goes straight to the DLQ. */
export class PermanentError extends Error {
  constructor(message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'PermanentError';
  }
}

/** The message has a newer shape than this build understands. It is parked, not dropped. */
export class UnsupportedVersionError extends Error {
  constructor(readonly type: string, readonly version: number, readonly supported: number) {
    super(`${type} v${version} is newer than supported v${supported}`);
    this.name = 'UnsupportedVersionError';
  }
}

/** An HTTP error with a status code, thrown from route handlers. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code = 'error') {
    super(message);
    this.name = 'HttpError';
  }
}
