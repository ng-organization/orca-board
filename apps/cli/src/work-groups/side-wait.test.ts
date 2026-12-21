import { expect, it } from "vitest";
import {
  DEFAULT_SIDE_CONCLUSION_MARKER,
  isSideConclusionComplete,
  waitForSideConclusion,
  type SideConclusionFileStat,
  type SideTerminalProbeState,
} from "./side-wait.ts";

interface VirtualFile {
  stat: SideConclusionFileStat | null;
  content: string | null;
}

function createClock(startMs = 1_000): {
  now: () => number;
  sleeps: number[];
  sleep: (ms: number) => Promise<void>;
} {
  let current = startMs;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleeps,
    sleep: (ms: number) => {
      sleeps.push(ms);
      current += ms;
      return Promise.resolve();
    },
  };
}

it("isSideConclusionComplete returns false when file is missing, is a directory, or is older than sinceMs", async () => {
  const missing = await isSideConclusionComplete({
    filePath: "/virtual/missing.md",
    sinceMs: 1_000,
    statFile: () => Promise.resolve(null),
    readFile: () => Promise.resolve("TITLE\nREVIEW-DONE\n"),
  });
  expect(missing).toEqual({ complete: false });

  const dir = await isSideConclusionComplete({
    filePath: "/virtual/dir",
    sinceMs: 1_000,
    statFile: () => Promise.resolve({ isFile: false, mtimeMs: 2_000 }),
    readFile: () => Promise.resolve("TITLE\nREVIEW-DONE\n"),
  });
  expect(dir).toEqual({ complete: false });

  const stale = await isSideConclusionComplete({
    filePath: "/virtual/old.md",
    sinceMs: 2_000,
    statFile: () => Promise.resolve({ isFile: true, mtimeMs: 1_999 }),
    readFile: () => Promise.resolve("TITLE\nREVIEW-DONE\n"),
  });
  expect(stale).toEqual({ complete: false });
});

it("isSideConclusionComplete returns false when the last non-empty line does not strictly match marker", async () => {
  const cases = [
    "Title\n\nStill writing...",
    "Title\nREVIEW-DONE trailing text\n",
    "Title\nREVIEW-DONE\nextra paragraph\n",
    "   \n\t\n",
  ];
  for (const content of cases) {
    const res = await isSideConclusionComplete({
      filePath: "/virtual/half.md",
      sinceMs: 1_000,
      statFile: () => Promise.resolve({ isFile: true, mtimeMs: 1_000 }),
      readFile: () => Promise.resolve(content),
    });
    expect(res).toEqual({ complete: false });
  }
});

it("isSideConclusionComplete returns trimmed firstLine when mtimeMs >= sinceMs and marker matches", async () => {
  const res = await isSideConclusionComplete({
    filePath: "/virtual/done.md",
    sinceMs: 1_000,
    statFile: () => Promise.resolve({ isFile: true, mtimeMs: 1_000 }),
    readFile: () =>
      Promise.resolve("\r\n  # Conclusion Title  \r\n\r\nBody\r\n  REVIEW-DONE  \r\n\r\n"),
  });
  expect(res).toEqual({
    complete: true,
    firstLine: "# Conclusion Title",
    mtimeMs: 1_000,
  });
});

it("isSideConclusionComplete supports custom marker and marker-only files", async () => {
  const res = await isSideConclusionComplete({
    filePath: "/virtual/custom.md",
    sinceMs: 500,
    marker: "CUSTOM-END",
    statFile: () => Promise.resolve({ isFile: true, mtimeMs: 600 }),
    readFile: () => Promise.resolve("\nCUSTOM-END\n"),
  });
  expect(res).toEqual({ complete: true, firstLine: "", mtimeMs: 600 });
});

it("waitForSideConclusion polls until file updates past sinceMs with end marker", async () => {
  const clock = createClock(10_000);
  const vf: VirtualFile = {
    stat: { isFile: true, mtimeMs: 9_000 },
    content: "Old title\nREVIEW-DONE\n",
  };

  const result = await waitForSideConclusion({
    filePath: "/virtual/review.md",
    timeoutMs: 2_500,
    pollMs: 1_000,
    now: clock.now,
    sleep: (ms) => {
      if (clock.sleeps.length === 1) {
        vf.stat = { isFile: true, mtimeMs: 11_500 };
        vf.content = "New title\n\nBody\nREVIEW-DONE\n";
      }
      return clock.sleep(ms);
    },
    statFile: () => Promise.resolve(vf.stat),
    readFile: () => Promise.resolve(vf.content),
  });

  expect(result).toEqual({
    status: "completed",
    filePath: "/virtual/review.md",
    marker: DEFAULT_SIDE_CONCLUSION_MARKER,
    firstLine: "New title",
    elapsedMs: 2_000,
  });
  expect(clock.sleeps).toEqual([1_000, 1_000]);
});

