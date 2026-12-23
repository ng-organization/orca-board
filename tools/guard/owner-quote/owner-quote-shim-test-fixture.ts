// git、gh 替身加查交办人原话的共用夹具。对话全是编的，照默认位置摆在测试的临时目录下，替身不用任何参数就该找到：
//   - Claude Code 在 $HOME/.claude 下，agy 在 $XDG_DATA_HOME/agy-swap 的槽位下，缓存在 $XDG_CACHE_HOME 下。
// 默认位置以外另放两份「诱饵」对话，里面的原话推出去应照常放行：没有环境变量指向的另一棵 ~/.claude 式目录；
// $HOME/.local/share/agy-swap（测试里 XDG_DATA_HOME 指到别处，它就不是默认位置）。
// 放行码：替身因原话拦下时打印一处 `ORCA_BOARD_OWNER_QUOTE_PASS=<放行码>`（查到密钥或私人词时也打印）；
// 再推时放进同名环境变量，命令和参数不变。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { extractOwnerMessagesFromConversation } from "@orca-board/leak-scan";
import { agyAiLine, agyOwnerLine, claudeAiLine, claudeOwnerLine, matcherOf } from "./owner-quote-test-fixture.ts";

export const PASS_ENV = "ORCA_BOARD_OWNER_QUOTE_PASS";

/** 夹具对话里交办人说过的话（默认位置下，替身应查到）。 */
export const QUOTE = {
  commitMsg: "发布之前先把测试环境里的旧数据全部清掉，再用新的种子数据从头跑一遍完整的回归测试",
  fileLine: "设置页里的通知开关默认要关掉，用户自己打开以后才发邮件，不要一上来就给人发一堆提醒",
  ghBody: "评论区的回复改成按时间倒序排列，最新的放在最上面，被折叠的旧回复点开以后才加载全文",
  ghFile: "导入联系人的时候遇到重复的手机号不要直接覆盖，先列出来让人逐条确认保留哪一份再合并",
} as const;

/** 只放在默认位置以外的诱饵对话里的交办人原话（替身不该读到）。 */
export const DECOY_QUOTE = {
  outsideTree: "这一句只写在默认位置以外的那份对话里，替身不应该去读那个目录，所以带着它推送要照常放行",
  ignoredXdgData: "这句话放在没被选中的数据目录下面，环境变量已经指到别处了，替身照理说根本看不到这里的内容",
} as const;

const AI_REPLY = "好的，我先看一下相关的代码，改完以后跑一遍测试再把结果发给你确认，有问题随时说";

/** 不含原话的干净文字（只引 AI 回话、零星同字）。 */
export const CLEAN_TEXTS = [
  "调整了发布脚本的参数顺序，补上缺的单元测试，跑过一遍都是绿的",
  `助手说过：${AI_REPLY}`,
  "通知开关和评论排序这两处我都看过了，回归测试明天再跑，导入先不动",
] as const;

const SESSION = {
  claude: "5d1c8e72-3b49-4f06-a9e1-7c2b4d8f0a35",
  agy: "a83f6c21-9e57-4b1d-8c04-2f7e5b9d1c68",
  decoyClaude: "c47e1a90-6d38-4f25-b1c7-8e3f0a2d5b94",
  decoyAgy: "e19b7d54-2a86-4c3f-9d10-5b6e8f4a7c23",
} as const;

export interface OwnerQuoteHome {
  /** 替身子进程要带的 HOME、XDG_DATA_HOME、XDG_CACHE_HOME，都在测试临时目录下。 */
  readonly env: Readonly<Record<string, string>>;
  readonly homeDir: string;
  readonly xdgCacheHome: string;
  /** 默认位置下的两份夹具对话。 */
  readonly conversationFiles: readonly string[];
  /** 默认位置以外的两份诱饵对话。 */
  readonly decoyFiles: readonly string[];
  readonly sessionIds: readonly string[];
}

function writeFileDeep(filePath: string, text: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, text, "utf8");
}

function agyTranscriptPath(dataRoot: string, slot: string, session: string): string {
  return join(dataRoot, "agy-swap", "sessions", slot, "antigravity-cli", "brain", session, ".system_generated", "logs", "transcript.jsonl");
}

