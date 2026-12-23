// 原话库命令行的共用夹具：临时工作区（Claude Code、agy 对话各一份，含各种不该收的记录）、跑命令、搜泄漏。
// 对话全是编的；HOME、XDG_* 都指到临时目录，碰不到本机真实的对话、缓存和配置。
// 两种跑法给同样的结果：runInProcess 在测试进程里直接调，runProcess 真起 `node owner-quote.ts`（只给 e2e 用）。
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseJson } from "@orca-board/contract";
import { XDG_CONFIG_HOME_ENV } from "@orca-board/host-runtime";
import { createOwnerQuoteMatcher, extractOwnerMessagesFromConversation } from "@orca-board/leak-scan";
import { z } from "zod";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createGuardTempDir } from "../../testing/real-program-guard/guard-workspace.ts";
import { runOwnerQuoteCli } from "./owner-quote.ts";
import { defaultExcludeFileIn, fakeQuote, jsonLine } from "./owner-quote-role-test-fixture.ts";

const ENTRY = join(import.meta.dirname, "owner-quote.ts");
const CLAUDE_SESSION = "0b7e2f43-91c5-4d27-8a36-5e1c9d0f2a84";
const AGY_SESSION = "7c3a9e15-2d48-4b6f-9e07-1f5b8c2d4a93";

export const OWNER = {
  zhCard: "看板上每张卡片都要标出最后一次改动的时间，超过三天没人动过的卡片整张用灰色显示出来提醒大家",
  zhReport: "周报里不要再贴整段日志了，只留出错那一行和前后各两行，其余的放到附件里让人自己去翻",
  enDeploy: "Please make the deploy step refuse to run whenever the working tree still has uncommitted edits in it",
  zhMoney: "导出报表的时候把金额那一列统一保留两位小数，负数用括号括起来而不是在前面加减号",
  enExport: "Keep the export button greyed out until every required column has been mapped to a slot in the destination sheet",
} as const;

const NOT_OWNER = {
  claudeReminder: "这是系统自动附加的提醒内容，告诉助手当前工作目录和可用工具清单，交办人并没有说过这句话",
  claudeMeta: "Caveat: the lines below were emitted by local slash commands and were never typed by a person",
  claudeCommand: "<command-name>/status</command-name><command-message>show the current session status and remaining budget for today</command-message>",
  claudeAiZh: "好的，我会在卡片组件里加上时间戳字段，渲染时按间隔天数切换成浅色样式，改完以后发给你审查",
  claudeToolZh: "构建完成：共编译四十二个模块，生成产物七个，用时十一秒，没有发现任何警告或者错误信息",
  claudeAiEn: "Understood, I will add a guard at the top of the deploy step that inspects git status and exits early with a clear explanation",
  claudeToolEn: "On branch main with nothing staged, lint passed with zero warnings and all ninety unit specs finished green in eleven seconds",
  agyAiZh: "收到，我先去报表模块里找到金额格式化函数，改成固定两位小数，并把负数换成括号写法，然后补上测试",
  agyToolEn: "Ran pytest on the reports package: thirty one passed, two skipped, coverage holding at eighty seven percent overall",
  agyEphemeral: "当前对话已经持续了很久，助手应当先总结要点再继续回答后面的问题，这段是系统附加的",
} as const;

export interface Sample {
  readonly label: string;
  readonly text: string;
}

/** 正例：每条夹带 ≥20 个汉字（英文 ≥10 个词）的交办人原话，应查到。 */
export const POSITIVES: readonly Sample[] = [
  { label: "zh：Claude Code 原话整句夹在说明里", text: `我照你说的改了：${OWNER.zhCard}。明天再看效果。` },
  { label: "zh：去掉系统提醒后的 Claude Code 原话前 25 个汉字", text: `复述一下要求：${OWNER.zhReport.slice(0, 27)}……下午提交` },
  { label: "zh：agy 原话放在 Markdown 引用块里", text: `> ${OWNER.zhMoney}` },
  { label: "en：Claude Code 原话夹在说明里", text: `Recap of the ask: ${OWNER.enDeploy}. Shipped in the last push.` },
  { label: "en：agy 原话包在行内代码里", text: `Note: \`${OWNER.enExport}\`` },
  { label: "zh+en：英文说明里夹 25 个汉字的 Claude Code 原话", text: `Summary for the team — ${OWNER.zhCard.slice(4, 30)} — thanks.` },
];

