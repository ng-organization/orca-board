// 对话已经开着、跟读也认得这段会话时，后来的一次读取才查不到：恢复以后同样要推一次重取，而且只推一次。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FlakyHost } from "../testing/conversation-flaky-host-test-fixture.ts";
import { createCacheHarness, createTempRoot, type CacheHarness } from "../testing/session-locate-cache-test-fixture.ts";
import { ClaudeWorld, claudeTurn } from "../testing/session-locate-cache-world-test-fixture.ts";

const SESSION = "sess-open";
const opened: CacheHarness[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.close();
  vi.useRealTimers();
});

async function openLiveConversation() {
  const host = new FlakyHost();
  const world = new ClaudeWorld(host, createTempRoot(), { shell: process.ppid, claude: process.pid });
  const h = createCacheHarness(world.harnessSpec());
  opened.push(h);
  world.useSession(SESSION, claudeTurn("进度怎么样", "看完日志"));
  await h.open();
  await h.advance(2_000);
  return { host, world, h };
}
const resets = (h: CacheHarness): number => h.streamFrames().filter((frame) => frame.kind === "conversation_reset").length;

it("登记一时不见，重取写着查不到；登记回来以后推一次重取，之后不再推", async () => {
  const { host, world, h } = await openLiveConversation();
  host.removeFile(world.sessionFilePath());
  expect((await h.getConversation()).text).toContain("registration_not_found");
  await h.advance(3_000);
  expect(resets(h)).toBe(0);
  world.useSession(SESSION);
  await h.advance(3_000);
  expect(resets(h)).toBe(1);
  expect((await h.getConversation()).text).toContain("看完日志");
  await h.advance(5_000);
  expect(resets(h)).toBe(1);
});

it("登记不见期间，跟读照样把同一份文件里的新内容推给页面", async () => {
  const { host, world, h } = await openLiveConversation();
  host.removeFile(world.sessionFilePath());
  await h.getConversation();
  host.appendFile(world.transcriptPath(SESSION), claudeTurn("再看一处", "第二处也看完"));
  await h.advance(3_000);
  expect(h.streamText()).toContain("第二处也看完");
});

it("读到过内容的对话文件没了：写对话文件不在，页面不会一直被要求重取", async () => {
  const { host, world, h } = await openLiveConversation();
  host.removeFile(world.transcriptPath(SESSION));
  expect((await h.getConversation()).text).toContain("transcript_missing");
  await h.advance(1_000);
  const before = resets(h);
  await h.getConversation();
  await h.advance(5_000);
  expect(resets(h)).toBe(before);
});
