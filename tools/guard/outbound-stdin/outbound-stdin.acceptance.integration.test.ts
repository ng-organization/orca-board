// 验收测试：gh 每个会读标准输入的子命令，检查各怎么对它（标准 4、5、7、10）。
// 清单照 gh v2.105.0 源码列（v2.108.0 读标准输入的地方没有变），完整的表贴在工单下。
// 不起入口进程、不联网、不真发；真入口、真管道的用例在同目录的 e2e 测试里。
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { analyzeGhCommand } from "@orca-board/outbound-args";
import { afterAll, beforeAll, expect, it } from "vitest";
import { checkGhInvocation } from "../../check-outbound-github.ts";
import { analyzeGhArgs } from "../outbound-github/gh-args.ts";
import {
  createOutboundGhFixture,
  requireDeniedReason,
  type OutboundGhFixture,
} from "../outbound-github/outbound-gh-test-fixture.ts";
import { CLEAN_INPUT, DIRTY_INPUT, titled } from "./outbound-gh-stdin-test-fixture.ts";

let fx: OutboundGhFixture;

beforeAll(async () => {
  fx = await createOutboundGhFixture();
});

afterAll(async () => {
  await fx.cleanup();
});

// ---------- 标准 4：放行的子命令里会读标准输入的，全都要查内容 ----------

const READS_STDIN: ReadonlyArray<{ readonly args: readonly string[] }> = [
  { args: ["gist", "create"] },
  { args: ["gist", "new"] },
  { args: ["gist", "create", "-"] },
  { args: ["gist", "edit", "abc123", "-"] },
  { args: ["issue", "create", "--title", "标题", "--body-file", "-"] },
  { args: ["issue", "new", "--title", "标题", "-F", "-"] },
  { args: ["issue", "comment", "1", "--body-file", "-"] },
  { args: ["issue", "edit", "1", "--body-file=-"] },
  { args: ["pr", "create", "--title", "标题", "--body-file", "-"] },
  { args: ["pr", "comment", "2", "-F-"] },
  { args: ["pr", "edit", "2", "--body-file", "-"] },
  { args: ["pr", "review", "2", "--comment", "--body-file", "-"] },
  { args: ["pr", "merge", "2", "--squash", "--body-file", "-"] },
  { args: ["release", "create", "v1.0.0", "--notes-file", "-"] },
  { args: ["release", "edit", "v1.0.0", "-F", "-"] },
  { args: ["api", "repos/o/r/issues", "--input", "-"] },
  { args: ["api", "repos/o/r/issues", "-F", "body=@-"] },
  { args: ["api", "-X", "GET", "search/issues", "--input", "-"] },
  { args: ["api", "-X", "GET", "search/issues", "-F", "q=@-"] },
];

it.each(titled(READS_STDIN))("标准 4：$title ，带密钥拦下，干净的放行、字节不变", async ({ args }) => {
  const dirty = await checkGhInvocation(args, fx.createTestDeps({ stdinText: DIRTY_INPUT.密钥 }));
  expect(requireDeniedReason(dirty, "应拦下，实际放行")).toContain("标准输入");
  const clean = await checkGhInvocation(args, fx.createTestDeps({ stdinText: CLEAN_INPUT }));
  expect(clean).toEqual({ action: "allow", stdinBytes: Buffer.from(CLEAN_INPUT) });
});

// ---------- 标准 4、5：gh 会读标准输入、检查没登记的，直接拒绝 ----------

const DENIED_STDIN_READERS: ReadonlyArray<{ readonly args: readonly string[] }> = [
  { args: ["ssh-key", "add"] },
  { args: ["gpg-key", "add"] },
  { args: ["variable", "set", "NAME"] },
  { args: ["variable", "set", "--env-file", "-"] },
  { args: ["secret", "set", "NAME"] },
  { args: ["secret", "set", "--env-file", "-"] },
  { args: ["repo", "deploy-key", "add", "-"] },
  { args: ["workflow", "run", "ci.yml", "--json"] },
  { args: ["workflow", "run", "ci.yml", "-F", "name=@-"] },
  { args: ["alias", "import"] },
  { args: ["alias", "set", "co", "-"] },
  { args: ["pr", "revert", "2", "--body-file", "-"] },
  { args: ["discussion", "create", "--body-file", "-"] },
  { args: ["discussion", "edit", "3", "--body-file", "-"] },
  { args: ["discussion", "comment", "3", "--body-file", "-"] },
  { args: ["issue", "artifact", "create", "1", "--name", "a", "--body-file", "-"] },
  { args: ["issue", "artifact", "edit", "1", "2", "--body-file", "-"] },
  { args: ["agent-task", "create", "--from-file", "-"] },
  { args: ["auth", "git-credential", "get"] },
  { args: ["copilot", "suggest"] },
  { args: ["codespace", "ssh", "--stdio"] },
  { args: ["skill", "search", "words"] },
  { args: ["send-telemetry"] },
  { args: ["future-group", "publish"] },
];

it.each(titled(DENIED_STDIN_READERS))("标准 5：$title 没登记，不读标准输入，直接拒绝", async ({ args }) => {
  let reads = 0;
  const deps = {
    ...fx.createTestDeps({ stdinText: CLEAN_INPUT }),
    readStdinBytes: () => {
      reads += 1;
      return Promise.resolve(Buffer.from(CLEAN_INPUT));
    },
  };
  const reason = requireDeniedReason(await checkGhInvocation(args, deps), "应拒绝，实际放行");
  expect(reason).toContain("未识别的 gh 子命令");
  expect(reads).toBe(0);
});

// ---------- 标准 7：没说是不是终端，一律当不是 ----------

const GIST_WITHOUT_FILE: ReadonlyArray<{ readonly args: readonly string[] }> = [
  { args: ["gist", "create"] },
  { args: ["gist", "new"] },
  { args: ["gist", "create", "--public", "-d", "说明", "--filename", "a.txt"] },
];

it.each(titled(GIST_WITHOUT_FILE))("标准 7：$title ，analyzeGhArgs 没收到是不是终端，算会读标准输入", ({ args }) => {
  expect(analyzeGhArgs(args)).toMatchObject({ isOutbound: true, readsStdin: true });
  expect(analyzeGhArgs(args, true)).toMatchObject({ isOutbound: true, readsStdin: false });
});

it.each(titled(GIST_WITHOUT_FILE))("标准 7：$title ，analyzeGhCommand 没收到是不是终端，算会读标准输入", ({ args }) => {
  expect(analyzeGhCommand(args)).toMatchObject({ kind: "outbound", readsStdin: true });
  expect(analyzeGhCommand(args, {})).toMatchObject({ kind: "outbound", readsStdin: true });
  expect(analyzeGhCommand(args, { stdinIsTTY: true })).toMatchObject({ kind: "outbound", readsStdin: false });
});

// ---------- 标准 10：说明文档 ----------

it("标准 10：说明文档写清没写 - 的管道内容也查、没查过的不交给 gh", async () => {
  const doc = await readFile(resolve(import.meta.dirname, "../../../docs/outbound-guard.md"), "utf8");
  const sentences = doc.split(/[。；\n]/u);
  const noDash = sentences.filter((s) => s.includes("管道") && /(?:没|没有|未|不)写\s*`-`/u.test(s) && s.includes("查"));
  const unchecked = sentences.filter((s) => /(?:没|没有|未)(?:检)?查过/u.test(s) && /不(?:会)?(?:交|传|转)给/u.test(s));
  expect({ noDash: noDash.length > 0, unchecked: unchecked.length > 0 }).toEqual({ noDash: true, unchecked: true });
});
