// 验收测试：真起一次 gh 替身进程，核对标签名、文件名有问题时没调用真 gh，平常用法参数原样传过去。
// 真 gh 换成只记参数的假脚本，不联网、不真发。各种写法的细查在 outbound-names.acceptance.integration.test.ts。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  CLEAN_FILES,
  DIRTY,
  createGhNamesFixture,
  dirtyNamed,
  dirtyNamedMissing,
  leakedKinds,
  type GhNamesFixture,
} from "./outbound-gh-names-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT } from "../outbound-github/outbound-gh-test-fixture.ts";

let fx: GhNamesFixture;
let shimPath: string;
let realGhPath: string;
let callsFile: string;

beforeAll(async () => {
  fx = await createGhNamesFixture();
  shimPath = join(fx.base.tempDir, "shim-bin", "gh");
  realGhPath = join(fx.base.tempDir, "real-bin", "gh");
  callsFile = join(fx.base.tempDir, "real-gh-calls.log");
  for (const script of [shimPath, realGhPath]) await mkdir(dirname(script));
  await writeExecutableScript(
    shimPath,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  // 每个参数后面跟一个 NUL，参数里有空格、换行也分得清。
  await writeExecutableScript(realGhPath, `#!/usr/bin/env bash\nprintf '%s\\0' "$@" >> "${callsFile}"\n`);
});

beforeEach(async () => {
  await writeFile(callsFile, "", "utf8");
});

afterAll(async () => {
  await fx.base.cleanup();
});

async function runShim(args: readonly string[]) {
  const res = await spawnCommand({
    bin: shimPath,
    args,
    cwd: fx.base.tempDir,
    env: {
      ...fx.home.env,
      PATH: [dirname(shimPath), dirname(realGhPath), fx.base.toolBinDir].join(delimiter),
      ORCA_BOARD_REAL_GH: realGhPath,
      ORCA_BOARD_GITLEAKS_BIN: fx.base.gitleaksPath,
      ORCA_BOARD_PRIVATE_GITLEAKS: fx.base.fakePrivateConfigPath,
    },
  });
  const realGhArgs = (await readFile(callsFile, "utf8")).split("\0").slice(0, -1);
  return { code: res.code, output: `${res.stdout}${res.stderr}`, realGhArgs };
}

it.each([
  { label: "标准 1、7：标签名带私人词", args: ["release", "create", DIRTY.私人词, "--notes", "说明"] },
  { label: "标准 2、7：文件名带密钥、内容干净", args: ["gist", "create", dirtyNamed("密钥")] },
  { label: "标准 7：文件名带原话、文件不存在", args: ["release", "upload", "v1.0.0", dirtyNamedMissing("原话")] },
] as const)("$label，替身拦下、没调用真 gh、输出里没有原文", async ({ args }) => {
  const res = await runShim(args);
  expect({ code: res.code, realGhArgs: res.realGhArgs, leaked: leakedKinds(res.output) }).toEqual({
    code: 1,
    realGhArgs: [],
    leaked: [],
  });
  expect(res.output).toContain("已拦下");
});

it("标准 5：平常的发版带附件，参数一个不变交给真 gh", async () => {
  const args = ["release", "create", "--title=1.2.0 版", "-n", "第一行\n第二行", "--", "v1.2.0", `${CLEAN_FILES.txt}#安装 包`];
  expect(await runShim(args)).toEqual({ code: 0, output: "", realGhArgs: args });
});
