import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME,
  CLAUDE_SESSION_QUOTA_DIR_NAME,
} from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { createSessionQuotaStore } from "./quota-session-store.ts";

const tempDirs: string[] = [];

function makeStateDir(): { readonly stateDir: string; readonly quotaDir: string; readonly byPidDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), "orca-session-quota-store-"));
  tempDirs.push(stateDir);
  const quotaDir = join(stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
  const byPidDir = join(quotaDir, CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME);
  mkdirSync(byPidDir, { recursive: true, mode: 0o700 });
  return { stateDir, quotaDir, byPidDir };
}

function writeJson(filePath: string, data: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(data)}\n`, { encoding: "utf8", mode: 0o600 });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reads valid session quota record and rejects path traversal, extra fields, and privacy leaks", async () => {
  const { stateDir, quotaDir } = makeStateDir();
  const store = createSessionQuotaStore({ stateDir, extraHomePrefixes: ["/custom/private"] });

  writeJson(join(quotaDir, "sess-ok.json"), {
    schemaVersion: 1,
    sessionId: "sess-ok",
    receivedAt: "2026-12-20T05:00:00.000Z",
    fiveHour: { status: "measured", usedPct: 35, resetsAt: "2026-12-20T08:00:00.000Z" },
    sevenDay: { status: "not_reported" },
  });
  expect(await store.readBySessionId("sess-ok")).toMatchObject({
    sessionId: "sess-ok",
    fiveHour: { status: "measured", usedPct: 35 },
    sevenDay: { status: "not_reported" },
  });
  expect(await store.readBySessionId("../sess-ok")).toBeNull();

  writeJson(join(quotaDir, "sess-email.json"), {
    schemaVersion: 1,
    sessionId: "sess-email",
    receivedAt: "2026-12-20T05:00:00.000Z",
    fiveHour: { status: "not_reported" },
    sevenDay: { status: "not_reported" },
    account: "user@example.com",
  });
  expect(await store.readBySessionId("sess-email")).toBeNull();

  writeJson(join(quotaDir, "sess-home.json"), {
    schemaVersion: 1,
    sessionId: "sess-home",
    receivedAt: "2026-12-20T05:00:00.000Z",
    fiveHour: { status: "measured", usedPct: 10, resetsAt: null, cwd: "/Users/alice/project" },
    sevenDay: { status: "not_reported" },
  });
  expect(await store.readBySessionId("sess-home")).toBeNull();
});

it("filters stale updatedAt and Linux procStartTicks mismatches, preferring non-shell latest index", async () => {
  const { stateDir, byPidDir } = makeStateDir();
  const store = createSessionQuotaStore({ stateDir });
  const createdMs = Date.parse("2026-12-20T05:00:00.000Z");
  const put = (pid: number, sessionId: string, offsetMs: number, procStartTicks: number | null): void => {
    writeJson(join(byPidDir, `${String(pid)}.json`), {
      schemaVersion: 1, pid, sessionId, updatedAt: new Date(createdMs + offsetMs).toISOString(), procStartTicks,
    });
  };
  put(101, "sess-stale", -10_000, null);
  put(102, "sess-reused", 10_000, 111);
  put(103, "sess-shell", 30_000, null);
  put(104, "sess-claude-old", 15_000, 222);
  put(105, "sess-claude-new", 20_000, 333);

  const winner = await store.findSessionIdByProcessNodes({
    terminalCreatedMs: createdMs,
    nodes: [
      { pid: 101, ppid: 1, startTimeTicks: null, comm: "claude" },
      { pid: 102, ppid: 1, startTimeTicks: 999, comm: "claude" },
      { pid: 103, ppid: 1, startTimeTicks: null, comm: "-zsh" },
      { pid: 104, ppid: 103, startTimeTicks: 222, comm: "claude" },
      { pid: 105, ppid: 103, startTimeTicks: 333, comm: "claude" },
    ],
  });
  expect(winner).toBe("sess-claude-new");
});

it("ignores a lone by-pid index written before the terminal was created, since the pid may have been reused", async () => {
  const { stateDir, byPidDir } = makeStateDir();
  const store = createSessionQuotaStore({ stateDir });
  const terminalCreatedMs = Date.parse("2026-12-20T05:00:00.000Z");
  const lookUpWithIndexWrittenAt = (updatedAtMs: number): Promise<string | null> => {
    writeJson(join(byPidDir, "201.json"), {
      schemaVersion: 1, pid: 201, sessionId: "sess-only", updatedAt: new Date(updatedAtMs).toISOString(), procStartTicks: null,
    });
    return store.findSessionIdByProcessNodes({ terminalCreatedMs, nodes: [{ pid: 201, ppid: 1, startTimeTicks: null, comm: "claude" }] });
  };

  expect(await lookUpWithIndexWrittenAt(terminalCreatedMs - 60_000)).toBeNull();
  expect(await lookUpWithIndexWrittenAt(terminalCreatedMs + 1_000)).toBe("sess-only");
});
