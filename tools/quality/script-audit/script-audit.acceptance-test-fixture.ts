import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { runScriptAudit } from "../audit-scripts.ts";
import type { IssueLookupOutcome } from "../stopgap-github.ts";

export interface AuditParams {
  readonly weekly: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly now: Date;
  readonly lookupIssue: (issueNumber: number) => Promise<IssueLookupOutcome>;
}

export interface AuditResult {
  readonly exitCode: number;
  readonly output: string;
}

export const runAudit: (params: AuditParams) => Promise<AuditResult> = runScriptAudit;

const DAY_MS = 24 * 60 * 60 * 1000;
const START_MS = Date.parse("2026-12-01T08:00:00.000Z");

export function day(days: number, offsetMs = 0): Date {
  return new Date(START_MS + days * DAY_MS + offsetMs);
}

export function sg(suffix: string): string {
  return ["STOP", "GAP", suffix].join("");
}

export function script(...body: readonly string[]): string {
  return `${["#!/usr/bin/env bash", ...body].join("\n")}\n`;
}

export function markedScript(issueNumber: number, ...body: readonly string[]): string {
  return script(`# ${sg(`(#${String(issueNumber)})`)}`, ...body);
}

export function linesAbout(output: string, path: string): readonly string[] {
  return output.split("\n").filter((line) => line.includes(path));
}

export interface AuditSandbox {
  readonly root: string;
  readonly homeDir: string;
  readonly configFile: string;
  readonly stateDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly queriedIssues: number[];
  readonly write: (path: string, content: string) => Promise<void>;
  readonly configure: (...lines: readonly string[]) => Promise<void>;
  readonly run: (options?: {
    readonly weekly?: boolean;
    readonly now?: Date;
    readonly issues?: Readonly<Record<number, IssueLookupOutcome>>;
    readonly env?: Readonly<Record<string, string>>;
  }) => Promise<AuditResult>;
  readonly cleanup: () => Promise<void>;
}

export async function createAuditSandbox(): Promise<AuditSandbox> {
  const root = await mkdtemp(join(tmpdir(), "orca-script-audit-"));
  const homeDir = join(root, "home");
  const env = {
    HOME: homeDir,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_DATA_HOME: join(root, "xdg-data"),
  };
  const configFile = join(env.XDG_CONFIG_HOME, "orca-board/script-audit.toml");
  const queriedIssues: number[] = [];
  await mkdir(join(homeDir, "scripts"), { recursive: true });
  const writeAt = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  return {
    root,
    homeDir,
    configFile,
    stateDir: join(env.XDG_STATE_HOME, "orca-board"),
    env,
    queriedIssues,
    write: (path, content) => writeAt(join(homeDir, path), content),
    configure: (...lines) => writeAt(configFile, `${lines.join("\n")}\n`),
    run: (options = {}) =>
      runAudit({
        weekly: options.weekly ?? false,
        env: options.env ?? env,
        homeDir,
        now: options.now ?? day(0),
        lookupIssue: (issueNumber) => {
          queriedIssues.push(issueNumber);
          return Promise.resolve(options.issues?.[issueNumber] ?? { kind: "open", title: "没关的单" });
        },
      }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export interface FileSnapshot {
  readonly path: string;
  readonly mode: number;
  readonly inode: number;
  readonly modifiedMs: number;
  readonly content: string;
}

export async function snapshot(dir: string): Promise<readonly FileSnapshot[]> {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
  return Promise.all(
    files.map(async (file) => {
      const info = await stat(file);
      return {
        path: relative(dir, file),
        mode: info.mode & 0o777,
        inode: info.ino,
        modifiedMs: info.mtimeMs,
        content: await readFile(file, "utf8"),
      };
    }),
  );
}
