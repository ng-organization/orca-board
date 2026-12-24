// 读配置时就查：角色（含备选）配了账号、这个账号绑的是 cswap 或 agy_swap、用的又是对应的内置程序，
// 那么 [ai_programs.<程序>] 的 command 和 model_check_command 第一个词必须是换号工具会起的程序（claude / agy）。
import { describe, expect, it } from "vitest";
import { OrchestrationConfigError, loadOrchestrationConfig, type OrchestrationConfigIssue } from "../index.ts";

const OVERRIDE = "/virtual/orca/orchestration.toml";
const ALIAS = "acct-alpha";
const REF = "ref-7731";
const EXTRA_ARG = "--extra-9922";
const WRONG_DIR = "/opt/orca-wrong";
const TAIL_ARG = "--tail-6610";

interface Swap {
  readonly adapter: "agy_swap" | "cswap";
  readonly program: "agy" | "claude_code";
  readonly executable: "agy" | "claude";
  readonly model: string;
}
const AGY_SWAP: Swap = { adapter: "agy_swap", program: "agy", executable: "agy", model: "gemini-4-neon-high" };
const CSWAP: Swap = { adapter: "cswap", program: "claude_code", executable: "claude", model: "claude-sonnet-5-5" };
type Item = "model_check_command" | "command";

const block = (header: string, ...lines: readonly string[]): string => [header, ...lines, ""].join("\n");
const binding = (adapter: string, alias = ALIAS, machineId = "m1"): string => block(
  "[[account_bindings]]", `machine_id = "${machineId}"`, `account_alias = "${alias}"`, `adapter = "${adapter}"`,
  ...(adapter === "custom" ? ['command = "acct-run"'] : [`account_ref = "${REF}"`]), `extra_args = ["${EXTRA_ARG}"]`,
);
const worker = (swap: Swap, account = `"${ALIAS}"`): string => block(
  "[roles.worker]", `ai_program = "${swap.program}"`, `model = "${swap.model}"`, `account_alias = ${account}`,
);
const program = (id: string, item: Item, ...argv: readonly string[]): string =>
  block(`[ai_programs.${id}]`, `${item} = [${argv.map((word) => `"${word}"`).join(", ")}]`);
const wrongProgram = (swap: Swap, item: Item, word: string): string =>
  program(swap.program, item, `${WRONG_DIR}/${word}`, "models", TAIL_ARG);

async function load(...blocks: readonly string[]): Promise<readonly OrchestrationConfigIssue[]> {
  try {
    await loadOrchestrationConfig({ localOverrideToml: blocks.join("\n"), localOverridePath: OVERRIDE });
  } catch (error: unknown) {
    if (error instanceof OrchestrationConfigError) return error.issues;
    throw error;
  }
  return [];
}

const wholeWord = (word: string): RegExp => new RegExp(`(?<![\\w-])${word}(?![\\w-])`, "u");

/** 至少有一条报在本机覆盖的某一行写了东西的地方，说清哪一项、哪个程序、哪个号、写了什么、该写什么。 */
function expectReported(issues: readonly OrchestrationConfigIssue[], blocks: readonly string[], swap: Swap, item: Item, word: string): void {
  const text = issues.map((issue) => `${issue.path} ${issue.message} ${issue.hint}`).join("\n");
  const lines = blocks.join("\n").split("\n");
  expect.soft(issues.some((issue) => issue.source === OVERRIDE && issue.line !== null && (lines[issue.line - 1] ?? "") !== ""), "带文件和行号").toBe(true);
  expect.soft(text, "哪一项配置").toMatch(wholeWord(item));
  expect.soft(text, "哪个程序").toContain(swap.program);
  expect.soft(text, "哪个账号短名").toContain(ALIAS);
  expect.soft(text, "写了什么").toContain(word);
  expect.soft(text, "应该写什么").toMatch(wholeWord(swap.executable));
  expect.soft(text, "或者改用 custom").toMatch(/\bcustom\b/u);
  for (const hidden of [WRONG_DIR, TAIL_ARG, REF, EXTRA_ARG]) expect.soft(text, "不带目录、参数和账号编号").not.toContain(hidden);
}

