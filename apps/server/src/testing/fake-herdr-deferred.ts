import { existsSync, renameSync, writeFileSync } from "node:fs";
import { afterAll, afterEach } from "vitest";
import {
  startFakeHerdrServer,
  writeDeferredFakeHcRelay,
  type FakeHerdrServerHandle,
  type FakeHerdrServerOptions,
} from "./fake-herdr-server.ts";

type DeferredServerOutcome =
  | { readonly ok: true; readonly handle: FakeHerdrServerHandle }
  | { readonly ok: false; readonly reason: string };

const deferredServers = new Map<string, Promise<DeferredServerOutcome>>();

function markDeferredPortFailed(dir: string, portFile: string): void {
  if (!existsSync(dir)) return;
  try {
    const tmp = `${portFile}.tmp`;
    writeFileSync(tmp, "-1\n", "utf8");
    renameSync(tmp, portFile);
  } catch (err: unknown) {
    if (!(err instanceof Error) || !("code" in err) || err.code !== "ENOENT") {
      throw err;
    }
  }
}

async function closeDeferredEntries(onlyRemovedDirs: boolean): Promise<void> {
  for (const [dir, pending] of [...deferredServers]) {
    if (onlyRemovedDirs && existsSync(dir)) continue;
    deferredServers.delete(dir);
    const outcome = await pending;
    if (outcome.ok) await outcome.handle.close();
  }
}

afterEach(() => closeDeferredEntries(true));
afterAll(() => closeDeferredEntries(false));

export function registerDeferredFakeHerdrServer(
  dir: string,
  filename: string,
  start: (portFile: string) => Promise<FakeHerdrServerHandle>,
): string {
  const previous = deferredServers.get(dir);
  const deferred = writeDeferredFakeHcRelay(dir, filename);
  const pending = (async (): Promise<DeferredServerOutcome> => {
    if (previous !== undefined) {
      const prevOutcome = await previous;
      if (prevOutcome.ok) await prevOutcome.handle.close();
    }
    try {
      const handle = await start(deferred.portFile);
      return { ok: true, handle };
    } catch (err: unknown) {
      markDeferredPortFailed(dir, deferred.portFile);
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`fake herdr-core (${filename}) failed to start: ${reason}\n`);
      return { ok: false, reason };
    }
  })();
  deferredServers.set(dir, pending);
  return deferred.bin;
}

export function startDeferredFakeHerdrServer(
  dir: string,
  filename: string,
  options: FakeHerdrServerOptions = {},
): string {
  return registerDeferredFakeHerdrServer(dir, filename, (portFile) => startFakeHerdrServer({
    ...options,
    portFile,
    unrefServer: true,
  }));
}
