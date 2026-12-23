import { execFile } from "node:child_process";
import { z } from "zod";
import { createStoreHarness, draftOf, place, type HarnessOptions } from "./artifact-store-test-fixture.ts";

const DOOMED_TITLE = "Doomed";
const DOOMED_BODY = "Written by the process that gets killed.";
const DEATH_POINTS = ["before-record", "after-expired-mark", "after-deleted-mark"] as const;
type DeathPoint = (typeof DEATH_POINTS)[number];

/** Same content every time, so that placing it again after the kill is a retry of the same upload. */
export function doomedDraft(): ReturnType<typeof draftOf> {
  return draftOf([DOOMED_BODY], { title: DOOMED_TITLE });
}

function dieNow(): never {
  process.kill(process.pid, "SIGKILL");
  throw new Error("still alive after SIGKILL");
}

const WRAPS: Readonly<Record<DeathPoint, HarnessOptions["wrap"]>> = {
  "before-record": () => ({ insert: dieNow }),
  "after-expired-mark": (repo) => ({ markCleared: (id, cleared) => { repo.markCleared(id, cleared); return dieNow(); } }),
  "after-deleted-mark": (repo) => ({ markCleared: (id, cleared) => { repo.markCleared(id, cleared); return dieNow(); } }),
};

/** Runs in the child: works on the given folder and database until the chosen point kills the process. */
async function runUntilKilled(point: DeathPoint, workDir: string, targetId: string): Promise<void> {
  const wrap = WRAPS[point];
  const { store, advanceDays } = await createStoreHarness({ workDir, ...(wrap === undefined ? {} : { wrap }) });
  if (point === "before-record") await place(store, doomedDraft());
  if (point === "after-deleted-mark") await store.remove(targetId);
  if (point === "after-expired-mark") {
    advanceDays(31);
    await store.clearExpired();
  }
}

/** Starts a real process that kills itself at `point`; resolves to the signal that ended it and what it printed. */
export function runKilledProcess(point: DeathPoint, workDir: string, targetId = ""): Promise<{ readonly signal: string | null; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [import.meta.filename, point, workDir, targetId], { encoding: "utf8" }, (error, ...output) => {
      resolve({ signal: error?.signal ?? null, stderr: output[1] });
    });
  });
}

if (import.meta.main) {
  const [point, workDir, targetId] = z.tuple([z.enum(DEATH_POINTS), z.string().min(1), z.string()]).parse(process.argv.slice(2));
  await runUntilKilled(point, workDir, targetId);
}
