/** herdr-core sends every subscriber a `heartbeat` this often; a board that hears nothing for long reconnects. */
const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * The fake herdr-core's periodic sender: it imitates what the real one does, nothing here waits for anything.
 * Returns the stop function; the timer never keeps the process alive on its own.
 */
export function startFakeHeartbeat(beat: () => void, intervalMs: number = HEARTBEAT_INTERVAL_MS): () => void {
  const timer = setInterval(beat, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); };
}
