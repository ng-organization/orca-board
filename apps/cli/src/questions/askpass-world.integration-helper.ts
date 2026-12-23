import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { startFakeAskpassBackend, type FakeAskpassBackend } from "./fake-askpass-backend.integration-helper.ts";

export interface AskpassWorld {
  readonly root: string;
  readonly socketPath: string;
  readonly backend: FakeAskpassBackend;
}

const cleanups: Array<() => Promise<void>> = [];

export async function disposeAskpassWorlds(): Promise<void> {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
}

/** A fake backend that approves every claim, for tests that call the functions in this process. */
export async function createAskpassWorld(password: string): Promise<AskpassWorld> {
  const root = await realpath(await mkdtemp(join(process.env["ORCA_SHORT_SOCKET_DIR"] ?? "/tmp", "oh-")));
  const socketPath = join(root, "askpass", "askpass.sock");
  const backend = await startFakeAskpassBackend({ socketPath, decide: () => ({ kind: "approve", password }) });
  cleanups.push(async () => {
    await backend.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, socketPath, backend };
}
