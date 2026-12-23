import { parseJson, type AiProgramEntry, type RoleEntry, type ToolPolicy } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { renderRoleLaunchAssets } from "./index.ts";

// #1463 验收测试：agy 三种角色的权限规则要写成 agy 认得的样子，意思不变。
// 全部从渲染出来的 settingsJson 查，不看 policies.ts 内部怎么写。
// 判断函数照 agy 官方权限说明写（https://antigravity.google/docs/permissions.md）：
// 命令按词比前缀；regex: 每个词各自整个匹配；带重定向、命令替换的行不比前缀，要整行对上，否则问人。
// 说明里讲「简单重定向按前缀放行」，1.6.3 实测是问人，这里照实测。

type Verdict = "放行" | "问人" | "拒绝";

const SettingsSchema = z.looseObject({
  agentMode: z.string(),
  toolPermission: z.string(),
  permissions: z.object({
    allow: z.array(z.string()),
    deny: z.array(z.string()),
    ask: z.array(z.string()).default([]),
  }),
});

const PROGRAM: AiProgramEntry = {
  id: "agy",
  mode: "cli",
  defaultMachine: "m1",
  adapter: "builtin:agy",
  modelVendorRules: { gemini: "google" },
  statusReporting: "osc7501",
};

const ROLES: readonly ToolPolicy[] = ["read_only", "verifier", "worker"];

/** `extra` 走展开传进去：`agyHooks` 从类型里去掉以后，这份测试照样编得过。 */
function renderSettings(toolPolicy: ToolPolicy, extra: Readonly<Record<string, unknown>> = {}): z.infer<typeof SettingsSchema> {
  const role: RoleEntry = {
    id: "lead",
    layer: 2,
    displayName: "lead",
    summary: "Acts as lead.",
    invocation: PROGRAM.mode,
    aiProgram: PROGRAM.id,
    model: "gemini-4-neon-high",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy,
  };
  const input = {
    role,
    program: PROGRAM,
    roleDirPath: "/private/role",
    settingsFilePath: "/private/role/settings.json",
    cwd: "/workspace/repo",
    ...extra,
  };
  return parseJson(renderRoleLaunchAssets(input).settingsJson, SettingsSchema);
}

interface CommandLine {
  readonly raw: string;
  /** 按 `&&`、`||`、`;`、`|` 切开的每一段，段里是一个个词。 */
  readonly segments: readonly (readonly string[])[];
  /** 有重定向或命令替换：只认整行对上的规则。 */
  readonly wholeLineOnly: boolean;
}

