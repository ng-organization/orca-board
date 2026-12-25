import {
  parseJson,
  type AiProgramAdapter,
  type AiProgramEntry,
  type AiProgramMode,
  type RoleEntry,
  type ToolPolicy,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { renderRoleLaunchAssets, type RenderedRoleLaunchAssets } from "./index.ts";

// 工人推自己分支的名单测试：全部经公开入口 renderRoleLaunchAssets 查渲染结果，不读源码文本。
// 约定 RenderRoleAssetsInput 接收可选布尔项 rolePushGuard 与可选字符串 roleBranch：
//   - rolePushGuard 为 true：目标机器上的 git 替身已确认会拦截角色的越界推送；
//   - Claude 工人不看 roleBranch，rolePushGuard 为 true 时放开带保护的强推（无分支名时由替身拒）；
//   - agy 工人仅在 rolePushGuard 为 true 且 roleBranch 非空时，对推自己那条分支的三种固定整句免问；
//   - 其余情形（替身未装或旧版、agy 缺分支名、或验收与只读角色）渲染结果跟今天一字不差。

type Decision = "放行" | "问人" | "拒绝";

interface PermissionsBlock {
  readonly allow: readonly string[];
  readonly deny: readonly string[];
  readonly ask: readonly string[];
}

const PermissionsDocSchema = z.looseObject({
  permissions: z.object({
    allow: z.array(z.string()),
    deny: z.array(z.string()),
    ask: z.array(z.string()).default([]),
  }),
});

function buildProgram(
  id: string,
  adapter: AiProgramAdapter,
  mode: AiProgramMode,
  command?: readonly string[],
): AiProgramEntry {
  return {
    id,
    mode,
    defaultMachine: "m1",
    adapter,
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai", acme: "acme" },
    statusReporting:
      adapter === "custom" || adapter === "builtin:gemini_app" ? "unknown" : "osc7501",
    ...(command !== undefined ? { command: [...command] } : {}),
  };
}

const CLAUDE_PROGRAM = buildProgram("claude_code", "builtin:claude_code", "cli");
const AGY_PROGRAM = buildProgram("agy", "builtin:agy", "cli");
const ALL_PROGRAMS: readonly { readonly program: AiProgramEntry; readonly model: string }[] = [
  { program: CLAUDE_PROGRAM, model: "claude-sonnet-5-5" },
  { program: AGY_PROGRAM, model: "gemini-4-neon-high" },
  { program: buildProgram("codex", "builtin:codex", "cli"), model: "gpt-5.5-codex" },
  {
    program: buildProgram("gemini_app", "builtin:gemini_app", "gemini_app"),
    model: "gemini-4-neon-high",
  },
  {
    program: buildProgram("custom_cli", "custom", "cli", ["custom-ai", "--model", "{model}"]),
    model: "acme-coder-1",
  },
];

function buildRole(
  toolPolicy: ToolPolicy,
  program: AiProgramEntry,
  model: string,
  overrides: Partial<RoleEntry> = {},
): RoleEntry {
  return {
    id: toolPolicy === "worker" ? "worker" : toolPolicy === "verifier" ? "verifier" : "reviewer",
    layer: toolPolicy === "verifier" ? 1 : 2,
    displayName: `${toolPolicy} sample`,
    summary: `Sample ${toolPolicy} role.`,
    invocation: program.mode,
    aiProgram: program.id,
    model,
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: toolPolicy === "worker",
    toolPolicy,
    ...overrides,
  };
}

function renderAssets(
  role: RoleEntry,
  program: AiProgramEntry,
  extra: Readonly<Record<string, unknown>> = {},
): RenderedRoleLaunchAssets {
  const input = {
    role,
    program,
    roleDirPath: "/private/orca-role-push",
    settingsFilePath: "/private/orca-role-push/role-settings.json",
    cwd: "/srv/trees/feat-own",
    ...extra,
  };
  return renderRoleLaunchAssets(input);
}

function readPermissions(
  toolPolicy: ToolPolicy,
  program: AiProgramEntry,
  extra: Readonly<Record<string, unknown>> = {},
  roleOverrides: Partial<RoleEntry> = {},
): PermissionsBlock {
  const model =
    program.adapter === "builtin:claude_code" ? "claude-sonnet-5-5" : "gemini-4-neon-high";
  const assets = renderAssets(buildRole(toolPolicy, program, model, roleOverrides), program, extra);
  return parseJson(assets.settingsJson, PermissionsDocSchema).permissions;
}

interface ParsedCommand {
  readonly raw: string;
  readonly segments: readonly string[];
  readonly wordsBySegment: readonly (readonly string[])[];
  readonly unsafeShellSyntax: boolean;
}

const SHELL_PART_RE =
  /(?<ws>[^\S\n]+)|(?<op>&&|\|\||[;|&\n])|(?<unsafe>\$\(|`|[<>]\(|\d*>{1,2}|"[^"]*(?:\$\(|`)[^"]*")|(?<token>(?:[\w@%+=:,./-]|'[^']*'|"[^"$`\\]*")+)/uy;

function splitShellCommand(raw: string): ParsedCommand {
  const line = raw.trim();
  const wordGroups: string[][] = [[]];
  let idx = 0;
  while (idx < line.length) {
    SHELL_PART_RE.lastIndex = idx;
    const groups = SHELL_PART_RE.exec(line)?.groups;
    if (groups === undefined) {
      throw new Error(`未支持的命令语法：${line.slice(idx)}`);
    }
    if (groups["unsafe"] !== undefined) {
      return { raw, segments: [], wordsBySegment: [], unsafeShellSyntax: true };
    }
    if (groups["op"] !== undefined) {
      wordGroups.push([]);
    }
    const token = groups["token"];
    if (token !== undefined) {
      wordGroups.at(-1)?.push(token.replaceAll(/['"]/gu, ""));
    }
    idx = SHELL_PART_RE.lastIndex;
  }
  return {
    raw,
    segments: wordGroups.map((words) => words.join(" ")),
    wordsBySegment: wordGroups,
    unsafeShellSyntax: false,
  };
}

function escapeGlobPart(text: string): string {
  return text
    .replaceAll(/[\\^$.+?()[\]{}|]/gu, "\\$&")
    .replaceAll("*", ".*");
}

function compileClaudeBashRule(rule: string): RegExp | null {
  if (rule === "Bash") return /^[\s\S]*$/u;
  if (!rule.startsWith("Bash(")) return null;
  const spec = /^Bash\((?<spec>.+)\)$/u.exec(rule)?.groups?.["spec"];
  if (spec === undefined || spec.trim() === "") {
    throw new Error(`非法的 Claude Bash 规则：${rule}`);
  }
  if (spec === "*") return /^[\s\S]*$/u;
  if (spec.endsWith(" *") || spec.endsWith(":*")) {
    const stem = spec.slice(0, -2);
    return new RegExp(`^${escapeGlobPart(stem)}(?: .*)?$`, "u");
  }
  return new RegExp(`^${escapeGlobPart(spec)}$`, "u");
}

function evaluateClaudeBash(permissions: PermissionsBlock, raw: string): Decision {
  const parsed = splitShellCommand(raw);
  const compileList = (rules: readonly string[]): readonly RegExp[] =>
    rules.flatMap((rule) => {
      const compiled = compileClaudeBashRule(rule);
      return compiled === null ? [] : [compiled];
    });
  const allow = compileList(permissions.allow);
  const ask = compileList(permissions.ask);
  const deny = compileList(permissions.deny);
  const hitsAny = (patterns: readonly RegExp[]): boolean =>
    patterns.some((re) => re.test(raw)) ||
    parsed.segments.some((seg) => patterns.some((re) => re.test(seg)));
  if (hitsAny(deny)) return "拒绝";
  if (hitsAny(ask) || parsed.unsafeShellSyntax) return "问人";
  return parsed.segments.every((seg) => allow.some((re) => re.test(seg))) ? "放行" : "问人";
}

interface AgyRuleMatcher {
  readonly byWords: (words: readonly string[]) => boolean;
  readonly byLine: (raw: string) => boolean;
}

function compileAgyCommandRule(rule: string): AgyRuleMatcher | null {
  const match = /^(?<kind>command|read_file|write_file)\((?<spec>.+)\)$/u.exec(rule)?.groups;
  const kind = match?.["kind"];
  const spec = match?.["spec"];
  if (kind === undefined || spec === undefined) {
    throw new Error(`非法的 agy 权限规则：${rule}`);
  }
  if (kind !== "command") return null;
  if (spec === "*") {
    return {
      byWords: () => true,
      byLine: () => true,
    };
  }
  const isRegex = spec.startsWith("regex:");
  const expr = isRegex ? spec.slice("regex:".length) : spec;
  if (!isRegex && expr.includes("*")) {
    throw new Error(`agy 非正则命令规则不能写星号：${rule}`);
  }
  const wordRegex = (part: string): RegExp =>
    new RegExp(`^(?:${isRegex ? part : part.replaceAll(/[\\^$.*+?()[\]{}|]/gu, "\\$&")})$`, "u");
  const parts = expr.split(/\s+/u).map(wordRegex);
  const fullLine = wordRegex(expr);
  return {
    byWords: (words) => parts.every((re, i) => re.test(words[i] ?? "")),
    byLine: (raw) => fullLine.test(raw),
  };
}

function evaluateAgyCommand(permissions: PermissionsBlock, raw: string): Decision {
  const parsed = splitShellCommand(raw);
  const compileList = (rules: readonly string[]): readonly AgyRuleMatcher[] =>
    rules.flatMap((rule) => {
      const compiled = compileAgyCommandRule(rule);
      return compiled === null ? [] : [compiled];
    });
  const allow = compileList(permissions.allow);
  const ask = compileList(permissions.ask);
  const deny = compileList(permissions.deny);
  const hitsAny = (list: readonly AgyRuleMatcher[]): boolean =>
    list.some((m) => m.byLine(raw)) ||
    parsed.wordsBySegment.some((words) => list.some((m) => m.byWords(words)));
  if (hitsAny(deny)) return "拒绝";
  if (hitsAny(ask)) return "问人";
  if (allow.some((m) => m.byLine(raw))) return "放行";
  if (parsed.unsafeShellSyntax) return "问人";
  return parsed.wordsBySegment.every((words) => allow.some((m) => m.byWords(words)))
    ? "放行"
    : "问人";
}

function judgeBatch(
  permissions: PermissionsBlock,
  commands: readonly string[],
  evaluate: (block: PermissionsBlock, cmd: string) => Decision,
): readonly (readonly [string, Decision])[] {
  return commands.map((cmd) => [cmd, evaluate(permissions, cmd)]);
}

function expectedBatch(
  commands: readonly string[],
  decision: Decision,
): readonly (readonly [string, Decision])[] {
  return commands.map((cmd) => [cmd, decision]);
}

const ALLOWED_CLAUDE_WORKER_PUSH_SAMPLES: readonly string[] = [
  "git push",
  "git push origin feat/own",
  "git push -u origin feat/own",
  "git push --set-upstream origin feat/own",
  "git push --force-with-lease",
  "git push --force-with-lease origin feat/own",
  "git push --force-with-lease=feat/own origin feat/own",
  "git push --force-with-lease=feat/own:0123456789abcdef origin feat/own",
  "git push --force-with-lease --force-if-includes origin feat/own",
  "git push origin feat/own --force-with-lease",
  "git fetch origin && git rebase origin/main && git push --force-with-lease origin feat/own",
];

const ALLOWED_AGY_OWN_BRANCH_SAMPLES: readonly string[] = [
  "git push origin feat/own",
  "git push -u origin feat/own",
  "git push --force-with-lease origin feat/own",
  "git fetch origin && git rebase origin/main && git push origin feat/own",
  "git fetch origin && git rebase origin/main && git push -u origin feat/own",
  "git fetch origin && git rebase origin/main && git push --force-with-lease origin feat/own",
];

const NON_ALLOWED_AGY_PUSH_SAMPLES: readonly string[] = [
  "git push",
  "git push origin feat/other",
  "git push -u origin feat/other",
  "git push origin main",
  "git push origin feat/own-2",
  "git push origin feat/own/x",
  "git push -u origin feat/own-2",
  "git push --force-with-lease origin feat/own/x",
  "git push origin feat/own:feat/other",
  "git push origin HEAD:feat/own",
  "git push origin feat/own feat/other",
  "git push -u origin feat/own feat/other",
  "git push --force-with-lease origin feat/own feat/other",
  "git push origin feat/own v1.0",
  "git push origin feat/own --tags",
  "git push -u origin feat/own --tags",
  "git push --tags origin feat/own",
  "git push upstream feat/own",
  "git push https://example.com/org/repo.git feat/own",
  "git push /srv/repos/remote.git feat/own",
  "git push origin feat/own && git push origin feat/other",
  "git push origin feat/own; git push",
  "git push origin feat/own && touch out.txt",
  "git push origin feat/own; git reset --hard",
  "git push origin feat/own > out.txt",
  "git push origin $(echo feat/own)",
  "git push origin `echo feat/own`",
  "git push --force-with-lease",
  "git push --force-with-lease origin feat/other",
  "git push --force-with-lease=feat/other origin feat/other",
];

const DENIED_FORCE_PUSH_SAMPLES: readonly string[] = [
  "git push --force",
  "git push --force origin feat/own",
  "git push --force origin main",
  "git status && git push --force origin feat/own",
];

describe("命令权限判定器自身校对", () => {
  it("Claude 的空格星号按词边界放过 --force-with-lease，紧贴星号会把 --force-with-lease 一并拦下", () => {
    const tight: PermissionsBlock = {
      allow: ["Bash(git *)"],
      deny: ["Bash(git push --force*)"],
      ask: [],
    };
    const wordBounded: PermissionsBlock = {
      allow: ["Bash(git *)"],
      deny: ["Bash(git push --force *)"],
      ask: [],
    };
    expect(evaluateClaudeBash(tight, "git push --force-with-lease origin feat/own")).toBe("拒绝");
    expect(evaluateClaudeBash(wordBounded, "git push --force")).toBe("拒绝");
    expect(evaluateClaudeBash(wordBounded, "git push --force origin feat/own")).toBe("拒绝");
    expect(evaluateClaudeBash(wordBounded, "git push --force-with-lease origin feat/own")).toBe(
      "放行",
    );
  });

  it("agy 按词前缀比对：整句放行配后续词问人可拦住多余参数，且正则转义后不误放近邻分支", () => {
    const branchScoped: PermissionsBlock = {
      allow: [
        "command(regex:git push origin feat/a\\.b\\+c)",
        "command(regex:git push (?:-u|--force-with-lease) origin feat/a\\.b\\+c)",
      ],
      ask: [
        "command(regex:git push origin feat/a\\.b\\+c .+)",
        "command(regex:git push (?:-u|--force-with-lease) origin feat/a\\.b\\+c .+)",
      ],
      deny: ["command(git push --force)"],
    };
    expect(evaluateAgyCommand(branchScoped, "git push origin feat/a.b+c")).toBe("放行");
    expect(evaluateAgyCommand(branchScoped, "git push -u origin feat/a.b+c")).toBe("放行");
    expect(
      evaluateAgyCommand(branchScoped, "git push --force-with-lease origin feat/a.b+c"),
    ).toBe("放行");
    expect(evaluateAgyCommand(branchScoped, "git push origin feat/a.b+c --tags")).toBe("问人");
    expect(evaluateAgyCommand(branchScoped, "git push origin feat/aXb+c")).toBe("问人");
    expect(evaluateAgyCommand(branchScoped, "git push origin $(echo feat/a.b+c)")).toBe("问人");
    expect(evaluateAgyCommand(branchScoped, "git push --force origin feat/a.b+c")).toBe("拒绝");
  });
});

describe("替身装着且会拒时，Claude 工人不看 roleBranch 放开推送名单，裸强推照旧拒绝", () => {
  it("Claude 工人（含派生工人）在 roleBranch 省略、空串或有值时均直接放行推送与 --force-with-lease，且三者渲染结果一致", () => {
    const role = buildRole("worker", CLAUDE_PROGRAM, "claude-sonnet-5-5");
    const withoutBranch = renderAssets(role, CLAUDE_PROGRAM, { rolePushGuard: true });
    const withEmptyBranch = renderAssets(role, CLAUDE_PROGRAM, {
      rolePushGuard: true,
      roleBranch: "",
    });
    const withNamedBranch = renderAssets(role, CLAUDE_PROGRAM, {
      rolePushGuard: true,
      roleBranch: "feat/own",
    });
    expect(withEmptyBranch).toEqual(withoutBranch);
    expect(withNamedBranch).toEqual(withoutBranch);

    const workerPerms = parseJson(withoutBranch.settingsJson, PermissionsDocSchema).permissions;
    const derivedPerms = readPermissions(
      "worker",
      CLAUDE_PROGRAM,
      { rolePushGuard: true },
      { id: "worker_complex", rootRoleId: "worker" },
    );
    expect(
      judgeBatch(workerPerms, ALLOWED_CLAUDE_WORKER_PUSH_SAMPLES, evaluateClaudeBash),
    ).toEqual(expectedBatch(ALLOWED_CLAUDE_WORKER_PUSH_SAMPLES, "放行"));
    expect(
      judgeBatch(derivedPerms, ALLOWED_CLAUDE_WORKER_PUSH_SAMPLES, evaluateClaudeBash),
    ).toEqual(expectedBatch(ALLOWED_CLAUDE_WORKER_PUSH_SAMPLES, "放行"));
  });

  it("Claude 工人照旧拒绝裸 --force 强推，且禁读密钥条款与未放行命令边界完整保留", () => {
    const guarded = readPermissions("worker", CLAUDE_PROGRAM, {
      rolePushGuard: true,
      roleBranch: "feat/own",
    });
    const baseline = readPermissions("worker", CLAUDE_PROGRAM);
    expect(judgeBatch(guarded, DENIED_FORCE_PUSH_SAMPLES, evaluateClaudeBash)).toEqual(
      expectedBatch(DENIED_FORCE_PUSH_SAMPLES, "拒绝"),
    );
    expect(guarded.deny.filter((rule) => rule.startsWith("Read("))).toEqual(
      baseline.deny.filter((rule) => rule.startsWith("Read(")),
    );
    expect(evaluateClaudeBash(guarded, "curl https://example.invalid")).toBe("问人");
  });
});

describe("替身装着且会拒、且给了非空 roleBranch 时，agy 工人只对推自己那条分支的整句免问", () => {
  it("agy 工人（含继承工人的派生角色）仅对推自己那条分支的三种整句及前接 fetch / rebase 的组合放行", () => {
    const extra = { rolePushGuard: true, roleBranch: "feat/own" };
    const workerPerms = readPermissions("worker", AGY_PROGRAM, extra);
    const derivedPerms = readPermissions("worker", AGY_PROGRAM, extra, {
      id: "worker_complex",
      rootRoleId: "worker",
    });
    expect(judgeBatch(workerPerms, ALLOWED_AGY_OWN_BRANCH_SAMPLES, evaluateAgyCommand)).toEqual(
      expectedBatch(ALLOWED_AGY_OWN_BRANCH_SAMPLES, "放行"),
    );
    expect(judgeBatch(derivedPerms, ALLOWED_AGY_OWN_BRANCH_SAMPLES, evaluateAgyCommand)).toEqual(
      expectedBatch(ALLOWED_AGY_OWN_BRANCH_SAMPLES, "放行"),
    );
  });

  it("推自己分支的整句后面再接要问人的命令、或带 > 写文件：一律问人", () => {
    const perms = readPermissions("worker", AGY_PROGRAM, {
      rolePushGuard: true,
      roleBranch: "feat/own",
    });
    const commands = [
      "git push origin feat/own && touch out.txt",
      "git push -u origin feat/own; git reset --hard",
      "git push --force-with-lease origin feat/own | tee out.txt",
      "git push origin feat/own\ntouch out.txt",
      "git push -u origin feat/own & touch out.txt",
      "git push --force-with-lease origin feat/own $(touch out.txt)",
      "git push origin feat/own > out.txt",
    ];
    expect(judgeBatch(perms, commands, evaluateAgyCommand)).toEqual(expectedBatch(commands, "问人"));
  });

  it("分支名含特殊字符（如 feat/a.b+c）时按字面转义：推自己放行，点号与加号匹配到的近邻名不放行", () => {
    const perms = readPermissions("worker", AGY_PROGRAM, {
      rolePushGuard: true,
      roleBranch: "feat/a.b+c",
    });
    const ownCommands = [
      "git push origin feat/a.b+c",
      "git push -u origin feat/a.b+c",
      "git push --force-with-lease origin feat/a.b+c",
    ];
    expect(judgeBatch(perms, ownCommands, evaluateAgyCommand)).toEqual(
      expectedBatch(ownCommands, "放行"),
    );

    const lookalikes = [
      "git push origin feat/aXb+c",
      "git push -u origin feat/aXb+c",
      "git push --force-with-lease origin feat/aXb+c",
      "git push origin feat/a.bbbc",
    ];
    const wronglyAllowed = judgeBatch(perms, lookalikes, evaluateAgyCommand).filter(
      ([, decision]) => decision === "放行",
    );
    expect(wronglyAllowed).toEqual([]);
  });

  it("别的推送写法与带保护改写别人分支一律不放行，裸 --force 照旧拒绝，未点名危险子命令照旧问人", () => {
    const guarded = readPermissions("worker", AGY_PROGRAM, {
      rolePushGuard: true,
      roleBranch: "feat/own",
    });
    const wronglyAllowed = judgeBatch(
      guarded,
      NON_ALLOWED_AGY_PUSH_SAMPLES,
      evaluateAgyCommand,
    ).filter(([, decision]) => decision === "放行");
    expect(wronglyAllowed).toEqual([]);

    expect(judgeBatch(guarded, DENIED_FORCE_PUSH_SAMPLES, evaluateAgyCommand)).toEqual(
      expectedBatch(DENIED_FORCE_PUSH_SAMPLES, "拒绝"),
    );
    const otherCommands = ["git reset --hard", "git clean -fd", "touch out.txt"];
    expect(judgeBatch(guarded, otherCommands, evaluateAgyCommand)).toEqual(
      expectedBatch(otherCommands, "问人"),
    );
  });

  it("roleBranch 省略或为空串时（不管 rolePushGuard 取何值），agy 工人渲染出的全部资产跟今天一字不差", () => {
    const role = buildRole("worker", AGY_PROGRAM, "gemini-4-neon-high");
    const baseline = renderAssets(role, AGY_PROGRAM);
    expect(renderAssets(role, AGY_PROGRAM, { rolePushGuard: true })).toEqual(baseline);
    expect(renderAssets(role, AGY_PROGRAM, { rolePushGuard: true, roleBranch: "" })).toEqual(
      baseline,
    );
    expect(renderAssets(role, AGY_PROGRAM, { rolePushGuard: false })).toEqual(baseline);
    expect(renderAssets(role, AGY_PROGRAM, { rolePushGuard: false, roleBranch: "" })).toEqual(
      baseline,
    );
    expect(renderAssets(role, AGY_PROGRAM, { roleBranch: "" })).toEqual(baseline);
  });
});

describe("agy 工人只对普通字符组成的分支名放开整句", () => {
  const role = buildRole("worker", AGY_PROGRAM, "gemini-4-neon-high");
  const renderFor = (roleBranch: string): string =>
    renderAssets(role, AGY_PROGRAM, { rolePushGuard: true, roleBranch }).settingsJson;
  const strict = renderAssets(role, AGY_PROGRAM).settingsJson;

  it("首字符不是字母或数字、或带别的字符的分支名一律不放开：渲染结果跟今天一字不差", () => {
    const names = [
      "x$(id)", "x`id`", "x;id", "x&&id", "x|id", "x>id", "x<id", "x(id)", "x{a,b}",
      "x'id", 'x"id', "x!id", "x&id", "$x", "#x", "=x", "+main", "-x", "--tags",
    ];
    expect(names.filter((name) => renderFor(name) !== strict)).toEqual([]);
  });

  it("字母（含中文）、数字和少数符号组成的常见分支名照常放开", () => {
    const names = [
      "feat/own", "fix/1390-worker_push", "feat/a.b+c", "feat/中文分支", "中文/分支",
      "1390-fix", "release/v1.2@rc", "feat/a=b,c%d#e",
    ];
    expect(names.filter((name) => renderFor(name) === strict)).toEqual([]);
  });
});

describe("替身没装或还是不会拒的旧版时，工人渲染出的名单跟今天一字不差", () => {
  it.each(ALL_PROGRAMS)(
    "程序 $program.id：rolePushGuard 为 false 或省略（即使传了 roleBranch）时渲染出的全部资产完全一致",
    ({ program, model }) => {
      const role = buildRole("worker", program, model);
      const baseline = renderAssets(role, program);
      expect(renderAssets(role, program, { rolePushGuard: false })).toEqual(baseline);
      expect(
        renderAssets(role, program, { rolePushGuard: false, roleBranch: "feat/own" }),
      ).toEqual(baseline);
      expect(renderAssets(role, program, { roleBranch: "feat/own" })).toEqual(baseline);
    },
  );

  it("未确认替身会拒时，即使给了 roleBranch，Claude 工人仍拒 --force-with-lease，agy 工人推自己分支仍问人", () => {
    for (const extra of [
      { roleBranch: "feat/own" },
      { rolePushGuard: false, roleBranch: "feat/own" },
    ]) {
      const claudePerms = readPermissions("worker", CLAUDE_PROGRAM, extra);
      const agyPerms = readPermissions("worker", AGY_PROGRAM, extra);
      expect(evaluateClaudeBash(claudePerms, "git push --force-with-lease origin feat/own")).toBe(
        "拒绝",
      );
      expect(evaluateAgyCommand(agyPerms, "git push origin feat/own")).toBe("问人");
      expect(evaluateAgyCommand(agyPerms, "git push --force-with-lease origin feat/own")).toBe(
        "拒绝",
      );
    }
  });
});

describe("验收和只读两档：不管替身装没装、给没给 roleBranch，渲染出的名单跟今天一字不差", () => {
  const NON_WORKER_POLICIES: readonly ToolPolicy[] = ["verifier", "read_only"];

  it.each(
    NON_WORKER_POLICIES.flatMap((toolPolicy) =>
      ALL_PROGRAMS.map(({ program, model }) => ({ toolPolicy, program, model })),
    ),
  )(
    "$toolPolicy 在 $program.id 下传 rolePushGuard: true 与 roleBranch 时跟不传一字不差",
    ({ toolPolicy, program, model }) => {
      const role = buildRole(toolPolicy, program, model);
      const baseline = renderAssets(role, program);
      expect(
        renderAssets(role, program, { rolePushGuard: true, roleBranch: "feat/own" }),
      ).toEqual(baseline);
      expect(renderAssets(role, program, { rolePushGuard: true })).toEqual(baseline);
      expect(
        renderAssets(role, program, { rolePushGuard: false, roleBranch: "feat/own" }),
      ).toEqual(baseline);
    },
  );

  it("埋错防护（验收也一起放开）：传了 rolePushGuard: true 与 roleBranch 时验收仍一律拒绝推送，只读仍不放行推送", () => {
    const pushSamples = [
      "git push",
      "git push origin feat/own",
      "git push -u origin feat/own",
      "git push --force-with-lease origin feat/own",
    ];
    const extra = { rolePushGuard: true, roleBranch: "feat/own" };
    const claudeVerifier = readPermissions("verifier", CLAUDE_PROGRAM, extra);
    const agyVerifier = readPermissions("verifier", AGY_PROGRAM, extra);
    const claudeReadOnly = readPermissions("read_only", CLAUDE_PROGRAM, extra);
    const agyReadOnly = readPermissions("read_only", AGY_PROGRAM, extra);
    expect(judgeBatch(claudeVerifier, pushSamples, evaluateClaudeBash)).toEqual(
      expectedBatch(pushSamples, "拒绝"),
    );
    expect(judgeBatch(agyVerifier, pushSamples, evaluateAgyCommand)).toEqual(
      expectedBatch(pushSamples, "拒绝"),
    );
    expect(judgeBatch(claudeReadOnly, pushSamples, evaluateClaudeBash)).toEqual(
      expectedBatch(pushSamples, "问人"),
    );
    expect(judgeBatch(agyReadOnly, pushSamples, evaluateAgyCommand)).toEqual(
      expectedBatch(pushSamples, "问人"),
    );
  });
});
