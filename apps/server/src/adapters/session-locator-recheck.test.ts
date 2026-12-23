import { ConversationSessionIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { LocatedSession } from "../adapters/conversation-types.ts";
import type { LocalProcessProbe, LocalProcessStatus } from "./process-tree.ts";
import { recheckAgyCached, recheckClaudeCached } from "./session-locator-recheck.ts";

const S1 = ConversationSessionIdSchema.parse("sess-1");
const S2 = ConversationSessionIdSchema.parse("sess-2");

function makeProbe(overrides: {
  readonly files?: Readonly<Record<string, string>>;
  readonly existing?: readonly string[];
  readonly dirs?: Readonly<Record<string, readonly string[]>>;
  readonly inspect?: LocalProcessStatus;
}): LocalProcessProbe {
  const existingSet = new Set(overrides.existing ?? Object.keys(overrides.files ?? {}));
  return {
    listProcesses: () => Promise.resolve([]),
    listOpenFiles: () => Promise.resolve([]),
    readFileText: (path) => Promise.resolve(overrides.files?.[path] ?? null),
    fileExists: (path) => Promise.resolve(existingSet.has(path)),
    listDirEntries: (dir) => Promise.resolve(overrides.dirs?.[dir] ?? []),
    inspectLocalProcess: () => Promise.resolve(overrides.inspect ?? { alive: true, comm: "node", argv: ["node"] }),
  };
}

const claudeMeta = {
  provider: "claude_code" as const,
  matchedPid: 42,
  startTimeTicks: 100,
  sessionFilePath: "/virtual/claude/sessions/42.json",
  fallbackCwd: "/workspace/demo",
};
const claudeCached: LocatedSession = {
  provider: "claude_code",
  sessionId: S1,
  filePath: "/virtual/claude/projects/-workspace-demo/sess-1.jsonl",
  fullFilePath: null,
  fileExists: false,
};

it("recheckClaudeCached invalidates on dead, zombie, or bare shell PIDs even when session file remains", async () => {
  const files = { [claudeMeta.sessionFilePath]: JSON.stringify({ sessionId: S1, procStart: 100 }) };
  for (const status of [
    { alive: false, comm: null, argv: [] },
    { alive: false, comm: "claude", argv: [] },
    { alive: true, comm: "zsh", argv: ["-zsh"] },
  ] satisfies readonly LocalProcessStatus[]) {
    const res = await recheckClaudeCached({
      probe: makeProbe({ files, inspect: status }),
      claudeHomeDir: "/virtual/claude",
      meta: claudeMeta,
      cachedSession: claudeCached,
      options: { checkPidAlive: true, checkNewLocks: false },
    });
    expect(res).toEqual({ kind: "invalidated" });
  }
});

it("recheckClaudeCached handles unchanged, fileExists upgrade, session switch, and missing/corrupt file", async () => {
  const sameFile = { [claudeMeta.sessionFilePath]: JSON.stringify({ sessionId: S1, procStart: 100 }) };
  expect(
    await recheckClaudeCached({
      probe: makeProbe({ files: sameFile }),
      claudeHomeDir: "/virtual/claude", meta: claudeMeta, cachedSession: claudeCached,
      options: { checkPidAlive: true, checkNewLocks: false },
    }),
  ).toEqual({ kind: "unchanged" });

  expect(
    await recheckClaudeCached({
      probe: makeProbe({ files: sameFile, existing: [claudeCached.filePath] }),
      claudeHomeDir: "/virtual/claude", meta: claudeMeta, cachedSession: claudeCached,
      options: { checkPidAlive: false, checkNewLocks: false },
    }),
  ).toEqual({ kind: "located", session: { ...claudeCached, fileExists: true }, meta: claudeMeta });

  const switchedPath = "/virtual/claude/projects/-workspace-demo/sess-2.jsonl";
  expect(
    await recheckClaudeCached({
      probe: makeProbe({
        files: { [claudeMeta.sessionFilePath]: JSON.stringify({ sessionId: S2, procStart: 100 }) },
        existing: [switchedPath],
      }),
      claudeHomeDir: "/virtual/claude", meta: claudeMeta, cachedSession: claudeCached,
      options: { checkPidAlive: true, checkNewLocks: false },
    }),
  ).toMatchObject({ kind: "located", session: { sessionId: S2, filePath: switchedPath, fileExists: true } });

  expect(
    await recheckClaudeCached({
      probe: makeProbe({ files: { [claudeMeta.sessionFilePath]: "{bad" } }),
      claudeHomeDir: "/virtual/claude", meta: claudeMeta, cachedSession: claudeCached,
      options: { checkPidAlive: false, checkNewLocks: false },
    }),
  ).toEqual({ kind: "invalidated" });
});

it("recheckClaudeCached upgrades and switches cswap configDir sessions into shared projects dir", async () => {
  const cswapMeta = {
    ...claudeMeta,
    configDir: "/virtual/cswap-acct",
    sessionFilePath: "/virtual/cswap-acct/sessions/42.json",
  };
  const cswapFreshCached: LocatedSession = {
    ...claudeCached,
    filePath: "/virtual/cswap-acct/projects/-workspace-demo/sess-1.jsonl",
    fileExists: false,
  };
  const sharedFirstPath = "/virtual/claude/projects/-workspace-demo/sess-1.jsonl";
  const switchedPath = "/virtual/claude/projects/-workspace-demo/sess-2.jsonl";
  expect(
    await recheckClaudeCached({
      probe: makeProbe({
        files: { [cswapMeta.sessionFilePath]: JSON.stringify({ sessionId: S1, procStart: 100 }) },
        existing: [sharedFirstPath],
      }),
      claudeHomeDir: "/virtual/claude", meta: cswapMeta, cachedSession: cswapFreshCached,
      options: { checkPidAlive: false, checkNewLocks: false },
    }),
  ).toEqual({ kind: "located", session: { ...cswapFreshCached, filePath: sharedFirstPath, fileExists: true }, meta: cswapMeta });

  expect(
    await recheckClaudeCached({
      probe: makeProbe({
        files: { [cswapMeta.sessionFilePath]: JSON.stringify({ sessionId: S2, procStart: 100 }) },
        existing: [switchedPath],
      }),
      claudeHomeDir: "/virtual/claude", meta: cswapMeta, cachedSession: cswapFreshCached,
      options: { checkPidAlive: false, checkNewLocks: false },
    }),
  ).toMatchObject({ kind: "located", session: { sessionId: S2, filePath: switchedPath, fileExists: true } });
});

const agyMeta = {
  provider: "agy" as const,
  matchedPid: 77,
  lockPath: "/virtual/agy/presence/sess-1.lock",
  lockDir: "/virtual/agy/presence",
  knownLockNames: new Set(["sess-1.lock"]),
};
const agyCached: LocatedSession = {
  provider: "agy",
  sessionId: S1,
  filePath: "/virtual/agy/brain/sess-1/.system_generated/logs/transcript.jsonl",
  fullFilePath: "/virtual/agy/brain/sess-1/.system_generated/logs/transcript_full.jsonl",
  fileExists: false,
};

it("recheckAgyCached invalidates on stale lock with dead/zombie/shell PID, missing lock, or new lock when checkNewLocks is enabled", async () => {
  for (const status of [
    { alive: false, comm: null, argv: [] },
    { alive: false, comm: "agy", argv: [] },
    { alive: true, comm: "bash", argv: ["bash"] },
  ] satisfies readonly LocalProcessStatus[]) {
    expect(
      await recheckAgyCached({
        probe: makeProbe({ existing: [agyMeta.lockPath], dirs: { [agyMeta.lockDir]: ["sess-1.lock"] }, inspect: status }),
        meta: agyMeta, cachedSession: agyCached, options: { checkPidAlive: true, checkNewLocks: false },
      }),
    ).toEqual({ kind: "invalidated" });
  }

  expect(
    await recheckAgyCached({
      probe: makeProbe({ existing: [] }),
      meta: agyMeta, cachedSession: agyCached, options: { checkPidAlive: false, checkNewLocks: true },
    }),
  ).toEqual({ kind: "invalidated" });

  expect(
    await recheckAgyCached({
      probe: makeProbe({ existing: [agyMeta.lockPath], dirs: { [agyMeta.lockDir]: ["sess-1.lock", "sub.lock"] } }),
      meta: agyMeta, cachedSession: agyCached, options: { checkPidAlive: false, checkNewLocks: true },
    }),
  ).toEqual({ kind: "invalidated" });

  expect(
    await recheckAgyCached({
      probe: makeProbe({ existing: [agyMeta.lockPath], dirs: { [agyMeta.lockDir]: ["sess-1.lock", "sub.lock"] } }),
      meta: agyMeta, cachedSession: agyCached, options: { checkPidAlive: true, checkNewLocks: false },
    }),
  ).toEqual({ kind: "unchanged" });

  expect(
    await recheckAgyCached({
      probe: makeProbe({ existing: [agyMeta.lockPath, agyCached.filePath], dirs: { [agyMeta.lockDir]: ["sess-1.lock"] } }),
      meta: agyMeta, cachedSession: agyCached, options: { checkPidAlive: false, checkNewLocks: true },
    }),
  ).toEqual({ kind: "located", session: { ...agyCached, fileExists: true }, meta: agyMeta });
});
