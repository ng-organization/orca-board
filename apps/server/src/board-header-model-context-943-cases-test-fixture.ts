// #943 验收测试的样例：八个「处理中」的 AI（对话内容与长角色名由测试文件给：中文不加空格加粗、全角标点、中英混排、长段落），
// 两本账号额度回包，以及「圆圈是哪一档颜色」的判读（颜色一律从页面上的 tokens.css 令牌读，不写死色值）。
import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import {
  claudeReply, quotaMatched, quotaNotConfigured, type HeaderTerminal, type QuotaBook,
} from "./board-header-model-context-943-test-fixture.ts";
import { readVisibleText, type TriggerPaint } from "./board-header-model-context-943-measure-test-fixture.ts";
import { readTokenColor } from "./board-shell-test-fixture.ts";
import { ownerLine, type JsonRecord } from "./header-telemetry-940-test-fixture.ts";

/** 对话背景用的真实内容（由测试文件给）。 */
export interface SampleText {
  readonly ownerAsk: string;
  readonly boldReply: string;
  readonly longReply: string;
  /** 超长的自定义角色名（终端标签 role）。 */
  readonly longRole: string;
}

/**
 * t1 负责人 Opus 5.5 超高 24% · t2 负责人 agy（编排起，Neon 高，不报上下文）· t3 手动起 Opus 5.5 不报强度 78% · t4 工人 Sonnet 5.5 低 93%
 * · t5 审查 Opus 5.5 高 93%（压缩用）· t6 负责人 Opus 5.5 中 100% · t7 工人 agy 无模型 · t8 长角色名 Sonnet 5.5 最高 50%。
 */
export function headerTerminals(text: SampleText): readonly HeaderTerminal[] {
  const turns = (model: string, usedTokens: number, reply: string, effort?: string): readonly JsonRecord[] =>
    [ownerLine(1, text.ownerAsk), claudeReply(2, model, usedTokens, reply, effort)];
  const agyTranscript: readonly JsonRecord[] = [
    { step_index: 0, type: "USER_INPUT", content: `<USER_REQUEST>${text.ownerAsk}</USER_REQUEST>` },
    { step_index: 1, type: "PLANNER_RESPONSE", content: text.longReply },
  ];
  const claude = { app: "claude-code", argv: ["claude"] } as const;
  return [
    { ...claude, address: "t1", name: "release-lead", labels: { role: "lead" }, records: turns("claude-opus-5-5", 237_000, text.boldReply, "xhigh") },
    { address: "t2", name: "agy-lead", app: "agy", argv: ["agy"], records: agyTranscript, labels: { role: "lead", "orca.managed": "1", "orca.model": "gemini-4-neon-high" } },
    { ...claude, address: "t3", name: "manual-opus", records: turns("claude-opus-5-5", 780_000, text.longReply) },
    { ...claude, address: "t4", name: "sonnet-worker", labels: { role: "worker" }, records: turns("claude-sonnet-5-5", 930_000, text.boldReply, "low") },
    { ...claude, address: "t5", name: "compact-reviewer", labels: { role: "reviewer" }, records: turns("claude-opus-5-5", 930_000, text.longReply, "high") },
    { ...claude, address: "t6", name: "full-window-lead", labels: { role: "lead" }, records: turns("claude-opus-5-5", 1_000_000, text.boldReply, "medium") },
    { address: "t7", name: "agy-plain", app: "agy", argv: ["agy"], labels: { role: "worker" }, records: agyTranscript },
    { ...claude, address: "t8", name: "long-role-ai", labels: { role: text.longRole }, records: turns("claude-sonnet-5-5", 500_000, text.longReply, "max") },
  ];
}

/** 普通额度：t1 认出 #2 · claude-pro（5 小时 30%、7 天 40%，都不到 80%），其余认不出账号；谁都没有红点。 */
export const PLAIN_BOOK: QuotaBook = {
  "m1:t1": () => quotaMatched("m1:t1", "claude_code", { slot: 2, shortName: "claude-pro", fiveHour: 30, sevenDay: 40 }),
};

/** 详情额度：t1 5 小时 81%（红点）；t2 agy 第三方模型池 7 天 85%；t3 #4 没有 5 小时限制；t4 未配置额度命令；t6 等认不出账号。 */
export const DETAIL_BOOK: QuotaBook = {
  "m1:t1": () => quotaMatched("m1:t1", "claude_code", { slot: 2, shortName: "claude-pro", fiveHour: 81, sevenDay: 40 }),
  "m1:t2": () => quotaMatched("m1:t2", "agy", { slot: 7, shortName: null, poolKey: "third_party", fiveHour: 10, sevenDay: 85 }),
  "m1:t3": () => quotaMatched("m1:t3", "claude_code", { slot: 4, shortName: null, fiveHour: "unlimited", sevenDay: 30 }),
  "m1:t4": () => quotaNotConfigured("m1:t4", "claude_code"),
};

const norm = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** 副标题可见文字：读屏专用的隐藏字不算，分隔符「·」两边的空白去掉。 */
export async function readSubtitle(meta: Locator): Promise<string> {
  return norm(await readVisibleText(meta)).replace(/\s*·\s*/gu, "·");
}

/** 弹层文字（空白压成一个空格）。 */
export async function readSheetText(sheet: Locator): Promise<string> {
  return norm(await sheet.innerText());
}

const TierTokensSchema = z.object({
  accent: z.string(), waiting: z.string(), dangerSolid: z.string(), dangerFg: z.string(), errorFg: z.string(), borderStrong: z.string(),
});
export type TierTokens = z.infer<typeof TierTokensSchema>;

export async function readTierTokens(page: Page): Promise<TierTokens> {
  return TierTokensSchema.parse({
    accent: await readTokenColor(page, "--color-accent"),
    waiting: await readTokenColor(page, "--color-status-waiting-fg"),
    dangerSolid: await readTokenColor(page, "--color-danger-solid"),
    dangerFg: await readTokenColor(page, "--color-danger-fg"),
    errorFg: await readTokenColor(page, "--color-status-error-fg"),
    borderStrong: await readTokenColor(page, "--color-border-strong"),
  });
}

export type Tier = "normal" | "warning" | "critical" | "gray";

/** 圆圈的档：有红（danger）没黄 = critical；有黄没红 = warning；只有强调色 = normal；只有 border-strong 灰 = gray；其余照实报出颜色。 */
export function tierOf(paint: TriggerPaint, tokens: TierTokens): string {
  const has = (color: string): boolean => paint.colors.includes(color);
  const [red, yellow] = [has(tokens.dangerSolid) || has(tokens.dangerFg), has(tokens.waiting)];
  const detail = `(colors: ${paint.colors.join(" / ")})`;
  if (red && yellow) return `both red and yellow ${detail}`;
  if (red) return "critical";
  if (yellow) return "warning";
  if (has(tokens.accent)) return "normal";
  return has(tokens.borderStrong) ? "gray" : `no tier color ${detail}`;
}
