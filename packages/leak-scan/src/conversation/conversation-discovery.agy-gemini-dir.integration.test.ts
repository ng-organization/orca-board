import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  checkTextAgainstOwnerQuoteCache,
  discoverConversationFiles,
  resolveDefaultOwnerQuoteRoots,
  updateOwnerQuoteCache,
} from "../index.ts";

const PLATFORMS: readonly NodeJS.Platform[] = ["darwin", "linux"];

const PRE_SWAP_QUOTE =
  "归档季度采购合同时要把供应商税号和开票日期单独列在首页摘要表里备查";
const SLOT_ACTIVE_QUOTE =
  "生成周报汇总时要把延期超过三天的待办事项排在最前面并附上负责人说明";
const PRE_SWAP_REPLY =
  "明白，我先把摘要表的两列字段补齐，再核对一遍导出格式";
const UNRELATED_SUMMARY =
  "完成了打包配置里的路径整理，所有静态检查与本地校验均已通过";

let tempRoot: string;

function canonicalPath(p: string): string {
  return existsSync(p) ? realpathSync(p) : resolve(p);
}

function listCanonicalRoots(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): readonly string[] {
  return resolveDefaultOwnerQuoteRoots(env, platform).map(canonicalPath);
}

function createCliRoot(parentDir: string): string {
  const cliRoot = join(parentDir, "antigravity-cli");
  mkdirSync(cliRoot, { recursive: true });
  return realpathSync(cliRoot);
}

function seedAgyConversation(
  cliRoot: string,
  sessionName: string,
  ownerText: string,
  replyText?: string,
): string {
  const logFile = join(
    cliRoot,
    "brain",
    sessionName,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  mkdirSync(dirname(logFile), { recursive: true });
  const lines = [
    JSON.stringify({
      type: "USER_INPUT",
      status: "DONE",
      content: `<USER_REQUEST>${ownerText}</USER_REQUEST>`,
    }),
  ];
  if (replyText !== undefined) {
    lines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: replyText,
      }),
    );
  }
  writeFileSync(logFile, `${lines.join("\n")}\n`, "utf8");
  return realpathSync(logFile);
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "oq-agy-gemini-dir-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

it.each(PLATFORMS)(
  "找对话目录改严：主目录换成槽位且 .gemini 指向本槽位时仍找到换之前的 .gemini 对话目录（%s）",
  (platform) => {
    const origGeminiDir = join(tempRoot, "orig-home", ".gemini");
    const origCliRoot = createCliRoot(origGeminiDir);
    seedAgyConversation(origCliRoot, "sess-before-swap", PRE_SWAP_QUOTE, PRE_SWAP_REPLY);

    const agyDataDir = join(tempRoot, "agy-data");
    const activeSlotDir = join(agyDataDir, "sessions", "slot-active");
    const activeSlotCliRoot = createCliRoot(activeSlotDir);
    seedAgyConversation(activeSlotCliRoot, "sess-in-slot", SLOT_ACTIVE_QUOTE);
    const standbySlotCliRoot = createCliRoot(join(agyDataDir, "sessions", "slot-standby"));

    const swappedHome = join(agyDataDir, "homes", "slot-active");
    const swappedClaude = join(swappedHome, ".claude");
    mkdirSync(swappedClaude, { recursive: true });
    symlinkSync(activeSlotDir, join(swappedHome, ".gemini"), "dir");

    const xdgData = join(tempRoot, "xdg-data");
    const xdgCache = join(tempRoot, "xdg-cache");
    mkdirSync(xdgData, { recursive: true });
    mkdirSync(xdgCache, { recursive: true });

    const env = {
      HOME: swappedHome,
      AGY_SWAP_HOME: agyDataDir,
      AGY_SWAP_GEMINI_DIR: origGeminiDir,
      XDG_DATA_HOME: xdgData,
      XDG_CACHE_HOME: xdgCache,
    };
    const rawRoots = resolveDefaultOwnerQuoteRoots(env, platform);
    const roots = rawRoots.map(canonicalPath);
    const cacheDir = join(xdgCache, "orca-board", "owner-quote");
    const syncRes = updateOwnerQuoteCache({ roots: rawRoots, cacheDir });

    expect({
      hasOrigCliRoot: roots.includes(origCliRoot),
      activeSlotCount: roots.filter((r) => r === activeSlotCliRoot).length,
      hasStandbySlot: roots.includes(standbySlotCliRoot),
      hasSwappedClaude: roots.includes(realpathSync(swappedClaude)),
      filesIndexed: syncRes.files,
      preSwapMatched: checkTextAgainstOwnerQuoteCache({
        roots: rawRoots,
        cacheDir,
        text: `补充要求：${PRE_SWAP_QUOTE}。`,
      }).matched,
      slotMatched: checkTextAgainstOwnerQuoteCache({
        roots: rawRoots,
        cacheDir,
        text: `补充要求：${SLOT_ACTIVE_QUOTE}。`,
      }).matched,
      replyMatched: checkTextAgainstOwnerQuoteCache({
        roots: rawRoots,
        cacheDir,
        text: `回复：${PRE_SWAP_REPLY}。`,
      }).matched,
      cleanMatched: checkTextAgainstOwnerQuoteCache({
        roots: rawRoots,
        cacheDir,
        text: UNRELATED_SUMMARY,
      }).matched,
    }).toEqual({
      hasOrigCliRoot: true,
      activeSlotCount: 1,
      hasStandbySlot: true,
      hasSwappedClaude: true,
      filesIndexed: 2,
      preSwapMatched: true,
      slotMatched: true,
      replyMatched: false,
      cleanMatched: false,
    });
  },
);