/** 负例：只引用 AI 回话、工具结果、系统附加的文字，或跟原话只零星同字，应查不到。 */
export const NEGATIVES: readonly Sample[] = [
  ...Object.entries(NOT_OWNER).map(([key, text]) => ({ label: `只引用 ${key}`, text: `转述一下：${text}` })),
  { label: "zh：跟原话只零星同字", text: "卡片我看过了，灰色挺好；三天以后再改时间，大家都提醒过。报表金额先别动，括号也行，日志放附件。" },
  { label: "en：跟原话只零星同词", text: "The working group will deploy later; every column looks fine and the button stays greyed for the sheet." },
  { label: "跟谁都不沾边", text: "今天天气不错，我们去公园散步吧" },
];

function claudeRecord(type: "user" | "assistant", content: unknown, extra: Record<string, unknown> = {}): string {
  return jsonLine({ type, sessionId: CLAUDE_SESSION, cwd: "/tmp/sample-repo", message: { role: type, content }, ...extra });
}

/** 一行 Claude Code 对话记录：交办人打的一句话。 */
export function claudeOwnerLine(text: string): string {
  return claudeRecord("user", text);
}

/** 一行 Claude Code 对话记录：AI 的一句回话。 */
export function claudeAiLine(text: string): string {
  return claudeRecord("assistant", [{ type: "text", text }]);
}

function agyStep(type: string, content: string): string {
  return jsonLine({ type, status: "DONE", content });
}

/** 一行 agy 对话记录：交办人打的一句话（包在 USER_REQUEST 里，跟真实的一样）。 */
export function agyOwnerLine(text: string): string {
  return agyStep("USER_INPUT", `<USER_REQUEST>${text}</USER_REQUEST>`);
}

/** 一行 agy 对话记录：AI 的一句回话。 */
export function agyAiLine(text: string): string {
  return agyStep("PLANNER_RESPONSE", text);
}

const CLAUDE_TRANSCRIPT = [
  claudeOwnerLine(OWNER.zhCard),
  claudeAiLine(NOT_OWNER.claudeAiZh),
  claudeRecord("user", [{ type: "tool_result", tool_use_id: "toolu_01", content: NOT_OWNER.claudeToolZh }]),
  claudeRecord("user", [{ type: "text", text: `<system-reminder>${NOT_OWNER.claudeReminder}</system-reminder>${OWNER.zhReport}` }]),
  claudeRecord("user", NOT_OWNER.claudeMeta, { isMeta: true }),
  claudeRecord("user", NOT_OWNER.claudeCommand),
  claudeOwnerLine(OWNER.enDeploy),
  claudeAiLine(NOT_OWNER.claudeAiEn),
  claudeRecord("user", [{ type: "tool_result", tool_use_id: "toolu_02", content: [{ type: "text", text: NOT_OWNER.claudeToolEn }] }]),
].join("");

const AGY_TRANSCRIPT = [
  agyStep("USER_INPUT", `<USER_REQUEST>${OWNER.zhMoney}</USER_REQUEST>\n<ADDITIONAL_METADATA>cursor on line 12</ADDITIONAL_METADATA>`),
  agyAiLine(NOT_OWNER.agyAiZh),
  agyStep("GENERIC", NOT_OWNER.agyToolEn),
  agyStep("USER_INPUT", `<EPHEMERAL_MESSAGE>${NOT_OWNER.agyEphemeral}</EPHEMERAL_MESSAGE>`),
  agyStep("USER_INPUT", OWNER.enExport),
].join("");