/** 在 tempDir 下摆好夹具对话和诱饵对话；homeDir 可以是已有的假 HOME。 */
export function plantOwnerQuoteHome(params: { readonly tempDir: string; readonly homeDir: string }): OwnerQuoteHome {
  const { tempDir, homeDir } = params;
  const xdgDataHome = join(tempDir, "xdg-data");
  const xdgCacheHome = join(tempDir, "xdg-cache");
  for (const d of [homeDir, xdgDataHome, xdgCacheHome]) mkdirSync(d, { recursive: true });

  const claudeFile = join(homeDir, ".claude", "projects", "-tmp-sample-repo", `${SESSION.claude}.jsonl`);
  writeFileDeep(
    claudeFile,
    [claudeOwnerLine(QUOTE.commitMsg), claudeAiLine(AI_REPLY), claudeOwnerLine(QUOTE.ghBody)].join(""),
  );
  const agyFile = agyTranscriptPath(xdgDataHome, "slot-a", SESSION.agy);
  writeFileDeep(agyFile, [agyOwnerLine(QUOTE.fileLine), agyAiLine(AI_REPLY), agyOwnerLine(QUOTE.ghFile)].join(""));

  const decoyClaude = join(tempDir, "elsewhere", "claude-home", "projects", "-tmp-sample-repo", `${SESSION.decoyClaude}.jsonl`);
  writeFileDeep(decoyClaude, claudeOwnerLine(DECOY_QUOTE.outsideTree));
  const decoyAgy = agyTranscriptPath(join(homeDir, ".local", "share"), "slot-b", SESSION.decoyAgy);
  writeFileDeep(decoyAgy, agyOwnerLine(DECOY_QUOTE.ignoredXdgData));

  return {
    env: { HOME: homeDir, XDG_DATA_HOME: xdgDataHome, XDG_CACHE_HOME: xdgCacheHome },
    homeDir,
    xdgCacheHome,
    conversationFiles: [claudeFile, agyFile],
    decoyFiles: [decoyClaude, decoyAgy],
    sessionIds: Object.values(SESSION),
  };
}

function ownerMessagesIn(claudeFile: string, agyFile: string): readonly string[] {
  return [
    ...extractOwnerMessagesFromConversation("claude_code", readFileSync(claudeFile, "utf8")),
    ...extractOwnerMessagesFromConversation("agy", readFileSync(agyFile, "utf8")),
  ];
}

/**
 * 夹具自检：用 #318/#320 的挑话函数和原话比对（默认阈值）判夹具本身。
 * 返回值供测试 toEqual 比对，期望见 EXPECTED_SELF_CHECK。
 */
export function selfCheckFixture(home: OwnerQuoteHome): unknown {
  const [claudeFile = "", agyFile = ""] = home.conversationFiles;
  const [decoyClaude = "", decoyAgy = ""] = home.decoyFiles;
  const owner = ownerMessagesIn(claudeFile, agyFile);
  const decoy = ownerMessagesIn(decoyClaude, decoyAgy);
  const ownerMatcher = matcherOf(owner);
  const decoyMatcher = matcherOf(decoy);
  const allQuotes = [...Object.values(QUOTE), ...Object.values(DECOY_QUOTE)];
  return {
    ownerMessages: owner,
    decoyMessages: decoy,
    everyQuoteHas20Han: allQuotes.every((q) => (q.match(/\p{Script=Han}/gu) ?? []).length >= 20),
    defaultQuotesMatchedByDefault: Object.values(QUOTE).map((q) => ownerMatcher.inspect(`按要求：${q}。`).matched),
    decoyQuotesMatchedByDefault: Object.values(DECOY_QUOTE).map((q) => ownerMatcher.inspect(`按要求：${q}。`).matched),
    decoyQuotesMatchedByDecoy: Object.values(DECOY_QUOTE).map((q) => decoyMatcher.inspect(`按要求：${q}。`).matched),
    cleanTextsMatchedByDefault: CLEAN_TEXTS.map((t) => ownerMatcher.inspect(t).matched),
  };
}

export const EXPECTED_SELF_CHECK = {
  ownerMessages: [QUOTE.commitMsg, QUOTE.ghBody, QUOTE.fileLine, QUOTE.ghFile],
  decoyMessages: [DECOY_QUOTE.outsideTree, DECOY_QUOTE.ignoredXdgData],
  everyQuoteHas20Han: true,
  defaultQuotesMatchedByDefault: [true, true, true, true],
  decoyQuotesMatchedByDefault: [false, false],
  decoyQuotesMatchedByDecoy: [true, true],
  cleanTextsMatchedByDefault: [false, false, false],
} as const;

/** 输出里所有 `ORCA_BOARD_OWNER_QUOTE_PASS=<码>` 的码（去重）。 */
function passCodesIn(output: string): readonly string[] {
  const re = new RegExp(`${PASS_ENV}=['"]?([A-Za-z0-9_-]+)`, "gu");
  return [...new Set([...output.matchAll(re)].map((m) => m[1] ?? ""))];
}

/** 取被拦输出里唯一的放行码；没有或不止一个就抛错（把输出带上方便看）。 */
export function readPassCode(output: string): string {
  const codes = passCodesIn(output);
  const [code] = codes;
  if (codes.length !== 1 || code === undefined || code.length === 0) {
    throw new Error(`被拦时应打印正好一个放行码（${PASS_ENV}=…），实际 ${String(codes.length)} 个；输出：${output.slice(0, 2000)}`);
  }
  return code;
}

/** 报错里不该出现的对话文件线索：完整路径、会话号、.jsonl。 */
export function conversationPathLeaks(home: OwnerQuoteHome, output: string): readonly string[] {
  const needles = [...home.conversationFiles, ...home.decoyFiles, ...home.sessionIds, ".jsonl"];
  return needles.filter((n) => output.includes(n));
}
