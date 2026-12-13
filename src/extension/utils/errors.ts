/** Thrown when a request is aborted */
export class RequestCancelledError extends Error {
  // Declared here because the extension's ES2021 lib has no ErrorOptions/`cause`.
  constructor(readonly cause: unknown) {
    super('Request cancelled');
    this.name = 'RequestCancelledError';
  }
}

/** Expose diagnostic primitives only; transport errors can reference agents,
 * proxy credentials, private TLS keys, sockets and Axios request configuration.
 * Never pass the original object, its cause, or its stack into collection code.
 */
export const toScriptNetworkError = (error: unknown, message: string): Error & { code?: string } => {
  const safe: Error & { code?: string } = new Error(message);
  if (error instanceof Error) {
    safe.name = error.name;
    const { code } = error as Error & { code?: unknown };
    if (typeof code === 'string') {
      safe.code = code;
    }
  }

  return safe;
};
