const tails = new Map<string, Promise<void>>();

/**
 * Process-wide mutual exclusion per work group: everything that starts or restarts a terminal of one group
 * (role spawn and quota relaunch) runs strictly one after another; different groups run in parallel.
 */
export async function withGroupSpawnLock<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(groupId) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => turn);
  tails.set(groupId, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (tails.get(groupId) === tail) tails.delete(groupId);
  }
}