describe("判法 2、3、6：读配置时就报", () => {
  it.each([AGY_SWAP, CSWAP].flatMap((swap) => (["model_check_command", "command"] as const).map((item) => ({ swap, item, word: "my-tool" }))))(
    "$swap.adapter 的 $item 第一个词换成别的程序",
    async ({ swap, item, word }) => {
      const blocks = [wrongProgram(swap, item, word), worker(swap), binding(swap.adapter)];
      const issues = await load(...blocks);
      expect.soft(issues.length, "读配置要直接失败").toBeGreaterThan(0);
      expectReported(issues, blocks, swap, item, word);
    },
  );

  it.each([
    { swap: AGY_SWAP, word: "agy-helper" },
    { swap: CSWAP, word: "my-claude" },
  ])("判法 1 只整词比较程序名：$swap.adapter 写 $word 算对不上", async ({ swap, word }) => {
    const blocks = [wrongProgram(swap, "model_check_command", word), worker(swap), binding(swap.adapter)];
    const issues = await load(...blocks);
    expect.soft(issues.length, "读配置要直接失败").toBeGreaterThan(0);
    expectReported(issues, blocks, swap, "model_check_command", word);
  });

  it("账号只写在备选上也报", async () => {
    const blocks = [
      wrongProgram(CSWAP, "model_check_command", "my-tool"),
      block("[roles.worker.fallbacks.sonnet_claude_code]", `account_alias = "${ALIAS}"`), binding("cswap"),
    ];
    const issues = await load(...blocks);
    expect.soft(issues.length, "读配置要直接失败").toBeGreaterThan(0);
    expectReported(issues, blocks, CSWAP, "model_check_command", "my-tool");
  });

  it("账号是账号池里的一个也报", async () => {
    const blocks = [
      wrongProgram(AGY_SWAP, "command", "my-tool"), worker(AGY_SWAP, `["acct-free", "${ALIAS}"]`),
      binding("custom", "acct-free"), binding("agy_swap"),
    ];
    const issues = await load(...blocks);
    expect.soft(issues.length, "读配置要直接失败").toBeGreaterThan(0);
    expectReported(issues, blocks, AGY_SWAP, "command", "my-tool");
  });

  it("换号账号只绑在远端那台上也报", async () => {
    const blocks = [wrongProgram(AGY_SWAP, "model_check_command", "my-tool"), worker(AGY_SWAP), binding("agy_swap", ALIAS, "box2-core-id")];
    const issues = await load(...blocks);
    expect.soft(issues.length, "读配置要直接失败").toBeGreaterThan(0);
    expectReported(issues, blocks, AGY_SWAP, "model_check_command", "my-tool");
  });
});

describe("照旧能用：读配置不拦", () => {
  it.each([AGY_SWAP, CSWAP].flatMap((swap) => ["", "/opt/x/"].map((dir) => ({ swap, dir, written: dir === "" ? "只写程序名" : "写完整路径" }))))(
    "$swap.adapter 的两项命令$written",
    async ({ swap, dir }) => {
      const commands = block(
        `[ai_programs.${swap.program}]`, `command = ["${dir}${swap.executable}"]`, `model_check_command = ["${dir}${swap.executable}", "models"]`,
      );
      expect(await load(commands, worker(swap), binding(swap.adapter))).toEqual([]);
    },
  );

  const BOTH_WRONG = block("[ai_programs.agy]", 'command = ["my-tool"]', 'model_check_command = ["printf", "%s", "gemini-4-neon-high"]');

  it("默认配置加换号账号", async () => {
    expect(await load(worker(AGY_SWAP), binding("agy_swap"))).toEqual([]);
  });

  it("角色没配账号", async () => {
    expect(await load(BOTH_WRONG, binding("agy_swap"))).toEqual([]);
  });

  it.each(["custom", "default"])("账号用 %s 换号适配", async (adapter) => {
    const bound = adapter === "default"
      ? block("[[account_bindings]]", 'machine_id = "m1"', `account_alias = "${ALIAS}"`, 'adapter = "default"')
      : binding(adapter);
    expect(await load(BOTH_WRONG, worker(AGY_SWAP), bound)).toEqual([]);
  });

  it("custom 适配的 AI 程序不归这道检查管（起人时因适配对不上被拒，照旧）", async () => {
    const custom = block(
      "[ai_programs.wrapped]", 'mode = "cli"', 'adapter = "custom"', 'command = ["my-tool"]', 'model_vendor_rules = { claude = "anthropic" }',
    );
    const role = worker({ ...CSWAP, program: "claude_code" }).replace('"claude_code"', '"wrapped"');
    expect(await load(custom, role, binding("cswap"))).toEqual([]);
  });
});
