// 经真替身 `git push` 走一遍：agy 的数据目录由环境变量指定时，那里的对话照样在比对范围里。
// 对话和原话都是编的，目录都在测试的临时目录下。
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { plantOwnerQuoteHome, type OwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { agyOwnerLine } from "../owner-quote/owner-quote-test-fixture.ts";
import { createQuotePushFixture, findingsIn, located, type QuotePushFixture } from "./git-push-quote-check-test-fixture.ts";

const SLOT_QUOTE = "盘点单导出以后要按仓库分成几张表，每张表最后一行写合计，数量对不上的那几行标成黄色";
const GEMINI_QUOTE = "借阅登记到期前三天先发一次通知，逾期没还的每周汇总一次，按部门分开列给各自的管理员";

let fx: QuotePushFixture<OwnerQuoteHome>;

beforeEach(async () => {
  fx = await createQuotePushFixture(plantOwnerQuoteHome);
});

afterEach(async () => {
  await fx.cleanup();
});

function plantAgyConversation(parentDir: string, session: string, quote: string): void {
  const transcript = join(parentDir, "antigravity-cli", "brain", session, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, agyOwnerLine(quote), "utf8");
}

it("找对话目录改严：经替身推送时 AGY_SWAP_HOME、AGY_SWAP_GEMINI_DIR 照样有效", async () => {
  const agySwapHome = join(fx.tempDir, "agy-custom");
  const agyGeminiDir = join(fx.tempDir, "gemini-custom");
  plantAgyConversation(join(agySwapHome, "sessions", "1"), "7b0d2f4e-1c93-4a58-8e6f-3d5a9b1c7e20", SLOT_QUOTE);
  plantAgyConversation(agyGeminiDir, "2e8c5a17-6f40-4d3b-9b72-c1d8e4f6a093", GEMINI_QUOTE);
  const before = await fx.remoteRefs();
  const sha = await fx.commitFile("stock.md", `# 盘点\n\n- ${SLOT_QUOTE}。\n\n中间隔一段。\n\n- ${GEMINI_QUOTE}。\n`, "补盘点说明");
  const res = await fx.pushViaShim(["origin", "main"], { AGY_SWAP_HOME: agySwapHome, AGY_SWAP_GEMINI_DIR: agyGeminiDir });
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({ exitedZero: false, remoteRefs: before });
  expect(findingsIn(res.stderr)).toEqual([located.line(sha, "stock.md", 3), located.line(sha, "stock.md", 7)]);
});
