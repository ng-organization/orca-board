// 验收：故障过去以后不重启后台，已经打开的页面能从「没查到」和「可能不是最新的」变回来。
// 页面只在收到会改对话内容的推送（或让它重取的推送）时才变，所以看两件事：恢复后有没有这样的推送、再读一次是不是已经正常。
import { GetConversationOutputSchema, parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { FlakyHost } from "./conversation-flaky-host-test-fixture.ts";
import { createCacheHarness, createTempRoot, type CacheHarness, type HttpReply } from "./session-locate-cache-test-fixture.ts";
import { ClaudeWorld, claudeTurn } from "./session-locate-cache-world-test-fixture.ts";

const SESSION = "sess-known";
const REPLY = "RECOVERED_REPLY_MARK";
/** 这几种推送不会让页面离开「没查到」：型号用量、排队的话、送达状态。 */
const KINDS_THAT_LEAVE_THE_PAGE_AS_IS: readonly string[] = ["conversation_telemetry_updated", "conversation_queue_updated", "conversation_delivery_updated"];

const PageSchema = z.looseObject({ mode: z.string(), emptyReason: z.string().optional(), unknownReason: z.string().optional(), possiblyOutdated: z.unknown().optional() });

const opened: CacheHarness[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.close();
  vi.useRealTimers();
});

function setUp() {
  const host = new FlakyHost();
  const world = new ClaudeWorld(host, createTempRoot(), { shell: process.ppid, claude: process.pid });
  const h = createCacheHarness(world.harnessSpec());
  opened.push(h);
  return { host, world, h };
}

function pageOf(reply: HttpReply): z.infer<typeof PageSchema> {
  expect(reply.status).toBe(200);
  return PageSchema.parse(GetConversationOutputSchema.parse(parseJson(reply.text, z.unknown())));
}

/** 恢复后推给页面、会让它换内容或重取的推送。 */
async function pushesAfter(h: CacheHarness, recover: () => void): Promise<readonly string[]> {
  await h.advance(5_000);
  const seen = h.streamFrames().length;
  recover();
  await h.advance(30_000);
  return h.streamFrames().slice(seen).map((frame) => frame.kind).filter((kind) => !KINDS_THAT_LEAVE_THE_PAGE_AS_IS.includes(kind));
}

async function expectNormalAgain(h: CacheHarness): Promise<void> {
  const reply = await h.getConversation();
  expect(reply.text).toContain(REPLY);
  const page = pageOf(reply);
  expect(page.mode).toBe("conversation");
  expect(page.possiblyOutdated).toBeUndefined();
}

it("[恢复] 登记文件一时不见、后来又有了：页面收到推送，再读就是原来的对话", async () => {
  const { host, world, h } = setUp();
  world.useSession(SESSION, claudeTurn("进度怎么样", REPLY));
  expect(pageOf(await h.getConversation()).mode).toBe("conversation");
  host.removeFile(world.sessionFilePath());
  expect(pageOf(await h.open())).toMatchObject({ emptyReason: "session_not_found", unknownReason: "registration_not_found" });

  expect(await pushesAfter(h, () => { world.useSession(SESSION); })).not.toEqual([]);
  await expectNormalAgain(h);
});

it("[恢复] 看板第一次打开时就找不到登记、后来有了：页面收到推送，再读就是那段对话", async () => {
  const { world, h } = setUp();
  expect(pageOf(await h.open())).toMatchObject({ emptyReason: "session_not_found", unknownReason: "registration_not_found" });

  expect(await pushesAfter(h, () => { world.useSession(SESSION, claudeTurn("进度怎么样", REPLY)); })).not.toEqual([]);
  await expectNormalAgain(h);
});

it("[恢复] 读不到本机进程、顶着旧对话，后来好了：页面收到推送，「可能不是最新的」不再带", async () => {
  const { host, world, h } = setUp();
  world.useSession(SESSION, claudeTurn("进度怎么样", REPLY));
  expect(pageOf(await h.getConversation()).mode).toBe("conversation");
  host.removeFile(world.sessionFilePath());
  host.broken = true;
  expect(pageOf(await h.open())).toMatchObject({ mode: "conversation", possiblyOutdated: { reason: "local_probe_failed" } });

  expect(await pushesAfter(h, () => { host.broken = false; world.useSession(SESSION); })).not.toEqual([]);
  await expectNormalAgain(h);
});
