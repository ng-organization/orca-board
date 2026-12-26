// #1990 验收测试（端到端）：readBlobs 读不到对象时按平常出错方式退出（判红、写明哪份文件、收掉临时目录）；
// 仓库里有文件名带换行的代码文件时读得到且后面的文件不错位；平常的仓库结果不变。
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { demoTest, READ_HERE_IMPORTS } from "./replay-demo.e2e-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_SCRIPT = join(import.meta.dirname, "check-bug-regression.ts");
const BASE_BRANCH = "demo-main";
const DEMO_DIR = "packages/contract/src/demo-replay";

const BUGGY_PORT = "export function clampPort(port: number): number {\n  return port;\n}\n";
const FIXED_PORT = "export function clampPort(port: number): number {\n  return port <= 0 ? 1 : port;\n}\n";

const MISSING_WORKFLOW = ".github/workflows/missing-blob-1990.yml";
const NEWLINE_CODE_FILE = `${DEMO_DIR}/alpha\nbeta.ts`;
const AFTER_NEWLINE_CODE_FILE = `${DEMO_DIR}/zzz-reader-1990.ts`;
const ALPHA_REF_NAME = "alpha-ref-1990.json";
const ZZZ_REF_NAME = "zzz-ref-1990.json";
const ONLY_TEST_NAME = "only-test-1990.json";
const PRODUCT_REF_NAME = "product-ref-1990.json";

const CLI_ERROR_PREFIX = "修 bug 旧代码失败验证执行失败：";
const TEMP_ROOT_PREFIX = "orca-bug-regression-";
const PASSED_ON_OLD = "在合并基准的旧代码上全部通过";
const CARRIED_LABEL = "一起带过去的助手与夹具";
const LEFT_BEHIND_LABEL = "没带到旧代码上的改动文件";

interface CheckRunOutcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly leftoverTempDirs: readonly string[];
}

interface BranchSpec {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
}

interface TestRepo {
  readonly runCheck: (params: {
    readonly branch: string;
    readonly missingBlobSha?: string;
  }) => Promise<CheckRunOutcome>;
  readonly branchBlobShas: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly dispose: () => Promise<void>;
}

function lineWith(output: string, label: string): string {
  return output.split("\n").find((line) => line.includes(label)) ?? "";
}

