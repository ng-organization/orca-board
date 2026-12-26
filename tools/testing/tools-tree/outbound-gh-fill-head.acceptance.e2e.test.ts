import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildFakeGitHubToken,
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../fixtures/guard-runner.ts";
import { CLEAN_TEXTS, QUOTE, plantOwnerQuoteHome, type OwnerQuoteHome } from "../../guard/owner-quote/owner-quote-shim-test-fixture.ts";
import { claudeOwnerLine } from "../../guard/owner-quote/owner-quote-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT, createOutboundGhFixture, type OutboundGhFixture } from "../../guard/outbound-github/outbound-gh-test-fixture.ts";

const ARG_SEP = "\u001f";
const ALT_QUOTE = "导出的对账单文件名里要带上月份和账户尾号，同一个月重复导出时在后面追加序号而不是直接覆盖";

const BRANCH = {
  clean: "feat-clean",
  secret: "feat-secret",
  privateWord: "feat-private",
  quote: "feat-quote",
  dirty: "feat-dirty",
} as const;

let fx: OutboundGhFixture;
let home: OwnerQuoteHome;
let shimBin: string;
let realGhPath: string;
let realGitPath: string;
let gitBinDir: string;
let recordFile: string;
let repoDir: string;

async function writeGhScripts(): Promise<void> {
  shimBin = join(fx.tempDir, "shim-bin", "gh");
  realGhPath = join(fx.tempDir, "real-bin", "gh");
  recordFile = join(fx.tempDir, "real-gh-calls.log");
  await mkdir(dirname(shimBin));
  await mkdir(dirname(realGhPath));
  await writeFile(recordFile, "", "utf8");
  await writeExecutableScript(
    shimBin,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  await writeExecutableScript(
    realGhPath,
    [
      "#!/usr/bin/env bash",
      `{ first=1; for a in "$@"; do if [ "$first" = 1 ]; then first=0; else printf '\\037'; fi; printf '%s' "$a"; done; printf '\\n'; } >> "${recordFile}"`,
      "exit 0",
      "",
    ].join("\n"),
  );
}

function gitEnv(): Record<string, string> {
  return { HOME: fx.fakeHomeDir, PATH: gitBinDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

async function branchWithCommit(name: string, message: string): Promise<void> {
  await runRealGit(realGitPath, repoDir, ["checkout", "-q", "-b", name, "main"], gitEnv());
  await commitTestFile({ realGitPath, repoDir, env: gitEnv(), fileName: `${name}.txt`, content: "clean change\n", message });
}

async function createFillRepo(): Promise<void> {
  repoDir = join(fx.tempDir, "repo");
  await mkdir(repoDir);
  await runRealGit(realGitPath, repoDir, ["init", "-q", "-b", "main"], gitEnv());
  await commitTestFile({ realGitPath, repoDir, env: gitEnv(), fileName: "README.md", content: "base\n", message: "init" });
  const token = buildFakeGitHubToken();
  await branchWithCommit(BRANCH.clean, `整理发布脚本\n\n${CLEAN_TEXTS[0]}`);
  await branchWithCommit(BRANCH.secret, `补部署配置\n\ntoken=${token}`);
  await branchWithCommit(BRANCH.privateWord, "补部署说明\n\n部署在 fake-host-alpha-88 上");
  await branchWithCommit(BRANCH.quote, `调整评论排序\n\n按要求：${QUOTE.ghBody}。`);
  await branchWithCommit(BRANCH.dirty, `调整清理流程\n\n按要求：${QUOTE.commitMsg}。\ntoken=${token}`);
  await runRealGit(realGitPath, repoDir, ["checkout", "-q", BRANCH.clean], gitEnv());
}

beforeEach(async () => {
  fx = await createOutboundGhFixture();
  home = plantOwnerQuoteHome({ tempDir: fx.tempDir, homeDir: fx.fakeHomeDir });
  const tools = await createIsolatedToolBin({ dir: join(fx.tempDir, "git-tool-bin"), hostEnv: process.env, includeGit: true });
  if (tools.realGitPath === null) throw new Error("测试环境缺少真 git");
  realGitPath = tools.realGitPath;
  gitBinDir = tools.binDir;
  await writeGhScripts();
  await createFillRepo();
});

afterEach(async () => {
  await fx.cleanup();
});

type ShimResult = Awaited<ReturnType<typeof spawnCommand>>;

function runShim(args: readonly string[], opts?: { readonly cwd?: string; readonly extraEnv?: Readonly<Record<string, string>> }): Promise<ShimResult> {
  return spawnCommand({
    bin: shimBin,
    args,
    cwd: opts?.cwd ?? repoDir,
    env: {
      PATH: [dirname(shimBin), dirname(realGhPath), fx.toolBinDir, gitBinDir].join(delimiter),
      ...home.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CEILING_DIRECTORIES: dirname(fx.tempDir),
      ORCA_BOARD_REAL_GH: realGhPath,
      ORCA_BOARD_REAL_GIT: realGitPath,
      ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
      ORCA_BOARD_PRIVATE_GITLEAKS: fx.fakePrivateConfigPath,
      ...opts?.extraEnv,
    },
  });
}

async function realGhCalls(): Promise<readonly (readonly string[])[]> {
  const text = await readFile(recordFile, "utf8");
  return text.split("\n").filter((line) => line.length > 0).map((line) => line.split(ARG_SEP));
}

interface Outcome {
  readonly exitCode: number | null;
  readonly saysBlocked: boolean;
  readonly realGhCalls: readonly (readonly string[])[];
}

async function outcome(res: ShimResult): Promise<Outcome> {
  return { exitCode: res.code, saysBlocked: res.stderr.includes("已拦下"), realGhCalls: await realGhCalls() };
}

const BLOCKED: Outcome = { exitCode: 1, saysBlocked: true, realGhCalls: [] };

function passedThrough(...calls: readonly (readonly string[])[]): Outcome {
  return { exitCode: 0, saysBlocked: false, realGhCalls: calls.map((c) => [...c]) };
}

function output(res: ShimResult): string {
  return `${res.stderr}\n${res.stdout}`;
}

interface FillHeadForm {
  readonly label: string;
  readonly build: (branch: string) => readonly string[];
}

const FILL_HEAD_FORMS: readonly FillHeadForm[] = [
  { label: "--fill --head B", build: (b) => ["pr", "create", "--fill", "--head", b] },
  { label: "--fill -H B", build: (b) => ["pr", "create", "--fill", "-H", b] },
  { label: "--fill --head=B", build: (b) => ["pr", "create", "--fill", `--head=${b}`] },
  { label: "--fill-first --head B", build: (b) => ["pr", "create", "--fill-first", "--head", b] },
  { label: "--fill-verbose --head B", build: (b) => ["pr", "create", "--fill-verbose", "--head", b] },
  { label: "-f --head B", build: (b) => ["pr", "create", "-f", "--head", b] },
  { label: "--fill --head B --base main", build: (b) => ["pr", "create", "--fill", "--head", b, "--base", "main"] },
  { label: "-f -H B -B main", build: (b) => ["pr", "create", "-f", "-H", b, "-B", "main"] },
];

it("标准 2（夹具自检）：不带 --head、当前 HEAD 就在含假密钥 / 假私人词 / 原话的分支上时，gh pr create --fill 照拦", async () => {
  for (const branch of [BRANCH.secret, BRANCH.privateWord, BRANCH.quote]) {
    await runRealGit(realGitPath, repoDir, ["checkout", "-q", branch], gitEnv());
    const res = await runShim(["pr", "create", "--fill"]);
    expect(await outcome(res), `HEAD=${branch}：${output(res)}`).toEqual(BLOCKED);
  }
});

it.each(FILL_HEAD_FORMS)(
  "标准 2：当前 HEAD 在干净分支，gh pr create $label 而 B 的提交说明含假密钥 / 假私人词 / 原话，一律拦下、真 gh 零调用",
  async ({ build }) => {
    for (const branch of [BRANCH.secret, BRANCH.privateWord, BRANCH.quote]) {
      const res = await runShim(build(branch));
      expect(await outcome(res), `--head ${branch}：${output(res)}`).toEqual(BLOCKED);
    }
  },
);

it("标准 2：当前 HEAD 的提交说明含原话和假密钥，--head 指向干净分支时按 --head 分支检查、放行交给真 gh", async () => {
  await runRealGit(realGitPath, repoDir, ["checkout", "-q", BRANCH.dirty], gitEnv());
  const calls: (readonly string[])[] = [];
  for (const args of [
    ["pr", "create", "--fill", "--head", BRANCH.clean],
    ["pr", "create", "-f", `--head=${BRANCH.clean}`, "--base", "main"],
    ["pr", "create", "--fill-verbose", "-H", BRANCH.clean],
  ]) {
    const res = await runShim(args);
    calls.push(args);
    expect(await outcome(res), output(res)).toEqual(passedThrough(...calls));
  }
});

it("标准 2：--head 指向本地不存在的分支或读不到提交说明的跨 fork 引用时 fail-closed 拦下、真 gh 零调用", async () => {
  for (const args of [
    ["pr", "create", "--fill", "--head", "no-such-branch"],
    ["pr", "create", "--fill-first", "--head=no-such-branch", "--base", "main"],
    ["pr", "create", "--fill", "--head", "other-owner:missing-branch"],
    ["pr", "create", "-f", "-H", "other-owner:missing-branch"],
  ]) {
    const res = await runShim(args);
    expect(await outcome(res), `${args.join(" ")}：${output(res)}`).toEqual(BLOCKED);
  }
});

it("标准 1（gh 替身）：设了 CLAUDE_CONFIG_DIR 时，只在 <HOME>/.claude 里的原话和只在 CLAUDE_CONFIG_DIR 里的原话都拦下", async () => {
  const altDir = join(fx.tempDir, "claude-alt");
  const altTranscript = join(altDir, "projects", "-tmp-sample-repo", "3f9a1c7e-5b2d-4e80-9c61-0d4b7a2e8f15.jsonl");
  await mkdir(dirname(altTranscript), { recursive: true });
  await writeFile(altTranscript, claudeOwnerLine(ALT_QUOTE), "utf8");
  const extraEnv = { CLAUDE_CONFIG_DIR: altDir };
  for (const quote of [QUOTE.ghBody, ALT_QUOTE]) {
    const res = await runShim(["issue", "comment", "7", "--body", `按要求：${quote}。`], { cwd: fx.tempDir, extraEnv });
    expect(await outcome(res), `${quote.slice(0, 6)}…：${output(res)}`).toEqual(BLOCKED);
  }
  const cleanArgs = ["issue", "comment", "7", "--body", CLEAN_TEXTS[0]];
  const clean = await runShim(cleanArgs, { cwd: fx.tempDir, extraEnv });
  expect(await outcome(clean), output(clean)).toEqual(passedThrough(cleanArgs));
});