it.each(PLATFORMS)("找对话目录改严：AGY_SWAP_GEMINI_DIR 开头的波浪号按主目录展开（%s）", (platform) => {
  const home = join(tempRoot, "home");
  const movedCliRoot = createCliRoot(join(home, "gemini 换过地方"));
  const env = { HOME: home, XDG_DATA_HOME: join(tempRoot, "xdg-data"), AGY_SWAP_GEMINI_DIR: "~/gemini 换过地方" };
  expect(listCanonicalRoots(env, platform)).toContain(movedCliRoot);
});

interface IgnoredGeminiDirCase {
  readonly label: string;
  readonly buildValue: (workDir: string) => string | undefined;
}

const IGNORED_GEMINI_DIR_CASES: readonly IgnoredGeminiDirCase[] = [
  { label: "未设置", buildValue: (): undefined => undefined },
  { label: "空串", buildValue: (): string => "" },
  { label: "纯空白", buildValue: (): string => "   " },
  {
    label: "指向不存在的目录",
    buildValue: (workDir: string): string => join(workDir, "no-such-gemini-dir"),
  },
  {
    label: "目录存在但里面没有 antigravity-cli",
    buildValue: (workDir: string): string => {
      const bareGemini = join(workDir, "gemini-without-cli");
      mkdirSync(bareGemini, { recursive: true });
      return bareGemini;
    },
  },
  {
    label: "指向普通文件",
    buildValue: (workDir: string): string => {
      const fileTarget = join(workDir, "not-a-dir.txt");
      writeFileSync(fileTarget, "stub\n", "utf8");
      return fileTarget;
    },
  },
];

it.each(IGNORED_GEMINI_DIR_CASES)(
  "找对话目录改严：AGY_SWAP_GEMINI_DIR $label 时别的来源一处不少",
  ({ buildValue }) => {
    const home = join(tempRoot, "home");
    const claudeHome = join(home, ".claude");
    const claudeExtra = join(tempRoot, "claude-extra");
    const homeGeminiCli = createCliRoot(join(home, ".gemini"));
    mkdirSync(claudeHome, { recursive: true });
    mkdirSync(claudeExtra, { recursive: true });

    const envSwapCli = createCliRoot(join(tempRoot, "swap-env", "sessions", "s-env"));
    const macSwapCli = createCliRoot(
      join(home, "Library", "Application Support", "agy-swap", "sessions", "s-mac"),
    );
    const xdgData = join(tempRoot, "xdg-data");
    const xdgSwapCli = createCliRoot(join(xdgData, "agy-swap", "sessions", "s-xdg"));

    const geminiDirVal = buildValue(tempRoot);
    const baseEnv: Record<string, string | undefined> = {
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeExtra,
      AGY_SWAP_HOME: join(tempRoot, "swap-env"),
      XDG_DATA_HOME: xdgData,
      ...(geminiDirVal !== undefined ? { AGY_SWAP_GEMINI_DIR: geminiDirVal } : {}),
    };

    const macExpected = [
      realpathSync(claudeHome),
      realpathSync(claudeExtra),
      homeGeminiCli,
      envSwapCli,
      macSwapCli,
      xdgSwapCli,
    ];
    const linuxExpected = [
      realpathSync(claudeHome),
      realpathSync(claudeExtra),
      homeGeminiCli,
      envSwapCli,
      xdgSwapCli,
    ];

    expect({
      darwinRoots: listCanonicalRoots(baseEnv, "darwin"),
      linuxRoots: listCanonicalRoots(baseEnv, "linux"),
    }).toEqual({
      darwinRoots: macExpected,
      linuxRoots: linuxExpected,
    });
  },
);

