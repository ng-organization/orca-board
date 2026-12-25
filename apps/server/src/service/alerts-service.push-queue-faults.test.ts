// 按设备排队以后的出错与时限：超时那条照发且排在前面，过期从开送起算，换订阅不被旧地址挡住，读库出错不崩、不丢记录。
import { DEFAULT_GITLEAKS_TIMEOUT_MS, type LeakScanResult } from "@orca-board/leak-scan";
import { t } from "@orca-board/i18n";
import { expect, it, vi } from "vitest";
import { createFakePushService } from "../testing/web-push-test-fixture.ts";
import { agentEntry, setupAlertClock } from "./alert-rule-engine-test-fixture.ts";
import {
  PHONE, PHONE_TWO, SETTLED_MS, startAlerts, waitForAlertCondition,
} from "./alerts-service-test-fixture.ts";

setupAlertClock();

it("扫描挂住的那条到时限后降级成中性词照发，并排在后一条前面", async () => {
  const hung = Promise.withResolvers<LeakScanResult>();
  const seen = new Set<string>();
  const { board, subscribe, deliveredTo } = startAlerts({
    scanLines: ({ lines }) => {
      for (const line of lines) seen.add(line.text);
      return lines.some((line) => line.text === "挂住的名字") ? hung.promise : Promise.resolve({ kind: "clean" });
    },
  });
  const phone = subscribe(PHONE);
  board.reconcile([]);

  board.upsert(agentEntry("m1:t1", "new_reply", { name: "挂住的名字" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(seen.has("挂住的名字")).toBe(true); });
  board.upsert(agentEntry("m1:t2", "waiting:approval", { name: "正常次条" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(seen.has("正常次条")).toBe(true); });
  await vi.advanceTimersByTimeAsync(DEFAULT_GITLEAKS_TIMEOUT_MS * 2);

  await waitForAlertCondition(() => {
    expect(deliveredTo(phone).map((d) => d.payload.tag)).toEqual(["agent:m1:t1", "agent:m1:t2"]);
  });
  const first = deliveredTo(phone)[0];
  expect(deliveredTo(phone).map((d) => d.urgency)).toEqual(["normal", "high"]);
  expect(first?.payload.body).toContain(t("zh-CN", "common.neutral_ai_name"));
  expect(first?.plaintext).not.toContain("挂住的名字");
});

it("过期从开送起算：前面两条各占近 5 分钟，第三条照样送到且有效期是整 5 分钟", async () => {
  const slow = { status: 503, headers: { "retry-after": "290" } };
  const push = createFakePushService(slow, 403, slow, 403, 201);
  let scans = 0;
  const { board, subscribe, deliveredTo } = startAlerts({
    pushFetch: push.fetch,
    scanLines: () => { scans += 1; return Promise.resolve({ kind: "clean" }); },
  });
  const phone = subscribe(PHONE);
  board.reconcile([]);
  for (const agentId of ["m1:t1", "m1:t2", "m1:t3"]) {
    board.upsert(agentEntry(agentId, "error", { name: agentId }));
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    await waitForAlertCondition(() => { expect(scans).toBeGreaterThan(0); });
  }
  await waitForAlertCondition(() => { expect(push.requests).toHaveLength(1); });
  await vi.advanceTimersByTimeAsync(600_000);

  await waitForAlertCondition(() => {
    expect(deliveredTo(phone).map((d) => d.payload.tag)).toEqual(["agent:m1:t3"]);
  });
  expect(new Headers(push.requests.at(-1)?.init.headers).get("ttl")).toBe("300");
});

it.each(["直接换地址", "先退订再重新登记"])("旧地址还在退避重试时换了订阅（%s）：之后的提醒立刻到新地址，旧的不在它后面补到", async (how) => {
  const failing = createFakePushService({ status: 503, headers: { "retry-after": "60" } });
  const working = createFakePushService(201);
  let oldUrl = "";
  const { board, service, subscribe, deliveredTo } = startAlerts({
    pushFetch: (url, init) => (url === oldUrl ? failing.fetch(url, init) : working.fetch(url, init)),
  });
  oldUrl = subscribe(PHONE, "mobile", "old");
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(failing.requests).toHaveLength(1); });

  if (how === "先退订再重新登记") service.unsubscribePush(PHONE);
  const newUrl = subscribe(PHONE, "mobile", "new");
  const lastTagAtNewUrl = (): string | undefined => deliveredTo(newUrl).at(-1)?.payload.tag;
  board.upsert(agentEntry("m1:t2", "waiting:approval"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(lastTagAtNewUrl()).toBe("agent:m1:t2"); });

  await vi.advanceTimersByTimeAsync(600_000);
  expect(lastTagAtNewUrl()).toBe("agent:m1:t2");
});

