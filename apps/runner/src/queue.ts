/**
 * Work kept in turn per key: each `work` of a key starts once the key's work before it has
 * settled, whether that succeeded or failed, and its own result is returned. A key is forgotten
 * once its last work settles, so the queue holds only the keys with work still to do.
 */
export function keyedQueue() {
  const latest = new Map<string, Promise<unknown>>();
  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (latest.get(key) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => {});
    latest.set(key, settled);
    void settled.then(() => {
      if (latest.get(key) === settled) latest.delete(key);
    });
    return next;
  };
}
