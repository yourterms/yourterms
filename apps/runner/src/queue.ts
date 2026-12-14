/**
 * Work kept in turn per key: each `work` of a key starts once the key's work before it has
 * settled, whether that succeeded or failed, and its own result is returned.
 */
export function keyedQueue() {
  const latest = new Map<string, Promise<unknown>>();
  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (latest.get(key) ?? Promise.resolve()).then(work, work);
    latest.set(
      key,
      next.catch(() => {}),
    );
    return next;
  };
}