it("合并到点读订阅出错：不抛出进程级异常、记警告，之后的提醒照推", async () => {
  const { board, store, warnings, subscribe, deliveredTo } = startAlerts();
  const phone = subscribe(PHONE);
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  const broken = vi.spyOn(store, "listPushSubscriptions").mockImplementation(() => { throw new Error("database is locked"); });
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(warnings).toContain("alerts_web_push_dispatch_failed");

  broken.mockRestore();
  board.upsert(agentEntry("m1:t2", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => {
    expect(deliveredTo(phone).map((d) => d.payload.tag)).toEqual(["agent:m1:t2"]);
  });
});

it("开送前读订阅出错一次：已送到的设备照样记账，后面的提醒两台都照推", async () => {
  const scan = Promise.withResolvers<LeakScanResult>();
  let scans = 0;
  const { board, store, logs, warnings, subscribe, deliveredTo } = startAlerts({
    scanLines: () => { scans += 1; return scan.promise; },
  });
  const phones = [subscribe(PHONE, "mobile", "p1"), subscribe(PHONE_TWO, "mobile", "p2")];
  const receivedTags = (): string[][] => phones.map((url) => deliveredTo(url).map((d) => d.payload.tag ?? ""));
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(scans).toBe(2); });
  vi.spyOn(store, "listPushSubscriptions").mockImplementationOnce(() => { throw new Error("database is locked"); });
  scan.resolve({ kind: "clean" });

  await waitForAlertCondition(() => {
    const delivered = receivedTags().flat().length;
    expect(delivered).toBeGreaterThan(0);
    expect(logs.filter((entry) => entry.event === "alerts_web_push_sent").map((entry) => entry.fields["deviceCount"])).toEqual([delivered]);
  });
  expect(warnings.length).toBeGreaterThan(0);

  board.upsert(agentEntry("m1:t2", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => {
    expect(receivedTags().map((tags) => tags.at(-1))).toEqual(["agent:m1:t2", "agent:m1:t2"]);
  });
});

it.each(["直接换地址", "先退订再重新登记"])("换订阅时还在扫描、没开送的提醒照样到新地址，先后不变（%s）", async (how) => {
  const scan = Promise.withResolvers<LeakScanResult>();
  let scans = 0;
  const { board, service, subscribe, deliveredTo } = startAlerts({
    scanLines: () => { scans += 1; return scan.promise; },
  });
  subscribe(PHONE, "mobile", "old");
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(scans).toBe(2); });

  if (how === "先退订再重新登记") service.unsubscribePush(PHONE);
  const newUrl = subscribe(PHONE, "mobile", "new");
  board.upsert(agentEntry("m1:t2", "waiting:approval"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(scans).toBe(4); });
  scan.resolve({ kind: "clean" });

  await waitForAlertCondition(() => {
    expect(deliveredTo(newUrl).map((d) => d.payload.tag)).toEqual(["agent:m1:t1", "agent:m1:t2"]);
  });
});

