// 验收测试：内容从管道或重定向的文件进来时，要查过才发（标准 1、2、4、7）。
// 一律起真的入口进程、接真的标准输入；真 gh 是只记参数和标准输入的假脚本，不联网、不真发。
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { OUTBOUND_GH_SCRIPT } from "../outbound-github/outbound-gh-test-fixture.ts";
import {
  CLEAN_INPUT,
  DIRTY_INPUT,
  STDIN_SOURCES,
  callsAsText,
  createGhStdinFixture,
  titled,
  type GhStdinFixture,
  type SecretKind,
  type StdinSource,
} from "./outbound-gh-stdin-test-fixture.ts";

let fx: GhStdinFixture;

beforeAll(async () => {
  fx = await createGhStdinFixture();
});

afterAll(async () => {
  await fx.cleanup();
});

interface DirtyCase {
  readonly args: readonly string[];
  readonly kind: SecretKind;
}

interface DirtyOutcome {
  readonly source: StdinSource;
  readonly code: number | null;
  readonly realGhCalls: number;
  /** 提示里说清是拦下了、问题在标准输入。 */
  readonly blamesStdin: boolean;
}

/** 两种接法各跑一次。 */
async function runDirty({ args, kind }: DirtyCase): Promise<readonly DirtyOutcome[]> {
  const outcomes: DirtyOutcome[] = [];
  for (const source of STDIN_SOURCES) {
    const res = await fx.run(args, DIRTY_INPUT[kind], source);
    const blamesStdin = /已拦下[\s\S]*标准输入/u.test(res.output);
    outcomes.push({ source, code: res.code, realGhCalls: res.calls.length, blamesStdin });
  }
  return outcomes;
}

/** 两种接法都拦下，真 gh 一次都没被调用。 */
const DENIED_BOTH_WAYS: readonly DirtyOutcome[] = STDIN_SOURCES.map((source) => ({
  source, code: 1, realGhCalls: 0, blamesStdin: true,
}));

// ---------- 标准 1：没写 `-` 的 gist create ----------

const NO_DASH_CASES: readonly DirtyCase[] = [
  { args: ["gist", "create"], kind: "密钥" },
  { args: ["gist", "create", "--public"], kind: "密钥" },
  { args: ["gist", "create", "--public"], kind: "私人词" },
  { args: ["gist", "create", "--public"], kind: "原话" },
  { args: ["gist", "new"], kind: "密钥" },
];

it.each(titled(NO_DASH_CASES))("标准 1：$title 没写 -，内容带 $kind ，拦下", async (dirtyCase) => {
  expect(await runDirty(dirtyCase)).toEqual(DENIED_BOTH_WAYS);
});

// ---------- 标准 2：干净的照发，字节不变 ----------

/** 0 到 255 各种字节都有，不是合法的文本。 */
const BINARY_INPUT = Uint8Array.from(Array(4096).keys(), (i) => (i * 7 + Math.floor(i / 256)) % 256);
/** 2 MB，比管道一次能装的多得多。检查花的时间跟词的个数走，所以每行只有几个词；带行号，丢了、乱了都比得出。 */
const LARGE_INPUT = Array.from(Array(2000).keys(), (i) => `line ${String(i)} ${"-".repeat(1000)}\n`).join("");

it.each([
  { label: "普通文字", input: CLEAN_INPUT, sources: STDIN_SOURCES },
  { label: "空内容", input: "", sources: STDIN_SOURCES },
  { label: "不是文本的内容", input: BINARY_INPUT, sources: STDIN_SOURCES },
  { label: "2 MB 的内容", input: LARGE_INPUT, sources: ["管道"] },
] as const)("标准 2：$label ，参数和字节都不变", async ({ input, sources }) => {
  const args = ["gist", "create", "--public", "--desc", "两个 词"];
  for (const source of sources) {
    const res = await fx.run(args, input, source);
    const [call] = res.calls;
    expect({ source, code: res.code, calls: res.calls.length, args: call?.args }).toEqual({ source, code: 0, calls: 1, args });
    // 几 MB 的内容不一样时，逐字节列差别会很慢，只看比较结果。
    expect(Buffer.isBuffer(call?.stdin) && call.stdin.equals(Buffer.from(input))).toBe(true);
  }
});

it("标准 3：写了 - 的照旧，带密钥拦下，干净的原样发出", async () => {
  expect(await runDirty({ args: ["gist", "create", "-"], kind: "密钥" })).toEqual(DENIED_BOTH_WAYS);
  const res = await fx.run(["gist", "create", "-"], CLEAN_INPUT, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({
    code: 0,
    calls: [{ args: ["gist", "create", "-"], stdin: CLEAN_INPUT }],
  });
});

// ---------- 标准 4：gh api 写明用 GET，也能把标准输入发出去 ----------

it.each([
  { label: "-F 的 @-", args: ["api", "-X", "GET", "search/issues", "-F", "q=@-"] },
  { label: "--input -", args: ["api", "--method", "GET", "search/issues", "--input", "-"] },
])("标准 4：gh api 用 GET 时，$label 带密钥拦下，干净的原样发出", async ({ args }) => {
  expect(await runDirty({ args, kind: "密钥" })).toEqual(DENIED_BOTH_WAYS);
  const res = await fx.run(args, CLEAN_INPUT, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: CLEAN_INPUT }] });
});

// ---------- 标准 7：入口自己就要认准，不能靠后面的默认值兜着 ----------

it("标准 7：标准输入是管道时，入口交下去的是明确的「不是终端」", async () => {
  const code = [
    `const { createDefaultDeps } = await import(${JSON.stringify(pathToFileURL(OUTBOUND_GH_SCRIPT).href)});`,
    "console.log(String(createDefaultDeps({ env: {} }).stdinIsTTY));",
  ].join("\n");
  const res = await spawnCommand({
    bin: process.execPath,
    args: ["--input-type=module", "-e", code],
    cwd: fx.tempDir,
    env: {},
    stdin: "",
  });
  expect(res).toEqual({ code: 0, stdout: "false\n", stderr: "" });
});