interface DuplicateGeminiDirCase {
  readonly label: string;
  readonly prepare: (ctx: {
    readonly home: string;
    readonly slotDir: string;
    readonly workDir: string;
  }) => { readonly geminiDir: string; readonly expectedCliRoot: string };
}

const DUPLICATE_GEMINI_DIR_CASES: readonly DuplicateGeminiDirCase[] = [
  {
    label: "与主目录下 .gemini 字面相同",
    prepare: ({ home }) => ({
      geminiDir: join(home, ".gemini"),
      expectedCliRoot: realpathSync(join(home, ".gemini", "antigravity-cli")),
    }),
  },
  {
    label: "主目录下 .gemini 末尾带斜杠与波浪号写法",
    prepare: ({ home }) => ({
      geminiDir: "~/.gemini/",
      expectedCliRoot: realpathSync(join(home, ".gemini", "antigravity-cli")),
    }),
  },
  {
    label: "经符号链接指向主目录下的 .gemini",
    prepare: ({ home, workDir }) => {
      const linkDir = join(workDir, "gemini-home-alias");
      symlinkSync(join(home, ".gemini"), linkDir, "dir");
      return {
        geminiDir: linkDir,
        expectedCliRoot: realpathSync(join(home, ".gemini", "antigravity-cli")),
      };
    },
  },
  {
    label: "与已收的槽位目录指向同一真实目录",
    prepare: ({ slotDir, workDir }) => {
      const slotAlias = join(workDir, "gemini-slot-alias");
      symlinkSync(slotDir, slotAlias, "dir");
      return {
        geminiDir: slotAlias,
        expectedCliRoot: realpathSync(join(slotDir, "antigravity-cli")),
      };
    },
  },
];

it.each(DUPLICATE_GEMINI_DIR_CASES)(
  "找对话目录改严：AGY_SWAP_GEMINI_DIR $label 时同一真实目录只收一次",
  ({ prepare }) => {
    const home = join(tempRoot, "home");
    const homeCli = createCliRoot(join(home, ".gemini"));
    const homeLog = seedAgyConversation(homeCli, "sess-home", PRE_SWAP_QUOTE);

    const xdgData = join(tempRoot, "xdg-data");
    const slotDir = join(xdgData, "agy-swap", "sessions", "slot-1");
    const slotCli = createCliRoot(slotDir);
    const slotLog = seedAgyConversation(slotCli, "sess-slot", SLOT_ACTIVE_QUOTE);

    const { geminiDir, expectedCliRoot } = prepare({
      home,
      slotDir,
      workDir: tempRoot,
    });
    const env = {
      HOME: home,
      XDG_DATA_HOME: xdgData,
      AGY_SWAP_GEMINI_DIR: geminiDir,
    };

    for (const platform of PLATFORMS) {
      const rawRoots = resolveDefaultOwnerQuoteRoots(env, platform);
      const canonicalRoots = rawRoots.map(canonicalPath);
      const discovered = discoverConversationFiles(rawRoots).map((f) => f.path);
      expect({
        platform,
        matches: canonicalRoots.filter((r) => r === expectedCliRoot),
        discovered,
      }).toEqual({
        platform,
        matches: [expectedCliRoot],
        discovered: [homeLog, slotLog].sort(),
      });
    }
  },
);