async function runGit(params: {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<string> {
  const res = await spawnCommand({
    bin: "git",
    args: params.args,
    cwd: params.cwd,
    env: params.env ?? process.env,
    ...(params.stdin === undefined ? {} : { stdin: params.stdin }),
  });
  if (res.code !== 0) {
    throw new Error(`git ${params.args.join(" ")} 失败：${res.stderr}`);
  }
  return res.stdout.trim();
}

function formatFastImportPath(path: string): string {
  return path.includes("\n") ? JSON.stringify(path) : path;
}

async function buildCommitStream(params: {
  readonly repoDir: string;
  readonly branch: BranchSpec;
  readonly from: string;
  readonly mark?: number;
}): Promise<{ readonly stream: string; readonly blobs: ReadonlyMap<string, string> }> {
  const nameBytes = Buffer.byteLength(params.branch.name, "utf8");
  const lines = [
    `commit refs/heads/${params.branch.name}`,
    ...(params.mark === undefined ? [] : [`mark :${String(params.mark)}`]),
    "committer Test Bot <test@example.invalid> 1700000000 +0000",
    `data ${String(nameBytes)}`,
    params.branch.name,
    `from ${params.from}`,
  ];
  const blobs = new Map<string, string>();
  for (const [path, content] of Object.entries(params.branch.files)) {
    const sha = await runGit({
      cwd: params.repoDir,
      args: ["hash-object", "-w", "--stdin"],
      stdin: content,
    });
    blobs.set(path, sha);
    lines.push(`M 100644 ${sha} ${formatFastImportPath(path)}`);
  }
  return { stream: `${lines.join("\n")}\n`, blobs };
}

async function createTestRepo(
  baseFiles: Readonly<Record<string, string>>,
  branches: readonly BranchSpec[],
): Promise<TestRepo> {
  const root = await mkdtemp(join(tmpdir(), "orca-bug-replay-read-err-"));
  const repoDir = join(root, "base.git");
  await runGit({ cwd: REPO_ROOT, args: ["clone", "--bare", "--shared", REPO_ROOT, repoDir] });

  const base = await buildCommitStream({
    repoDir,
    branch: { name: BASE_BRANCH, files: baseFiles },
    from: "HEAD",
    mark: 1,
  });
  const streams = [base.stream];
  const branchBlobShas = new Map<string, ReadonlyMap<string, string>>();
  for (const branch of branches) {
    const created = await buildCommitStream({ repoDir, branch, from: ":1" });
    streams.push(created.stream);
    branchBlobShas.set(branch.name, created.blobs);
  }
  await runGit({ cwd: repoDir, args: ["fast-import"], stdin: streams.join("") });

  return {
    branchBlobShas,
    runCheck: async ({ branch, missingBlobSha }) => {
      const runDir = await mkdtemp(join(root, "run-"));
      const isolatedTmpDir = await mkdtemp(join(root, "tmp-"));
      await cp(repoDir, runDir, { recursive: true });
      if (missingBlobSha !== undefined) {
        const objectPath = join(runDir, "objects", missingBlobSha.slice(0, 2), missingBlobSha.slice(2));
        await rm(objectPath);
      }
      const res = await spawnCommand({
        bin: process.execPath,
        args: [CHECK_SCRIPT, "--cwd", runDir, "--base", BASE_BRANCH, "--head", branch],
        cwd: REPO_ROOT,
        env: { ...process.env, GITHUB_STEP_SUMMARY: "", TMPDIR: isolatedTmpDir },
      });
      const leftoverTempDirs = (await readdir(isolatedTmpDir)).filter((name) =>
        name.startsWith(TEMP_ROOT_PREFIX),
      );
      return { code: res.code, stdout: res.stdout, stderr: res.stderr, leftoverTempDirs };
    },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

const MISSING_OBJECT_BRANCH: BranchSpec = {
  name: "fix/missing-object-1990",
  files: {
    [MISSING_WORKFLOW]: "name: missing-blob-demo\n",
    [`${DEMO_DIR}/port.ts`]: FIXED_PORT,
    [`${DEMO_DIR}/missing-object-1990.test.ts`]: demoTest({
      imports: ['import { clampPort } from "./port.ts";'],
      name: "复现演示：读取不存在的 git 对象",
      body: "expect(clampPort(0)).toBe(1);",
    }),
  },
};

const NEWLINE_SOURCE_BRANCH: BranchSpec = {
  name: "fix/newline-source-1990",
  files: {
    [`${DEMO_DIR}/port.ts`]: FIXED_PORT,
    [NEWLINE_CODE_FILE]: `import { join } from "node:path";\nexport const alphaRef = join(import.meta.dirname, "${ALPHA_REF_NAME}");\n`,
    [AFTER_NEWLINE_CODE_FILE]: `import { join } from "node:path";\nexport const zzzRef = join(import.meta.dirname, "${ZZZ_REF_NAME}");\n`,
    [`${DEMO_DIR}/${ALPHA_REF_NAME}`]: '{ "owner": "alpha" }\n',
    [`${DEMO_DIR}/${ZZZ_REF_NAME}`]: '{ "owner": "zzz" }\n',
    [`${DEMO_DIR}/${ONLY_TEST_NAME}`]: "[0, -5]\n",
    [`${DEMO_DIR}/newline-1990.test.ts`]: demoTest({
      imports: [...READ_HERE_IMPORTS, 'import { clampPort } from "./port.ts";'],
      name: "复现演示：仓库里有文件名带换行的代码文件",
      body: [
        `const cases: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "${ONLY_TEST_NAME}"), "utf8"));`,
        `const refs = ["${ALPHA_REF_NAME}", "${ZZZ_REF_NAME}"];`,
        "expect(cases).toEqual([0, -5]);",
        "expect(refs).toHaveLength(2);",
        "expect(clampPort(0)).toBe(1);",
      ].join("\n  "),
    }),
  },
};

const NORMAL_REAL_FIX_BRANCH: BranchSpec = {
  name: "fix/normal-real-1990",
  files: {
    [`${DEMO_DIR}/port.ts`]: FIXED_PORT,
    [`${DEMO_DIR}/product-reader-1990.ts`]: `import { join } from "node:path";\nexport const productRef = join(import.meta.dirname, "${PRODUCT_REF_NAME}");\n`,
    [`${DEMO_DIR}/${PRODUCT_REF_NAME}`]: '{ "owner": "product" }\n',
    [`${DEMO_DIR}/${ONLY_TEST_NAME}`]: "[0, -5]\n",
    [`${DEMO_DIR}/normal-1990.test.ts`]: demoTest({
      imports: [...READ_HERE_IMPORTS, 'import { clampPort } from "./port.ts";'],
      name: "复现演示：平常的仓库正常判复现",
      body: [
        `const cases: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "${ONLY_TEST_NAME}"), "utf8"));`,
        `const refs = ["${PRODUCT_REF_NAME}"];`,
        "expect(cases).toEqual([0, -5]);",
        "expect(refs).toHaveLength(1);",
        "expect(clampPort(0)).toBe(1);",
      ].join("\n  "),
    }),
  },
};

const NORMAL_FAKE_FIX_BRANCH: BranchSpec = {
  name: "fix/normal-fake-1990",
  files: {
    [`${DEMO_DIR}/port.ts`]: "export function clampPort(port: number): number {\n  return Number(port);\n}\n",
    [`${DEMO_DIR}/normal-fake-1990.test.ts`]: demoTest({
      imports: ['import { clampPort } from "./port.ts";'],
      name: "演示：平常的仓库旧代码全过照旧判红",
      body: "expect(clampPort(80)).toBe(80);",
    }),
  },
};

let repo: TestRepo | undefined;

function requireRepo(): TestRepo {
  if (repo === undefined) throw new Error("测试仓库尚未初始化");
  return repo;
}

beforeAll(async () => {
  repo = await createTestRepo(
    { [`${DEMO_DIR}/port.ts`]: BUGGY_PORT },
    [
      MISSING_OBJECT_BRANCH,
      NEWLINE_SOURCE_BRANCH,
      NORMAL_REAL_FIX_BRANCH,
      NORMAL_FAKE_FIX_BRANCH,
    ],
  );
});

afterAll(async () => {
  await repo?.dispose();
});

it("#1990 读不到 git 对象时，按平常的出错方式退出：判红、写明哪份文件、收掉临时目录", async () => {
  const activeRepo = requireRepo();
  const missingBlobSha = activeRepo.branchBlobShas.get(MISSING_OBJECT_BRANCH.name)?.get(MISSING_WORKFLOW);
  if (missingBlobSha === undefined) throw new Error(`未找到测试对象 sha：${MISSING_WORKFLOW}`);
  expect(missingBlobSha).toMatch(/^[0-9a-f]{40}$/u);

  const res = await activeRepo.runCheck({ branch: MISSING_OBJECT_BRANCH.name, missingBlobSha });

  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain(CLI_ERROR_PREFIX);
  expect(res.stderr).toContain(MISSING_WORKFLOW);
  expect(res.stderr).not.toContain("\n    at ");
  expect(res.stderr).not.toContain("清理临时 worktree 警告");
  expect(res.leftoverTempDirs).toEqual([]);
});

it("#1990 文件名带换行的代码文件读得到，后面的文件不错位", async () => {
  const res = await requireRepo().runCheck({ branch: NEWLINE_SOURCE_BRANCH.name });

  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("（通过）");
  expect(res.stdout).toContain("AssertionError");
  expect(res.stdout).not.toContain("ENOENT");

  const carried = lineWith(res.stdout, CARRIED_LABEL);
  expect(carried).toContain(ONLY_TEST_NAME);
  expect(carried).not.toContain(ALPHA_REF_NAME);
  expect(carried).not.toContain(ZZZ_REF_NAME);

  const leftBehind = lineWith(res.stdout, LEFT_BEHIND_LABEL);
  expect(leftBehind).toContain(ALPHA_REF_NAME);
  expect(leftBehind).toContain(ZZZ_REF_NAME);
  expect(res.leftoverTempDirs).toEqual([]);
});

it("#1990 守门：平常的仓库真复现时结果不变且收掉临时目录", async () => {
  const res = await requireRepo().runCheck({ branch: NORMAL_REAL_FIX_BRANCH.name });

  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("（通过）");
  expect(res.stdout).toContain("AssertionError");
  expect(res.stdout).not.toContain("ENOENT");

  const carried = lineWith(res.stdout, CARRIED_LABEL);
  expect(carried).toContain(ONLY_TEST_NAME);
  expect(carried).not.toContain(PRODUCT_REF_NAME);
  expect(lineWith(res.stdout, LEFT_BEHIND_LABEL)).toContain(PRODUCT_REF_NAME);
  expect(res.leftoverTempDirs).toEqual([]);
});

it("#1990 守门：平常的仓库旧代码全过时照旧判红且收掉临时目录", async () => {
  const res = await requireRepo().runCheck({ branch: NORMAL_FAKE_FIX_BRANCH.name });

  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("未通过");
  expect(res.stderr).toContain(PASSED_ON_OLD);
  expect(res.leftoverTempDirs).toEqual([]);
});
