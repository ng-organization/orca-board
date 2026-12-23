// 「查原话」用到才装载的验收夹具：按真安装流程装一份 git 替身，再复制出几份动过手脚的快照。
//
// 怎么认出「查原话」那块：看内容，不看文件名和块名。查原话离不开两件外面定死的东西——
// 用 node 自带的 sqlite 存原话库、读 agy 的对话文件 transcript.jsonl。快照里含这两样之一的文件都算。
// 重新分块以后仍然认得出；哪天换了存法或对话文件名，这里会直接报「认不出」，不会悄悄当成没有。
//
// 动过手脚的快照都重新算过摘要、写进自己的启动文件，完整性校验能过，才走得到装载那一步。
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runRealGit, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  REPO_ROOT,
  createInstallerFixture,
  type InstallerFixture,
} from "../install-shims/install-shims-test-fixture.ts";
import { computeSnapshotDigest, unlockTreeWritable } from "../install-shims/shim-integrity.ts";
import { installShims, type InstallShimsResult } from "../install-shims/shim-installer.ts";
import { plantOwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";

const QUOTE_LOOKUP_MARKERS = ["node:sqlite", "transcript.jsonl"] as const;

/** 埋进「查原话」那块开头的报错：一装载就抛出来。 */
export const PLANTED_LOAD_ERROR = "FIXTURE_QUOTE_LOOKUP_FAILED_TO_LOAD";

interface Snapshot {
  readonly gitShim: string;
  readonly releaseDir: string;
  readonly digest: string;
}

export interface EditedSnapshot extends Snapshot {
  /** 动过手脚的文件，相对快照目录。 */
  readonly editedFiles: readonly string[];
}

export type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

export interface PushCheckFixture {
  readonly fx: InstallerFixture;
  readonly intact: Snapshot;
  /** 复制一份快照，对「查原话」那块的每个文件做同一种改动，重新算摘要。 */
  readonly editQuoteLookup: (name: string, edit: (file: string) => Promise<void>) => Promise<EditedSnapshot>;
  /** 在 main 上接一个提交（不动工作区），返回提交号。 */
  readonly commitOnMain: (message: string) => Promise<string>;
  /** 远端某个分支指到哪个提交；没有这个分支就是空字符串。 */
  readonly remoteBranch: (branch: string) => Promise<string>;
  readonly runGit: (bin: string, args: readonly string[], extra?: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> }) => Promise<RunResult>;
  /** 直接跑快照自带的推送钩子，像真 git 那样把要推的一行喂给它。 */
  readonly runHook: (snapshot: Snapshot, sha: string, branch: string) => Promise<RunResult>;
}

async function findQuoteLookupFiles(releaseDir: string): Promise<readonly string[]> {
  const names = (await readdir(releaseDir, { recursive: true })).filter((name) => name.endsWith(".mjs"));
  const files = await Promise.all(names.map(async (name) => ({ name, text: await readFile(join(releaseDir, name), "utf8") })));
  for (const marker of QUOTE_LOOKUP_MARKERS) {
    if (!files.some(({ text }) => text.includes(marker))) {
      throw new Error(`快照里认不出「查原话」那块：没有文件含 ${marker}，夹具里的记号要跟着改`);
    }
  }
  return files.filter(({ text }) => QUOTE_LOOKUP_MARKERS.some((marker) => text.includes(marker))).map(({ name }) => name);
}

async function copyEditedSnapshot(
  installed: InstallShimsResult,
  targetDir: string,
  edit: (file: string) => Promise<void>,
): Promise<EditedSnapshot> {
  const releaseDir = join(targetDir, "release");
  await mkdir(targetDir);
  await cp(installed.releaseDir, releaseDir, { recursive: true });
  await unlockTreeWritable(releaseDir);
  const editedFiles = await findQuoteLookupFiles(releaseDir);
  for (const name of editedFiles) await edit(join(releaseDir, name));
  const digest = await computeSnapshotDigest(releaseDir);
  if (!digest.ok) throw new Error(`动过手脚的快照算不出摘要：${digest.reason}`);
  const launcher = await readFile(installed.gitShimPath, "utf8");
  const gitShim = join(targetDir, "git");
  await writeExecutableScript(
    gitShim,
    launcher.replaceAll(installed.releaseDir, releaseDir).replaceAll(installed.digest, digest.digest),
  );
  return { gitShim, releaseDir, digest: digest.digest, editedFiles };
}

/** 三种改法：开头抛错、整个删掉、只多一行注释（对照用，能照常装载）。 */
export const QUOTE_LOOKUP_EDITS = {
  throwing: async (file: string) => {
    await writeFile(file, `throw new Error("${PLANTED_LOAD_ERROR}");\n${await readFile(file, "utf8")}`, "utf8");
  },
  missing: (file: string) => rm(file),
  harmless: async (file: string) => {
    await writeFile(file, `// fixture comment\n${await readFile(file, "utf8")}`, "utf8");
  },
} as const;

export async function createPushCheckFixture(): Promise<PushCheckFixture> {
  const fx = await createInstallerFixture();
  const home = plantOwnerQuoteHome({ tempDir: fx.tempDir, homeDir: join(fx.tempDir, "quote-home") });
  const installed = await installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    nodeBin: process.execPath,
    gitleaksBin: fx.gitleaksPath,
    privateConfig: fx.privateConfigPath,
    bashBin: fx.bashPath,
  });
  const env = { PATH: fx.binDir, ...home.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const realGit = (cwd: string, args: readonly string[]) => runRealGit(fx.realGitPath, cwd, args, env);
  return {
    fx,
    intact: { gitShim: installed.gitShimPath, releaseDir: installed.releaseDir, digest: installed.digest },
    editQuoteLookup: (name, edit) => copyEditedSnapshot(installed, join(fx.tempDir, name), edit),
    commitOnMain: (message) =>
      realGit(fx.localRepo, [
        ...["-c", "user.name=Test", "-c", "user.email=test@example.invalid"],
        ...["commit-tree", "main^{tree}", "-p", "main", "-m", message],
      ]),
    remoteBranch: (branch) => realGit(fx.remoteRepo, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`]),
    runGit: (bin, args, extra) =>
      spawnCommand({ bin, args, cwd: extra?.cwd ?? fx.localRepo, env: { ...env, ...extra?.env } }),
    runHook: (snapshot, sha, branch) =>
      spawnCommand({
        bin: join(snapshot.releaseDir, "git-push-hooks", "pre-push"),
        args: ["origin", fx.remoteRepo],
        cwd: fx.localRepo,
        env: {
          ...env,
          ORCA_BOARD_SHIM_DIGEST: snapshot.digest,
          ORCA_BOARD_GIT_SHIM: snapshot.gitShim,
          ORCA_BOARD_NODE_BIN: installed.resolvedPaths.nodeBin,
          ORCA_BOARD_REAL_GIT: fx.realGitPath,
          ORCA_BOARD_REAL_GH: fx.realGhPath,
          ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
          ORCA_BOARD_PRIVATE_GITLEAKS: fx.privateConfigPath,
        },
        stdin: `refs/heads/${branch} ${sha} refs/heads/${branch} ${"0".repeat(40)}\n`,
      }),
  };
}