it("旧地址卡在重试时排在后面的提醒，换订阅以后照样发得出去，不跟着旧那条一起丢", async () => {
  const failing = createFakePushService({ status: 503, headers: { "retry-after": "60" } });
  const working = createFakePushService(201);
  let oldUrl = "";
  const seen = new Set<string>();
  const { board, subscribe, deliveredTo } = startAlerts({
    pushFetch: (url, init) => (url === oldUrl ? failing.fetch(url, init) : working.fetch(url, init)),
    scanLines: ({ lines }) => { for (const line of lines) seen.add(line.text); return Promise.resolve({ kind: "clean" }); },
  });
  oldUrl = subscribe(PHONE, "mobile", "old");
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error", { name: "卡住首条" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(failing.requests).toHaveLength(1); });
  board.upsert(agentEntry("m1:t2", "waiting:approval", { name: "排队次条" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(seen.has("排队次条")).toBe(true); });

  const newUrl = subscribe(PHONE, "mobile", "new");
  board.upsert(agentEntry("m1:t3", "error", { name: "换后新条" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await vi.advanceTimersByTimeAsync(600_000);

  await waitForAlertCondition(() => {
    const tags = deliveredTo(newUrl).map((d) => d.payload.tag);
    expect(tags.filter((tag) => tag !== "agent:m1:t1")).toEqual(["agent:m1:t2", "agent:m1:t3"]);
    expect(tags.indexOf("agent:m1:t1")).toBeLessThanOrEqual(0);
  });
});

it("同一份订阅重复登记（回到前台时会做）不掐断在途那条，退避完照样送到", async () => {
  const push = createFakePushService({ status: 503, headers: { "retry-after": "8" } }, 201);
  const { board, service, store, subscribe, deliveredTo } = startAlerts({ pushFetch: push.fetch });
  const url = subscribe(PHONE);
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(push.requests).toHaveLength(1); });

  const current = store.getPushSubscription(PHONE);
  service.subscribePush(PHONE, { endpoint: url, keys: current?.keys ?? { p256dh: "", auth: "" }, clientKind: "mobile" });
  await vi.advanceTimersByTimeAsync(8_000);
  await waitForAlertCondition(() => {
    expect(deliveredTo(url).map((d) => d.payload.tag)).toEqual(["agent:m1:t1"]);
  });
});

it("换订阅掐掉旧地址在途那条，是主动取消，不记成发送出错", async () => {
  const failing = createFakePushService({ status: 503, headers: { "retry-after": "60" } });
  const working = createFakePushService(201);
  let oldUrl = "";
  const { board, warnings, subscribe, deliveredTo } = startAlerts({
    pushFetch: (url, init) => (url === oldUrl ? failing.fetch(url, init) : working.fetch(url, init)),
  });
  oldUrl = subscribe(PHONE, "mobile", "old");
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(failing.requests).toHaveLength(1); });

  const newUrl = subscribe(PHONE, "mobile", "new");
  board.upsert(agentEntry("m1:t2", "waiting:approval"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(deliveredTo(newUrl).at(-1)?.payload.tag).toBe("agent:m1:t2"); });
  expect(warnings).not.toContain("alerts_web_push_delivery_error");
});

it("换订阅前那条扫描晚返回，不打乱新地址上后面两条的先后", async () => {
  const hung = Promise.withResolvers<LeakScanResult>();
  const seen = new Set<string>();
  const push = createFakePushService({ status: 503, headers: { "retry-after": "20" } }, 201);
  const { board, subscribe, deliveredTo } = startAlerts({
    pushFetch: push.fetch,
    scanLines: ({ lines }) => {
      for (const line of lines) seen.add(line.text);
      return lines.some((line) => line.text === "挂住首条") ? hung.promise : Promise.resolve({ kind: "clean" });
    },
  });
  subscribe(PHONE, "mobile", "old");
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error", { name: "挂住首条" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(seen.has("挂住首条")).toBe(true); });

  const newUrl = subscribe(PHONE, "mobile", "new");
  board.upsert(agentEntry("m1:t2", "waiting:approval", { name: "换后次条" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(seen.has("换后次条")).toBe(true); });
  hung.resolve({ kind: "clean" });
  await vi.advanceTimersByTimeAsync(0);
  await waitForAlertCondition(() => { expect(push.requests.length).toBeGreaterThan(0); });
  board.upsert(agentEntry("m1:t3", "error", { name: "换后末条" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(seen.has("换后末条")).toBe(true); });
  await vi.advanceTimersByTimeAsync(60_000);

  await waitForAlertCondition(() => {
    const tags = deliveredTo(newUrl).map((d) => d.payload.tag).filter((tag) => tag !== "agent:m1:t1");
    expect(tags).toEqual(["agent:m1:t2", "agent:m1:t3"]);
  });
});
