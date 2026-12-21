import { expect, it } from "vitest";
import {
  areAllChangedFilesIgnored,
  checkMainAheadWatches,
  matchesGlobPattern,
} from "./work-group-main-ahead.ts";

const USED = "a".repeat(40);
const HEAD = "b".repeat(40);

const WATCH = {
  id: "w1",
  repoDir: "/work/w1-repo",
  deployedDir: "/work/w1-deployed",
  remote: "origin",
  branch: "main",
  ignorePatterns: ["docs/**", "*.md"],
};

it("matchesGlobPattern and areAllChangedFilesIgnored handle globstar boundaries safely", () => {
  expect(matchesGlobPattern("src/index.ts", "src/*.ts")).toBe(true);
  expect(matchesGlobPattern("src/a/index.ts", "src/*.ts")).toBe(false);
  expect(matchesGlobPattern("file1.txt", "file?.txt")).toBe(true);
  expect(matchesGlobPattern("file/.txt", "file?.txt")).toBe(false);
  expect(matchesGlobPattern("a/b.ts", "a/**/b.ts")).toBe(true);
  expect(matchesGlobPattern("a/x/y/b.ts", "a/**/b.ts")).toBe(true);
  expect(matchesGlobPattern("ax/b.ts", "a/**/b.ts")).toBe(false);
  expect(matchesGlobPattern("b.ts", "**/b.ts")).toBe(true);
  expect(matchesGlobPattern("./docs/a.md", "docs/**")).toBe(true);
  expect(matchesGlobPattern("a".repeat(80), "a*a*a*a*a*a*a*a*b")).toBe(false);
  expect(areAllChangedFilesIgnored([], ["docs/**"])).toBe(true);
  expect(areAllChangedFilesIgnored(["a.ts"], [])).toBe(false);
});

it("checkMainAheadWatches skips when deployed HEAD is already ahead of remote branch", async () => {
  const notices = await checkMainAheadWatches({
    watches: [WATCH],
    seenHeadByWatchId: new Map(),
    runGit: (cwd, args) => {
      if (args.includes("rev-parse")) {
        return Promise.resolve({ ok: true, stdout: `${cwd === WATCH.deployedDir ? USED : HEAD}\n` });
      }
      if (args.includes("rev-list")) {
        return Promise.resolve({ ok: true, stdout: "0\n" });
      }
      return Promise.resolve({ ok: true, stdout: "" });
    },
  });
  expect(notices).toEqual([]);
});

it("checkMainAheadWatches uses three-dot diff so diverged deployed commits do not trigger false alerts", async () => {
  const diffArgsSeen: (readonly string[])[] = [];
  const seen = new Map<string, string>();
  const notices = await checkMainAheadWatches({
    watches: [WATCH],
    seenHeadByWatchId: seen,
    runGit: (cwd, args) => {
      if (args.includes("rev-parse")) {
        return Promise.resolve({ ok: true, stdout: `${cwd === WATCH.deployedDir ? USED : HEAD}\n` });
      }
      if (args.includes("rev-list")) {
        return Promise.resolve({ ok: true, stdout: "1\n" });
      }
      if (args.includes("diff")) {
        diffArgsSeen.push(args);
        const isThreeDot = args.includes(`${USED}...${HEAD}`);
        return Promise.resolve({ ok: true, stdout: isThreeDot ? "docs/notes.md\n" : "apps/server/src/diverged.ts\n" });
      }
      return Promise.resolve({ ok: true, stdout: "" });
    },
  });
  expect(diffArgsSeen).toEqual([["diff", "--name-only", `${USED}...${HEAD}`]]);
  expect(notices).toEqual([]);
  expect(seen.get(WATCH.id)).toBe(HEAD);
});