const QUOTED_HEREDOC = /<<'(\w+)'\n[\s\S]*\n\1$/u;
const TOKEN = /(?<space>\s+)|(?<separator>&&|\|\||[;|])|(?<hidden>\$\(|`|[<>]\(|\d*>{1,2}|"[^"]*(?:\$\(|`)[^"]*")|(?<word>(?:[\w@%+=:,./-]|'[^']*'|"[^"$`\\]*")+)/uy;

function parseCommandLine(raw: string): CommandLine {
  const line = raw.replace(QUOTED_HEREDOC, "").trim();
  const segments: string[][] = [[]];
  let position = 0;
  while (position < line.length) {
    TOKEN.lastIndex = position;
    const groups = TOKEN.exec(line)?.groups;
    if (groups === undefined) throw new Error(`认不得的命令写法：${line.slice(position)}`);
    if (groups["hidden"] !== undefined) return { raw, segments: [], wholeLineOnly: true };
    if (groups["separator"] !== undefined) segments.push([]);
    if (groups["word"] !== undefined) segments.at(-1)?.push(groups["word"].replaceAll(/['"]/gu, ""));
    position = TOKEN.lastIndex;
  }
  return { raw, segments, wholeLineOnly: false };
}

interface CommandRule {
  readonly matchesWords: (words: readonly string[]) => boolean;
  readonly matchesWholeLine: (raw: string) => boolean;
}

function splitRule(rule: string): { readonly action: string; readonly target: string } {
  const groups = /^(?<action>command|read_file|write_file)\((?<target>.+)\)$/u.exec(rule)?.groups;
  const action = groups?.["action"];
  const target = groups?.["target"];
  if (action === undefined || target === undefined) throw new Error(`认不得的规则：${rule}`);
  return { action, target };
}

function parseCommandRule(target: string): CommandRule {
  if (target === "*") return { matchesWords: () => true, matchesWholeLine: () => true };
  const isRegex = target.startsWith("regex:");
  const body = isRegex ? target.slice("regex:".length) : target;
  if (!isRegex && body.includes("*")) throw new Error(`认不得的规则：command(${target})`);
  const toPattern = (text: string): RegExp => new RegExp(`^(?:${isRegex ? text : text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, "\\$&")})$`, "u");
  const patterns = body.split(/\s+/u).map(toPattern);
  const wholeLine = toPattern(body);
  return {
    matchesWords: (words) => patterns.every((pattern, index) => pattern.test(words[index] ?? "")),
    matchesWholeLine: (raw) => wholeLine.test(raw),
  };
}

function judgeCommand(settings: z.infer<typeof SettingsSchema>, raw: string): Verdict {
  const { allow, ask, deny } = settings.permissions;
  const line = parseCommandLine(raw);
  const commandRules = (rules: readonly string[]): readonly CommandRule[] =>
    rules.map(splitRule).filter((rule) => rule.action === "command").map((rule) => parseCommandRule(rule.target));
  const [allowRules, askRules, denyRules] = [commandRules(allow), commandRules(ask), commandRules(deny)];
  const covers = (rules: readonly CommandRule[], words: readonly string[]): boolean => rules.some((rule) => rule.matchesWords(words));
  const touches = (rules: readonly CommandRule[]): boolean =>
    rules.some((rule) => rule.matchesWholeLine(raw)) || line.segments.some((words) => covers(rules, words));
  if (touches(denyRules)) return "拒绝";
  if (touches(askRules)) return "问人";
  if (allowRules.some((rule) => rule.matchesWholeLine(raw))) return "放行";
  return !line.wholeLineOnly && line.segments.every((words) => covers(allowRules, words)) ? "放行" : "问人";
}

/** 改文件只看整类规则；没写规则是「问人」，工作目录里由 agy 自己的默认处理。 */
function judgeWrite(settings: z.infer<typeof SettingsSchema>): Verdict {
  const { allow, deny } = settings.permissions;
  const coversAll = (rules: readonly string[]): boolean =>
    rules.map(splitRule).some((rule) => rule.action === "write_file" && rule.target === "*");
  if (coversAll(deny)) return "拒绝";
  return coversAll(allow) ? "放行" : "问人";
}

/** 判断函数报的错写进结果里，让用例红在断言上，一眼看到是哪条规则。 */
function outcome(judge: () => Verdict): string {
  try {
    return judge();
  } catch (error) {
    return `报错：${error instanceof Error ? error.message : String(error)}`;
  }
}

type Judged = readonly (readonly [command: string, verdict: string])[];

function judgeAll(toolPolicy: ToolPolicy, commands: readonly string[]): Judged {
  const settings = renderSettings(toolPolicy);
  return commands.map((command) => [command, outcome(() => judgeCommand(settings, command))]);
}

function all(commands: readonly string[], verdict: Verdict): Judged {
  return commands.map((command) => [command, verdict]);
}

function withAllow(...allow: readonly string[]): z.infer<typeof SettingsSchema> {
  return { agentMode: "", toolPermission: "request-review", permissions: { allow: [...allow], ask: [], deny: [] } };
}

const HANDOFF = [
  "orca handoff <<'EOF'",
  "反引号 `touch a`、$(touch b)、\"双引号\"、it's 单引号、a > b && c | d",
  "",
  "第二行",
  "EOF",
].join("\n");

const HIDES_OTHER_COMMANDS = [
  "orca status > out.txt",
  "orca status >> out.txt",
  "orca status | tee out.txt",
  "orca status && touch out.txt",
  "orca say $(touch out.txt)",
  "orca say \"$(touch out.txt)\"",
  "orca say `touch out.txt`",
];

describe("#1463 agy 规则的写法", () => {
  it.each(ROLES)("%s：命令规则不用星号当通配，工具的放行和拒绝都带括号", (toolPolicy) => {
    const { allow, ask, deny } = renderSettings(toolPolicy).permissions;
    const wrong = [...allow, ...ask, ...deny].filter((rule) => {
      const command = /^command\((?<target>.*)\)$/u.exec(rule)?.groups?.["target"];
      if (command === undefined) return !/^\w+\(.+\)$/u.test(rule);
      return command !== "*" && !command.startsWith("regex:") && command.includes("*");
    });
    expect(wrong).toEqual([]);
  });

  it.each(ROLES)("%s：设置里没有 hooks，传了 agyHooks 也没有", (toolPolicy) => {
    const withHooks = renderSettings(toolPolicy, { agyHooks: { PreToolUse: [] } });
    expect(withHooks).not.toHaveProperty("hooks");
    expect(withHooks).toEqual(renderSettings(toolPolicy));
  });
});

describe("#1463 agy 的启动模式", () => {
  // agy 1.6.3 不认 toolPermission: "auto"，带着它直接拒绝启动。工人跟 Claude 的 acceptEdits 同一个意思：改文件不问，没放行的命令要问。
  it.each([
    ["read_only", "", "request-review"],
    ["verifier", "", "request-review"],
    ["worker", "accept-edits", "request-review"],
  ] as const)("%s：agentMode 是「%s」，toolPermission 是 %s", (toolPolicy, agentMode, toolPermission) => {
    const settings = renderSettings(toolPolicy);
    expect([settings.agentMode, settings.toolPermission]).toEqual([agentMode, toolPermission]);
  });
});

describe("#1463 只读角色", () => {
  it("只有 orca 不问人，就地写内容的 handoff 也不问", () => {
    const commands = ["orca", "orca status", "orca done --issue 1", "orca status && orca ls", HANDOFF];
    expect(judgeAll("read_only", commands)).toEqual(all(commands, "放行"));
  });

  it("搭在 orca 后面的别的命令、写文件，和别的命令，都问人", () => {
    const commands = [...HIDES_OTHER_COMMANDS, "orca-other status", "git status", "pnpm test", "touch out.txt"];
    expect(judgeAll("read_only", commands)).toEqual(all(commands, "问人"));
  });

  it("改文件直接拒绝", () => {
    expect(outcome(() => judgeWrite(renderSettings("read_only")))).toBe("拒绝");
  });
});

describe("#1463 验收角色", () => {
  it("orca、跑测试、改文件不问人，test:unit 这类也算跑测试", () => {
    const commands = [
      "orca status", HANDOFF, "pnpm test", "pnpm test packages/charters", "pnpm test:unit",
      "pnpm run test", "pnpm run test:unit packages/charters", "pnpm test && orca status",
    ];
    expect(judgeAll("verifier", commands)).toEqual(all(commands, "放行"));
    expect(outcome(() => judgeWrite(renderSettings("verifier")))).toBe("放行");
  });

  it("别的命令，和藏在跑测试后面的命令，都问人", () => {
    const commands = [
      ...HIDES_OTHER_COMMANDS, "git status", "pnpm install", "pnpm run build", "pnpm test > out.txt",
      "pnpm test $(touch out.txt)", "pnpm test$(touch out.txt)", "pnpm run test:unit `touch out.txt`", "pnpm test && touch out.txt",
    ];
    expect(judgeAll("verifier", commands)).toEqual(all(commands, "问人"));
  });

  it("推送一律拒绝", () => {
    const commands = [
      "git push", "git push origin topic", "git push --force-with-lease origin topic", "orca status && git push", "pnpm test; git push origin topic",
    ];
    expect(judgeAll("verifier", commands)).toEqual(all(commands, "拒绝"));
  });
});

const WORKER_GIT_SUBCOMMANDS = [
  "status", "diff", "log", "show", "blame", "ls-files", "rev-parse", "merge-base", "add", "commit", "restore",
  "switch", "checkout", "branch", "stash", "fetch", "rebase", "worktree list",
];

describe("#1463 工人角色", () => {
  it("orca、pnpm、点名的 git 子命令不问人", () => {
    const commands = [
      "orca status", HANDOFF, "pnpm install", "pnpm run check", "git add . && git commit -m 'fix: a b'",
      ...WORKER_GIT_SUBCOMMANDS.flatMap((name) => [`git ${name}`, `git ${name} --quiet`]),
    ];
    expect(judgeAll("worker", commands)).toEqual(all(commands, "放行"));
  });

  it("没点名的 git 子命令、别的命令，和藏在里面的命令，都问人", () => {
    const commands = [
      ...HIDES_OTHER_COMMANDS, "git", "git config user.name a", "git remote -v", "git reset --hard", "git clean -fd",
      "git worktree add ../a", "git worktree remove ../a", "git merge topic", "git statusx", "git log $(touch out.txt)",
      "git log > out.txt", "gitk", "pnpmx a", "touch out.txt",
    ];
    expect(judgeAll("worker", commands)).toEqual(all(commands, "问人"));
  });

  it("推送一次都不自动放行，强推写在哪都一样", () => {
    const commands = [
      "git push", "git push origin topic", "git push origin topic --force", "git push origin +topic", "git push --force-with-lease",
      "git commit -m a && git push origin topic", "git push origin $(git branch --show-current)",
    ];
    const settings = renderSettings("worker");
    const notHeld = commands.map((command) => [command, outcome(() => judgeCommand(settings, command))]).filter(([, verdict]) => verdict !== "问人" && verdict !== "拒绝");
    expect(notHeld).toEqual([]);
  });

  // 单看每条放行规则，不让拒绝规则替它遮住；只比前两个词，`command(git push origin)` 这种也抓得到。
  it("放行名单里没有一条盖得住 git push", () => {
    const { allow } = renderSettings("worker").permissions;
    const coversPush = (rule: string): boolean => {
      const firstTwoWords = rule.replace(/^(command\((?:regex:)?\S+\s+\S+)\s.*\)$/u, "$1)");
      return outcome(() => judgeCommand(withAllow(firstTwoWords), "git push")) !== "问人";
    };
    expect(allow.filter(coversPush)).toEqual([]);
  });

  it("--force 开头的强推一律拒绝，--force-with-lease 也算", () => {
    const commands = [
      "git push --force", "git push --force origin topic", "git push --force-with-lease", "git push --force-with-lease=topic:abc origin topic",
      "git push --force-if-includes origin topic", "git status && git push --force origin topic",
    ];
    expect(judgeAll("worker", commands)).toEqual(all(commands, "拒绝"));
  });
});

describe("判断函数自己", () => {

  it.each(["command(orca *)", "command(git push*)", "write_file", "edit_file", "edit_file(*)", "orca"])("认不得 %s 就报错，不当成没匹配", (rule) => {
    expect(() => judgeCommand(withAllow(rule), "orca status")).toThrow("认不得的规则");
  });

  it("认不得的命令写法也报错", () => {
    expect(() => judgeCommand(withAllow("command(orca)"), "orca status & touch a")).toThrow("认不得的命令写法");
  });

  it("前缀按词比；regex 太宽会把命令替换整行放过去", () => {
    expect(judgeCommand(withAllow("command(git push)"), "git push --force")).toBe("放行");
    expect(judgeCommand(withAllow("command(git push)"), "git pushx")).toBe("问人");
    expect(judgeCommand(withAllow("command(regex:pnpm test.*)"), "pnpm test $(touch a)")).toBe("放行");
  });
});