it("waitForSideConclusion returns timeout and clamps final sleep to remainingMs", async () => {
  const clock = createClock(5_000);
  const result = await waitForSideConclusion({
    filePath: "/virtual/never.md",
    timeoutMs: 2_300,
    pollMs: 1_000,
    now: clock.now,
    sleep: clock.sleep,
    statFile: () => Promise.resolve(null),
    readFile: () => Promise.resolve(null),
  });

  expect(result).toEqual({
    status: "timeout",
    reason: "timeout",
    filePath: "/virtual/never.md",
    marker: DEFAULT_SIDE_CONCLUSION_MARKER,
    elapsedMs: 2_300,
  });
  expect(clock.sleeps).toEqual([1_000, 1_000, 300]);
});

it("waitForSideConclusion rechecks file once when terminal stops and reports stopped_incomplete", async () => {
  const clock = createClock(1_000);
  let statCalls = 0;
  const result = await waitForSideConclusion({
    filePath: "/virtual/half.md",
    sinceMs: 500,
    timeoutMs: 10_000,
    pollMs: 1_000,
    now: clock.now,
    sleep: clock.sleep,
    probeTerminal: () => Promise.resolve<SideTerminalProbeState>("stopped"),
    statFile: () => {
      statCalls += 1;
      return Promise.resolve({ isFile: true, mtimeMs: 900 });
    },
    readFile: () => Promise.resolve("Half title\nno marker"),
  });

  expect(statCalls).toBe(2);
  expect(clock.sleeps).toEqual([]);
  expect(result).toEqual({
    status: "stopped_incomplete",
    reason: "stopped_incomplete",
    filePath: "/virtual/half.md",
    marker: DEFAULT_SIDE_CONCLUSION_MARKER,
    elapsedMs: 0,
  });
});

it("waitForSideConclusion completes if file finishes before terminal-stopped recheck", async () => {
  const clock = createClock(1_000);
  let reads = 0;
  const result = await waitForSideConclusion({
    filePath: "/virtual/race.md",
    sinceMs: 500,
    timeoutMs: 10_000,
    pollMs: 1_000,
    now: clock.now,
    sleep: clock.sleep,
    probeTerminal: () => Promise.resolve<SideTerminalProbeState>("stopped"),
    statFile: () => Promise.resolve({ isFile: true, mtimeMs: 1_000 }),
    readFile: () => {
      reads += 1;
      return Promise.resolve(
        reads === 1 ? "Title\nwriting" : "Title\nwriting\nREVIEW-DONE\n",
      );
    },
  });

  expect(reads).toBe(2);
  expect(result).toEqual({
    status: "completed",
    filePath: "/virtual/race.md",
    marker: DEFAULT_SIDE_CONCLUSION_MARKER,
    firstLine: "Title",
    elapsedMs: 0,
  });
});

it("waitForSideConclusion returns aborted immediately when probe signals abort", async () => {
  const clock = createClock(1_000);
  const result = await waitForSideConclusion({
    filePath: "/virtual/abort.md",
    timeoutMs: 10_000,
    pollMs: 1_000,
    now: clock.now,
    sleep: clock.sleep,
    probeTerminal: () => Promise.resolve<SideTerminalProbeState>("abort"),
    statFile: () => Promise.resolve(null),
    readFile: () => Promise.resolve(null),
  });

  expect(result).toEqual({
    status: "aborted",
    filePath: "/virtual/abort.md",
    marker: DEFAULT_SIDE_CONCLUSION_MARKER,
    elapsedMs: 0,
  });
});

it("waitForSideConclusion stops with read_failed on non-ENOENT fs errors like EACCES while ignoring ENOENT", async () => {
  const clock = createClock(1_000);
  const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });

  let attempts = 0;
  const failed = await waitForSideConclusion({
    filePath: "/virtual/secret.md",
    timeoutMs: 5_000,
    pollMs: 500,
    now: clock.now,
    sleep: clock.sleep,
    statFile: () => {
      attempts += 1;
      return Promise.reject(attempts === 1 ? enoent : eacces);
    },
    readFile: () => Promise.resolve(null),
  });

  expect(attempts).toBe(2);
  expect(failed).toEqual({
    status: "read_failed",
    reason: "read_failed",
    filePath: "/virtual/secret.md",
    marker: DEFAULT_SIDE_CONCLUSION_MARKER,
    fsErrorCode: "EACCES",
    elapsedMs: 500,
  });
});

it("waitForSideConclusion rechecks the file right before returning timeout and returns completed if finished during probe", async () => {
  let current = 1_000;
  let finished = false;
  const result = await waitForSideConclusion({
    filePath: "/virtual/late.md",
    sinceMs: 1_000,
    timeoutMs: 1_000,
    pollMs: 500,
    now: () => current,
    sleep: () => Promise.resolve(),
    probeTerminal: () => {
      current = 2_000;
      finished = true;
      return Promise.resolve<SideTerminalProbeState>("alive");
    },
    statFile: () => Promise.resolve({ isFile: true, mtimeMs: current }),
    readFile: () => Promise.resolve(finished ? "Late title\n\nREVIEW-DONE\n" : "Late title\nhalf"),
  });

  expect(result).toEqual({
    status: "completed",
    filePath: "/virtual/late.md",
    marker: DEFAULT_SIDE_CONCLUSION_MARKER,
    firstLine: "Late title",
    elapsedMs: 1_000,
  });
});
