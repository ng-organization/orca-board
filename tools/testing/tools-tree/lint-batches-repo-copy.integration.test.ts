// #1868：lint 分批端到端测试的帮手只许读它所在的仓库。永远成立的话：建副本、改一个文件、再登记一遍之后，
// 仓库 .git 里的文件一个不多一个不少，大小和修改时间原样。副本借用仓库的对象库时，git add 遇到已有的对象
// 会改那份对象文件、包文件的修改时间，也算写。做法：把帮手放进一个临时仓库（打包对象、松散对象都有）里真跑。
// @reads-real-docs: 把帮手这一份源文件复制进临时仓库里执行
import { spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const HELPER = "tools/testing/tools-tree/lint-batches.acceptance.e2e-helper.ts";
const LONG_AGO = new Date("2020-01-01T00:00:00Z");
const CopyPathsSchema = z.object({ root: z.string(), probeDir: z.string() });
const CLEAN_ENV: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const IDENTITY_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "probe",
  GIT_AUTHOR_EMAIL: "probe@example.invalid",
  GIT_COMMITTER_NAME: "probe",
  GIT_COMMITTER_EMAIL: "probe@example.invalid",
};

let hostRepo = "";

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...CLEAN_ENV, ...IDENTITY_ENV } });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} 失败：${res.stderr}`);
  return res.stdout;
}

function put(file: string, content: string): void {
  mkdirSync(dirname(join(hostRepo, file)), { recursive: true });
  writeFileSync(join(hostRepo, file), content, "utf8");
}

function listGitFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listGitFiles(path) : [path];
  });
}

function snapshotGitDir(): string[] {
  const gitDir = join(hostRepo, ".git");
  return listGitFiles(gitDir)
    .map((path) => {
      const stat = lstatSync(path);
      return `${relative(gitDir, path)} ${String(stat.size)} ${String(stat.mtimeMs)}`;
    })
    .sort();
}

beforeAll(() => {
  hostRepo = realpathSync(mkdtempSync(join(tmpdir(), "orca-lint-batches-host-")));
  git(hostRepo, ["init", "-q", "-b", "main"]);
  git(hostRepo, ["config", "maintenance.auto", "false"]);
  git(hostRepo, ["config", "gc.auto", "0"]);
  put("package.json", `${JSON.stringify({ type: "module" })}\n`);
  put(".gitignore", "node_modules\n");
  put("packed.ts", "export const packed = 1;\n");
  mkdirSync(dirname(join(hostRepo, HELPER)), { recursive: true });
  copyFileSync(join(REPO_ROOT, HELPER), join(hostRepo, HELPER));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(hostRepo, "node_modules"), "dir");
  git(hostRepo, ["add", "-A"]);
  git(hostRepo, ["commit", "-qm", "packed"]);
  git(hostRepo, ["repack", "-adq"]);
  put("loose.ts", "export const loose = 1;\n");
  git(hostRepo, ["add", "-A"]);
  git(hostRepo, ["commit", "-qm", "loose"]);
});

afterAll(() => {
  if (hostRepo !== "") rmSync(hostRepo, { recursive: true, force: true });
});

interface HelperRun {
  readonly listed: readonly string[];
  readonly before: readonly string[];
  readonly after: readonly string[];
}

/** 在临时仓库里真跑一遍帮手，带回副本登记的文件、跑前跑后仓库 .git 的快照 */
function runHelperInHostRepo(extraEnv: NodeJS.ProcessEnv): HelperRun {
  for (const path of listGitFiles(join(hostRepo, ".git"))) utimesSync(path, LONG_AGO, LONG_AGO);
  const before = snapshotGitDir();
  const script = [
    `import { createRepoCopy, syncCopyIndex, writeCopyFile } from ${JSON.stringify(pathToFileURL(join(hostRepo, HELPER)).href)};`,
    `const copy = createRepoCopy();`,
    `writeCopyFile(copy, "added.ts", "export const added = 1;\\n");`,
    `syncCopyIndex(copy.root);`,
    `process.stdout.write(JSON.stringify({ root: copy.root, probeDir: copy.probeDir }));`,
  ].join("\n");
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: hostRepo,
    encoding: "utf8",
    env: { ...CLEAN_ENV, ...extraEnv },
  });
  if (res.status !== 0) throw new Error(`帮手跑失败：${res.stderr}`);
  const copy = parseJson(res.stdout, CopyPathsSchema);
  try {
    return { listed: git(copy.root, ["ls-files"]).split("\n"), before, after: snapshotGitDir() };
  } finally {
    rmSync(copy.root, { recursive: true, force: true });
    rmSync(copy.probeDir, { recursive: true, force: true });
  }
}

const REGISTERED = ["added.ts", "loose.ts", "packed.ts"];

it("帮手建副本、登记改动之后，所在仓库的对象、索引、配置一个字节和修改时间都没动", () => {
  const run = runHelperInHostRepo({});
  expect(run.listed).toEqual(expect.arrayContaining(REGISTERED));
  expect(run.after, "帮手改到了它所在仓库的 .git").toEqual(run.before);
});

it("在 git 钩子里跑（带着指向所在仓库的 GIT_DIR、GIT_INDEX_FILE）时，所在仓库同样没动", () => {
  const run = runHelperInHostRepo({ GIT_DIR: join(hostRepo, ".git"), GIT_INDEX_FILE: join(hostRepo, ".git", "index") });
  expect(run.listed).toEqual(expect.arrayContaining(REGISTERED));
  expect(run.after, "帮手改到了它所在仓库的 .git").toEqual(run.before);
});
