/**
 * Resolve with `fallback` when `work` does not settle within `timeoutMs`.
 *
 * The underlying promise is not cancelled (Node has no cancellation for a
 * Prisma query); callers must handle a late resolution themselves. The timer is
 * unref'd so a pending deadline never keeps the process alive.
 */
export function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  fallback: T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    clearTimeout(timer);
  });
}
