// #1208 验收预写：负责人留言三的先后和退出码。真跑 .githooks/pre-push，把 PATH 里的 node 换成假的：
// 记下每次被叫的参数，按测试给的退出码结束。guard-shared.ts 那次算防泄露，别的都算盘点。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createHooksTestFixture, type HooksTestFixture } from "../../guard/scan/hooks-test-fixture.ts";
import { writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";

const PUSH_URL = "https://example.invalid/repo.git";
const GUARD_CALL = `guard scan-git --pre-push --config .gitleaks.toml --private -- origin ${PUSH_URL}`;
const FAKE_NODE = `#!/usr/bin/env bash
if [[ "$1" == *tools/guard-shared.ts ]]; then
  shift
  cat >/dev/null
  echo "guard $*" >> "$FAKE_LOG_DIR/calls"
  exit "$FAKE_GUARD_EXIT"
fi
if [[ "$1" == *tools/quality/push/pre-push-hook.ts ]]; then
  exec "$REAL_NODE" "$@"
fi
if [[ "$1" == *tools/quality/push/check-push.ts ]]; then
  exit 0
fi
echo "audit $*" >> "$FAKE_LOG_DIR/calls"
cat > "$FAKE_LOG_DIR/audit-stdin"
echo "盘点写到标准输出的字"
if [[ "$FAKE_AUDIT_END" == killed ]]; then kill -9 $$; fi
exit "$FAKE_AUDIT_END"
`;

let fx: HooksTestFixture;
let logDir = "";

beforeEach(async () => {
  fx = await createHooksTestFixture();
  logDir = join(fx.tempDir, "log");
  await mkdir(logDir);
  await writeFile(join(logDir, "calls"), "");
  await mkdir(join(fx.tempDir, "fake-bin"));
  await writeExecutableScript(join(fx.tempDir, "fake-bin/node"), FAKE_NODE);
});

afterEach(async () => {
  await fx.cleanup();
});

async function push(guardExit: number, auditEnd: string): Promise<{ readonly code: number | null; readonly stdout: string; readonly calls: readonly string[] }> {
  const sha = await fx.git(["rev-parse", "HEAD"]);
  const env = {
    ...fx.baseEnv,
    PATH: [join(fx.tempDir, "fake-bin"), fx.toolBinDir].join(delimiter),
    FAKE_LOG_DIR: logDir,
    FAKE_GUARD_EXIT: String(guardExit),
    FAKE_AUDIT_END: auditEnd,
    REAL_NODE: process.execPath,
  };
  const result = await fx.runPrePush({ url: PUSH_URL, newSha: sha, oldSha: sha }, env);
  const calls = (await readFile(join(logDir, "calls"), "utf8")).trimEnd().split("\n");
  return { code: result.code, stdout: result.stdout, calls };
}

it.each([1, 7])("#1208 留言三：防泄露退出码 %i 时原样拦下，盘点没跑（埋错：去掉防泄露失败就停）", async (guardExit) => {
  const result = await push(guardExit, "0");
  expect(result.code).toBe(guardExit);
  expect(result.calls).toEqual([GUARD_CALL]);
});

it.each(["0", "1", "42", "killed"])("#1208 留言三：防泄露过了才跑盘点，参数一字不动；盘点以「%s」结束，推送退出码都是 0", async (auditEnd) => {
  const result = await push(0, auditEnd);
  expect(result.code).toBe(0);
  expect(result.calls).toEqual([GUARD_CALL, expect.stringMatching(/^audit .*tools\/quality\/audit-scripts\.ts.* --weekly$/u)]);
});

it("#1208 留言三：盘点不读钩子的标准输入，标准输出上没有它的字", async () => {
  const result = await push(0, "0");
  expect(result.calls).toHaveLength(2);
  expect(await readFile(join(logDir, "audit-stdin"), "utf8")).toBe("");
  expect(result.stdout).toBe("");
});