export interface Workspace {
  readonly dir: string;
  readonly claudeRoot: string;
  readonly agyRoot: string;
  readonly claudeFile: string;
  readonly agyFile: string;
  readonly cacheDir: string;
  /** 本机排除清单的默认位置（开始时没有这个文件）。 */
  readonly defaultExcludeFile: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** 造一套工作区；用完由测试文件调 cleanupGuardTempDirs() 清掉。 */
export async function createWorkspace(): Promise<Workspace> {
  const dir = await createGuardTempDir("orca-owner-quote-");
  const claudeRoot = join(dir, "claude-home");
  const agyRoot = join(dir, "agy-data");
  const claudeFile = join(claudeRoot, "projects", "-tmp-sample-repo", `${CLAUDE_SESSION}.jsonl`);
  const agyFile = join(agyRoot, "brain", AGY_SESSION, ".system_generated", "logs", "transcript.jsonl");
  const xdgConfigHome = join(dir, "xdg-config");
  for (const [file, text] of [[claudeFile, CLAUDE_TRANSCRIPT], [agyFile, AGY_TRANSCRIPT]] as const) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const inherited = Object.entries(process.env).filter(([key]) => key !== "CLAUDE_CONFIG_DIR" && !key.startsWith("ORCA_BOARD_"));
  const env = {
    ...Object.fromEntries(inherited),
    HOME: join(dir, "home"),
    XDG_CACHE_HOME: join(dir, "xdg-cache"),
    XDG_DATA_HOME: join(dir, "xdg-data"),
    [XDG_CONFIG_HOME_ENV]: xdgConfigHome,
  };
  return { dir, claudeRoot, agyRoot, claudeFile, agyFile, cacheDir: join(dir, "cache"), defaultExcludeFile: defaultExcludeFileIn(xdgConfigHome), env };
}

/** 工作区原有两份对话里挑出的全部交办人原话。 */
export function ownerMessagesOf(ws: Workspace): readonly string[] {
  return [
    ...extractOwnerMessagesFromConversation("claude_code", readFileSync(ws.claudeFile, "utf8")),
    ...extractOwnerMessagesFromConversation("agy", readFileSync(ws.agyFile, "utf8")),
  ];
}

export function matcherOf(messages: readonly string[]): ReturnType<typeof createOwnerQuoteMatcher> {
  const matcher = createOwnerQuoteMatcher();
  for (const message of messages) matcher.addOwnerMessage(message);
  return matcher;
}

// ---------- 跑命令 ----------

export interface CliRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type CliRunner = (ws: Workspace, argv: readonly string[], stdinText: string) => Promise<CliRun>;

export const runInProcess: CliRunner = async (ws, argv, stdinText) => {
  let stdout = "";
  let stderr = "";
  const exitCode = await runOwnerQuoteCli({
    argv,
    cwd: ws.dir,
    env: ws.env,
    readStdin: () => Promise.resolve(Buffer.from(stdinText, "utf8")),
    writeStdout: (text) => { stdout += text; },
    writeStderr: (text) => { stderr += text; },
  });
  return { exitCode, stdout, stderr };
};

export const runProcess: CliRunner = async (ws, argv, stdinText) => {
  const { code, stdout, stderr } = await spawnCommand({ bin: process.execPath, args: [ENTRY, ...argv], cwd: ws.dir, env: ws.env, stdin: stdinText });
  return { exitCode: code, stdout, stderr };
};

export interface RunOptions {
  /** 不给就用工作区的缓存目录。 */
  readonly cacheDir?: string;
  /** 追加在 --roots、--cache-dir 后面的参数。 */
  readonly args?: readonly string[];
  /** 不给就在测试进程里直接调。 */
  readonly run?: CliRunner;
}

/** 原样跑一次（带上两个 --roots 和 --cache-dir），不判退出码、不解析输出。 */
export function runSub(ws: Workspace, sub: string, stdinText: string, opts: RunOptions = {}): Promise<CliRun> {
  const argv = [sub, "--roots", ws.claudeRoot, "--roots", ws.agyRoot, "--cache-dir", opts.cacheDir ?? ws.cacheDir, ...(opts.args ?? [])];
  return (opts.run ?? runInProcess)(ws, argv, stdinText);
}

const UpdateOutputSchema = z.strictObject({
  files: z.number().int().nonnegative(),
  bytesRead: z.number().int().nonnegative(),
  ms: z.number().nonnegative(),
});

const CheckOutputSchema = z.strictObject({
  matched: z.boolean(),
  mode: z.enum(["prose", "unstripped"]).nullable(),
  scoreUnits: z.number().nonnegative(),
  ms: z.number().nonnegative(),
});

/** 标准输出必须正好是一行 JSON、字段一个不多一个不少，标准错误必须是空的。 */
function parseOnlyLine<T>(run: CliRun, schema: z.ZodType<T>): T {
  if (run.stderr !== "" || !/^[^\n]+\n$/u.test(run.stdout)) {
    throw new Error(`应只在标准输出写一行 JSON；退出码 ${String(run.exitCode)}；stdout：${run.stdout.slice(0, 500)}；stderr：${run.stderr.slice(0, 1500)}`);
  }
  return parseJson(run.stdout, schema);
}

export function parseUpdate(run: CliRun): { readonly files: number; readonly bytesRead: number } {
  const { files, bytesRead } = parseOnlyLine(run, UpdateOutputSchema);
  if (run.exitCode !== 0) throw new Error(`update 退出码 ${String(run.exitCode)}，应为 0`);
  return { files, bytesRead };
}

export interface Verdict {
  readonly matched: boolean;
  readonly mode: string | null;
  readonly scoreUnits: number;
}

/** 退出码必须跟 matched 对得上：查到 1，查不到 0。 */
export function parseCheck(run: CliRun): Verdict {
  const { matched, mode, scoreUnits } = parseOnlyLine(run, CheckOutputSchema);
  if (run.exitCode !== (matched ? 1 : 0)) throw new Error(`check 退出码 ${String(run.exitCode)} 跟 matched ${String(matched)} 对不上`);
  return { matched, mode, scoreUnits };
}

export async function update(ws: Workspace, opts: RunOptions = {}): Promise<ReturnType<typeof parseUpdate>> {
  return parseUpdate(await runSub(ws, "update", "", opts));
}

export async function check(ws: Workspace, text: string, opts: RunOptions = {}): Promise<Verdict> {
  return parseCheck(await runSub(ws, "check", text, opts));
}

/** 查的文字：原话整句夹在别的字中间。 */
export function probeOf(quote: string): string {
  return `按要求：${quote}。`;
}

/** 按名字逐句查 fakeQuote，返回查得到的那几个名字。 */
export async function foundAmong(ws: Workspace, names: readonly string[], opts: RunOptions = {}): Promise<string[]> {
  const found: string[] = [];
  for (const name of names) {
    if ((await check(ws, probeOf(fakeQuote(name)), opts)).matched) found.push(name);
  }
  return found;
}

// ---------- 搜泄漏 ----------

export interface NamedBytes {
  readonly name: string;
  readonly bytes: Buffer;
}

/** 缓存目录下所有文件（递归，按路径排序）；目录还不存在时返回空。 */
export function listCacheFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return [];
    throw err;
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCacheFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

function runsOfSix(parts: readonly string[], separator: string): string[] {
  return [...parts.slice(5).keys()].map((i) => parts.slice(i, i + 6).join(separator));
}

/** 一句原话本身，加上其中任意连续 6 个字（按码点切）。 */
export function quoteWindows(message: string): string[] {
  return [...new Set([message, ...runsOfSix(Array.from(message), "")])];
}

/** 搜命令输出用：纯英文的原话改切任意连续 6 个词，按 6 个字母切会误伤报错里的常见片段。 */
function outputWindows(message: string): string[] {
  return /\p{Script=Han}/u.test(message) ? quoteWindows(message) : [message, ...runsOfSix(message.split(" "), " ")];
}

function unicodeEscape(text: string, upper: boolean): string {
  return text.replace(/[\s\S]/g, (unit) => {
    const hex = unit.charCodeAt(0).toString(16).padStart(4, "0");
    return `\\u${upper ? hex.toUpperCase() : hex}`;
  });
}

function encodingsOf(text: string): readonly (readonly [encoding: string, bytes: Buffer])[] {
  const percent = encodeURIComponent(text);
  return [
    ["UTF-8", Buffer.from(text, "utf8")],
    ["JSON 转义", Buffer.from(JSON.stringify(text).slice(1, -1), "utf8")],
    ["\\uxxxx", Buffer.from(unicodeEscape(text, false), "utf8")],
    ["\\uXXXX", Buffer.from(unicodeEscape(text, true), "utf8")],
    ["UTF-16LE", Buffer.from(text, "utf16le")],
    ["UTF-16BE", Buffer.from(text, "utf16le").swap16()],
    ["百分号", Buffer.from(percent, "utf8")],
    ["百分号小写", Buffer.from(percent.replace(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase()), "utf8")],
  ];
}

/** 含汉字的 6 字片段：字和字之间夹了 ≤8 字节别的东西（例如把切好的词用分隔符串起来存）也算漏，按 latin1 逐字节匹配。 */
function separatedPatternsOf(piece: string): readonly RegExp[] {
  if (!/\p{Script=Han}/u.test(piece)) return [];
  const chars = Array.from(piece).filter((c) => c.trim().length > 0);
  const latin1 = (text: string): string => Buffer.from(text, "utf8").toString("latin1").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const joined = (parts: readonly string[]): string => parts.join("[\\s\\S]{0,8}");
  return [new RegExp(joined(chars.map(latin1)), "u"), new RegExp(joined(chars.map((c) => latin1(unicodeEscape(c, false)))), "iu")];
}

/** files 里搜得到的东西：每样都按 encodingsOf 的各种写法搜，原话片段另搜字间夹分隔符的写法。没漏返回空数组。 */
export function searchFiles(files: readonly NamedBytes[], pieces: readonly string[], places: readonly string[] = []): string[] {
  const needles = [...new Set([...pieces, ...places.map((p) => p.replace(/^\/+/u, ""))])].map((text) => ({ text, encodings: encodingsOf(text) }));
  const separated = [...new Set(pieces)].map((text) => ({ text, patterns: separatedPatternsOf(text) }));
  return files.flatMap(({ name, bytes }) => {
    const latin1 = bytes.toString("latin1");
    return [
      ...needles.flatMap((n) => n.encodings.filter(([, needle]) => bytes.includes(needle)).map(([encoding]) => `${name}：${n.text}（${encoding}）`)),
      ...separated.filter((s) => s.patterns.some((re) => re.test(latin1))).map((s) => `${name}：${s.text}（夹分隔符）`),
    ];
  });
}

/** 缓存目录任何文件里搜得到的原话（整句、任意连续 6 个字）和 places（路径、会话号之类）；库没建成就抛错，搜不到不算数。 */
export function cacheLeaks(cacheDir: string, quotes: readonly string[], places: readonly string[] = []): string[] {
  const files = listCacheFiles(cacheDir).map((path) => ({ name: relative(cacheDir, path), bytes: readFileSync(path) }));
  if (files.every((f) => f.bytes.length === 0)) throw new Error("缓存目录里没有内容");
  return searchFiles(files, quotes.flatMap(quoteWindows), places);
}

/** 每次运行的标准输出、标准错误里搜得到的原话和 places。 */
export function outputLeaks(runs: readonly CliRun[], quotes: readonly string[], places: readonly string[] = []): string[] {
  const files = runs.flatMap((run, i) => [
    { name: `第 ${String(i + 1)} 次 stdout`, bytes: Buffer.from(run.stdout, "utf8") },
    { name: `第 ${String(i + 1)} 次 stderr`, bytes: Buffer.from(run.stderr, "utf8") },
  ]);
  return searchFiles(files, quotes.flatMap(outputWindows), places);
}
