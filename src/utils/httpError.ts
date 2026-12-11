/**
 * Small helper for throwing HTTP-aware errors from services/controllers.
 * The global error middleware reads `statusCode`.
 */
export function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}
