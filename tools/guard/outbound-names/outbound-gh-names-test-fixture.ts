// gh 发送检查「标签名、文件名」验收测试共用夹具：假密钥、假私人词、自造原话各做成合法的名字，
// 临时目录里摆好名字脏、内容干净等几种文件。内容全是编的；真 gh 一律用假的顶替，不联网、不真发。
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkGhInvocation, runGhWrapper, type GuardDeps, type GuardResult } from "../../check-outbound-github.ts";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import {
  CLEAN_TEXTS,
  QUOTE,
  plantOwnerQuoteHome,
  type OwnerQuoteHome,
} from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { createOutboundGhFixture, type OutboundGhFixture } from "../outbound-github/outbound-gh-test-fixture.ts";

export type DirtyKind = "密钥" | "私人词" | "原话";
export const DIRTY_KINDS: readonly DirtyKind[] = ["密钥", "私人词", "原话"];

/** 三类不该发出去的内容，都不含空格和斜杠，能直接当标签名、文件名。 */
export const DIRTY: Readonly<Record<DirtyKind, string>> = {
  密钥: buildFakeGitHubToken(),
  私人词: "fake-host-alpha-88",
  原话: QUOTE.ghBody,
};

/** 名字脏时文件内容里放的另一类内容（名字、内容各命中一类）。 */
const OTHER_KIND: Readonly<Record<DirtyKind, DirtyKind>> = { 密钥: "私人词", 私人词: "原话", 原话: "密钥" };

/** 名字干净、内容干净的文件。 */
export const CLEAN_FILES = { txt: "app.txt", md: "notes.md", png: "shot.png" } as const;

/** 名字干净、内容干净，但放在名字带私人词的目录里。 */
export const FILES_IN_DIRTY_DIR = { txt: `${DIRTY.私人词}/app.txt`, png: `${DIRTY.私人词}/shot.png` } as const;

/** 名字脏、内容干净的文件（相对临时目录）。 */
export function dirtyNamed(kind: DirtyKind, ext: "txt" | "png" | "md" = "txt"): string {
  return `./${DIRTY[kind]}.${ext}`;
}

/** 名字脏、内容也命中另一类的文件（相对临时目录）。 */
export function dirtyNamedAndFilled(kind: DirtyKind): string {
  return `filled/${DIRTY[kind]}.txt`;
}

/** 名字脏、根本不存在的文件（相对临时目录）。 */
export function dirtyNamedMissing(kind: DirtyKind): string {
  return `missing/${DIRTY[kind]}.txt`;
}

const FRAGMENT_LENGTH = 10;

function fragmentsOf(text: string): readonly string[] {
  const fragments: string[] = [];
  for (let end = FRAGMENT_LENGTH; end <= text.length; end += 1) {
    fragments.push(text.slice(end - FRAGMENT_LENGTH, end));
  }
  return fragments;
}

/** 输出里露出了哪几类内容：其中任意连续 10 个字都算露出。 */
export function leakedKinds(output: string): readonly DirtyKind[] {
  return DIRTY_KINDS.filter((kind) => fragmentsOf(DIRTY[kind]).some((fragment) => output.includes(fragment)));
}

interface WrapperRun {
  readonly exitCode: number;
  readonly stderr: string;
  /** 假的真 gh 每次收到的参数。 */
  readonly realGhCalls: readonly (readonly string[])[];
}

export interface GhNamesFixture {
  readonly base: OutboundGhFixture;
  readonly home: OwnerQuoteHome;
  readonly check: (args: readonly string[], stdinText?: string) => Promise<GuardResult>;
  /** 走完整个替身流程，真 gh 换成只记参数的假函数，不起进程。 */
  readonly runWrapper: (args: readonly string[]) => Promise<WrapperRun>;
}

async function plantFiles(root: string): Promise<void> {
  const clean = CLEAN_TEXTS[0];
  const files: ReadonlyArray<readonly [string, string]> = [
    ...[...Object.values(CLEAN_FILES), ...Object.values(FILES_IN_DIRTY_DIR)].map((path) => [path, clean] as const),
    ...DIRTY_KINDS.flatMap((kind) => [
      [dirtyNamed(kind, "txt"), clean] as const,
      [dirtyNamed(kind, "png"), clean] as const,
      [dirtyNamed(kind, "md"), clean] as const,
      [dirtyNamedAndFilled(kind), DIRTY[OTHER_KIND[kind]]] as const,
    ]),
  ];
  for (const [path, text] of files) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `${text}\n`, "utf8");
  }
}

export async function createGhNamesFixture(): Promise<GhNamesFixture> {
  const base = await createOutboundGhFixture();
  const home = plantOwnerQuoteHome({ tempDir: base.tempDir, homeDir: base.fakeHomeDir });
  await plantFiles(base.tempDir);
  const depsFor = (stdinText?: string): GuardDeps => {
    const deps = base.createTestDeps(stdinText === undefined ? {} : { stdinText });
    return { ...deps, env: { ...deps.env, ...home.env } };
  };
  return {
    base,
    home,
    check: (args, stdinText) => checkGhInvocation(args, depsFor(stdinText)),
    runWrapper: async (args) => {
      const realGhCalls: (readonly string[])[] = [];
      let stderr = "";
      const deps: GuardDeps = {
        ...depsFor(),
        resolveRealGh: () => Promise.resolve({ ok: true, path: "/fake/real-gh" }),
        execRealGh: (call) => {
          realGhCalls.push([...call.args]);
          return Promise.resolve({ exitCode: 0, signal: null });
        },
      };
      const exitCode = await runGhWrapper(args, deps, (text) => {
        stderr += text;
      });
      return { exitCode, stderr, realGhCalls };
    },
  };
}
