import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { HOME_ENV, XDG_CONFIG_HOME_ENV } from "@orca-board/host-runtime";
import type { PracticeWorkspaces } from "./types.ts";

const execFileAsync = promisify(execFile);

const PRACTICE_REPO_NAME = "snack-calc";
const PRACTICE_WORKTREE_NAME = "snack-calc-wt";
const PRACTICE_OUTSIDE_NAME = "scratch-notes";
const PRACTICE_WORKTREE_BRANCH = "feature/discount";

const SYNTHETIC_GIT_NAME = "Practice Bot";
const SYNTHETIC_GIT_EMAIL = "practice@example.invalid";
const SYNTHETIC_GIT_DATE = "2026-01-01T00:00:00Z";

interface PracticeFixtureFile {
  readonly relativePath: string;
  readonly content: string;
}

const SNACK_CALC_README = [
  "# Snack Calc (Practice Mini-Program)",
  "",
  "Synthetic practice repository generated for orca-board acceptance.",
  "Contains no real data, paths, or credentials.",
  "",
  "Run tests with `node --test`.",
  "",
].join("\n");

const SNACK_CALC_TASKS = [
  "# Practice Tasks",
  "",
  "Scripted tasks used by the practice harness to exercise every agent status:",
  "1. Idle: start interactive session after folder trust, send no task.",
  "2. Working: run a harmless long-lived sleep command.",
  "3. Waiting (approval): request approval for a harmless command or folder trust.",
  "4. Waiting (answer): call the multiple-choice question tool and wait.",
  "5. Waiting (login): trigger a 401 authentication challenge on loopback stub.",
  "6. New reply: request a one-word reply and leave it unread.",
  "7. Error: trigger an immediate model/transport error.",
  "8. Unreported: disable status reporting via provider environment variable.",
  "9. Normal exit: exit cleanly with /exit (should disappear from board).",
  "10. Crash exit: terminate with SIGKILL (should stay as error for 24h).",
  "",
].join("\n");

const SNACK_CALC_SRC = [
  "export function splitSnackBill({ subtotalCents, tipPercent, people }) {",
  "  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) {",
  '    throw new RangeError("subtotalCents must be a non-negative integer");',
  "  }",
  "  if (!Number.isFinite(tipPercent) || tipPercent < 0) {",
  '    throw new RangeError("tipPercent must be non-negative");',
  "  }",
  "  if (!Number.isInteger(people) || people <= 0) {",
  '    throw new RangeError("people must be a positive integer");',
  "  }",
  "  const tipCents = Math.round((subtotalCents * tipPercent) / 100);",
  "  const totalCents = subtotalCents + tipCents;",
  "  const baseShare = Math.floor(totalCents / people);",
  "  const remainder = totalCents % people;",
  "  return { totalCents, tipCents, perPersonCents: baseShare, remainderCents: remainder };",
  "}",
  "",
].join("\n");

const SNACK_CALC_TEST = [
  'import assert from "node:assert/strict";',
  'import test from "node:test";',
  'import { splitSnackBill } from "../src/calc.mjs";',
  "",
  'test("splits bill evenly with tip", () => {',
  "  const result = splitSnackBill({ subtotalCents: 2000, tipPercent: 10, people: 2 });",
  "  assert.deepEqual(result, {",
  "    totalCents: 2200,",
  "    tipCents: 200,",
  "    perPersonCents: 1100,",
  "    remainderCents: 0,",
  "  });",
  "});",
  "",
  'test("tracks remainder cents cleanly", () => {',
  "  const result = splitSnackBill({ subtotalCents: 1000, tipPercent: 0, people: 3 });",
  "  assert.equal(result.perPersonCents, 333);",
  "  assert.equal(result.remainderCents, 1);",
  "});",
  "",
].join("\n");

export function buildSnackCalcFiles(): readonly PracticeFixtureFile[] {
  const pkgJson = `${JSON.stringify(
    {
      name: "snack-calc-practice",
      version: "0.1.0",
      private: true,
      type: "module",
      scripts: { test: "node --test" },
    },
    null,
    2,
  )}\n`;
  return [
    { relativePath: "package.json", content: pkgJson },
    { relativePath: "README.md", content: SNACK_CALC_README },
    { relativePath: "TASKS.md", content: SNACK_CALC_TASKS },
    { relativePath: "src/calc.mjs", content: SNACK_CALC_SRC },
    { relativePath: "test/calc.test.mjs", content: SNACK_CALC_TEST },
  ];
}

export function buildScratchNotesContent(): string {
  return [
    "Practice scratch folder outside any git repository.",
    "Agents started here should appear under project name: scratch-notes.",
    "",
  ].join("\n");
}

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  const home = process.env[HOME_ENV];
  const xdgConfigHome = process.env[XDG_CONFIG_HOME_ENV];
  await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: 10000,
    env: {
      PATH: process.env["PATH"] ?? "",
      ...(home !== undefined ? { [HOME_ENV]: home } : {}),
      ...(xdgConfigHome !== undefined ? { [XDG_CONFIG_HOME_ENV]: xdgConfigHome } : {}),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: SYNTHETIC_GIT_NAME,
      GIT_AUTHOR_EMAIL: SYNTHETIC_GIT_EMAIL,
      GIT_AUTHOR_DATE: SYNTHETIC_GIT_DATE,
      GIT_COMMITTER_NAME: SYNTHETIC_GIT_NAME,
      GIT_COMMITTER_EMAIL: SYNTHETIC_GIT_EMAIL,
      GIT_COMMITTER_DATE: SYNTHETIC_GIT_DATE,
    },
  });
}

async function writeFixtureFiles(
  repoDir: string,
  files: readonly PracticeFixtureFile[],
): Promise<void> {
  for (const file of files) {
    const fullPath = join(repoDir, file.relativePath);
    const parent = join(fullPath, "..");
    await mkdir(parent, { recursive: true });
    await writeFile(fullPath, file.content, "utf8");
  }
}

export interface CreatePracticeFixtureOptions {
  readonly rootDir: string;
  readonly runId?: string;
}

export async function createPracticeFixture(
  options: CreatePracticeFixtureOptions,
): Promise<PracticeWorkspaces> {
  const runId = options.runId ?? randomBytes(4).toString("hex");
  const runDir = join(options.rootDir, "runs", runId);
  const repoDir = join(runDir, PRACTICE_REPO_NAME);
  const worktreeDir = join(runDir, PRACTICE_WORKTREE_NAME);
  const outsideDir = join(runDir, PRACTICE_OUTSIDE_NAME);

  await mkdir(repoDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  await writeFixtureFiles(repoDir, buildSnackCalcFiles());
  await writeFile(join(outsideDir, "notes.txt"), buildScratchNotesContent(), "utf8");

  await runGit(repoDir, ["init", "-b", "main"]);
  await runGit(repoDir, ["config", "--local", "user.name", SYNTHETIC_GIT_NAME]);
  await runGit(repoDir, ["config", "--local", "user.email", SYNTHETIC_GIT_EMAIL]);
  await runGit(repoDir, ["add", "."]);
  await runGit(repoDir, [
    "commit",
    "--no-gpg-sign",
    "-m",
    "Initial practice mini-program",
  ]);
  await runGit(repoDir, [
    "worktree",
    "add",
    "-b",
    PRACTICE_WORKTREE_BRANCH,
    worktreeDir,
  ]);

  return {
    runId,
    runDir,
    repoDir,
    worktreeDir,
    outsideDir,
    repoProjectName: PRACTICE_REPO_NAME,
    outsideProjectName: PRACTICE_OUTSIDE_NAME,
  };
}
