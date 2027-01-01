/**
 * Describe a gRPC failure as a plain object. An Error loses its `message` when it is posted to a
 * webview, since only its own enumerable properties (`code`, `details`, `metadata`) are serialised.
 */
export const serializeGrpcError = (error: unknown): { message: string; [key: string]: unknown } => {
  if (error && typeof error === 'object') {
    return { ...error, message: String((error as Error).message ?? '') };
  }

  return { message: String(error ?? '') };
};
