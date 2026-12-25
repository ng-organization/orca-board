// 同一台设备的手机推送先后与不堵死性质测试及具体用例：
// 永远成立的话：不管哪一条的扫描或推送快慢、重试几次，同一台设备收到推送的先后，跟提醒触发的先后一样；一条卡住或失败，后面的照样发得出去。
import { parseAlertNavigationUrl, type AgentProvider, type AlertSeverity } from "@orca-board/contract";
import { DEFAULT_GITLEAKS_TIMEOUT_MS, type LeakScanResult, type ScanSourceLine } from "@orca-board/leak-scan";
import { expect, it, vi } from "vitest";
import type { PushFetchFn } from "../adapters/web-push-http.ts";
import { DEFAULT_PUSH_EXPIRATION_MS } from "../adapters/web-push-sender.ts";
import type { PushPayload } from "../testing/alerts-push-inbox-test-fixture.ts";
import { createFakePushService, type FakePushService, type PushReply } from "../testing/web-push-test-fixture.ts";
import { PROJECT_ORCA, agentEntry, setupAlertClock } from "./alert-rule-engine-test-fixture.ts";
import {
  PHONE, PHONE_TWO, SETTLED_MS, createClockWait, expectPushes, startAlerts, waitForAlertCondition,
  type AlertsHarness, type DeliveredPushEntry,
} from "./alerts-service-test-fixture.ts";

setupAlertClock();

type DeviceSlot = "p1" | "p2";
type AlertableStepState = "error" | "new_reply" | "waiting:approval" | "waiting:answer" | "waiting:login";

interface SampleStep {
  readonly agentId: string;
  readonly provider: AgentProvider;
  readonly state: AlertableStepState;
  readonly aiName: string;
  readonly scanMs: number;
  readonly scanOutcome?: "clean" | "error";
  readonly forbidRawName?: boolean;
  readonly replies?: Readonly<Partial<Record<DeviceSlot, readonly PushReply[]>>>;
  readonly mustArriveOn: readonly DeviceSlot[];
}

interface PushOrderSample {
  readonly sampleName: string;
  readonly devices: readonly DeviceSlot[];
  readonly steps: readonly SampleStep[];
  readonly settleMs: number;
  readonly fastDeviceMustBeatMs?: number;
}

const EXPECTED_STEP_PAYLOAD: Readonly<Record<AlertableStepState, { readonly focus: AlertSeverity; readonly actionLabel: string }>> = {
  error: { focus: "error", actionLabel: "出错" },
  new_reply: { focus: "new_reply", actionLabel: "待查看" },
  "waiting:approval": { focus: "waiting", actionLabel: "等你批准" },
  "waiting:answer": { focus: "waiting", actionLabel: "等你回答" },
  "waiting:login": { focus: "waiting", actionLabel: "等你登录" },
};

const PUSH_ORDER_SAMPLES: readonly PushOrderSample[] = [
  {
    sampleName: "前慢后快：第一条扫描慢，后两条扫描快（覆盖 Claude / Codex / Antigravity）",
    devices: ["p1"],
    settleMs: 25_000,
    steps: [
      { agentId: "m1:claude1", provider: "claude_code", state: "error", aiName: "慢扫甲", scanMs: 14_000, mustArriveOn: ["p1"] },
      { agentId: "m1:codex2", provider: "codex", state: "new_reply", aiName: "快扫乙", scanMs: 0, mustArriveOn: ["p1"] },
      { agentId: "m1:agy3", provider: "agy", state: "waiting:answer", aiName: "快扫丙", scanMs: 0, mustArriveOn: ["p1"] },
    ],
  },
  {
    sampleName: "前快后慢：第一条扫描快，第二条扫描慢",
    devices: ["p1"],
    settleMs: 20_000,
    steps: [
      { agentId: "m1:claude1", provider: "claude_code", state: "new_reply", aiName: "快扫首条", scanMs: 0, mustArriveOn: ["p1"] },
      { agentId: "m1:codex2", provider: "codex", state: "waiting:approval", aiName: "慢扫次条", scanMs: 12_000, mustArriveOn: ["p1"] },
    ],
  },
  {
    sampleName: "前一条重试：第一条遇 503 退避重试两次后成功，重试期间后续与同 AI 升级提醒触发",
    devices: ["p1"],
    settleMs: 30_000,
    steps: [
      {
        agentId: "m1:claude1", provider: "claude_code", state: "error", aiName: "重试首条", scanMs: 0,
        replies: { p1: [{ status: 503, headers: { "retry-after": "8" } }, { status: 503, headers: { "retry-after": "8" } }, 201] },
        mustArriveOn: ["p1"],
      },
      { agentId: "m1:codex2", provider: "codex", state: "new_reply", aiName: "重试期次条", scanMs: 0, mustArriveOn: ["p1"] },
      { agentId: "m1:claude1", provider: "claude_code", state: "waiting:approval", aiName: "同AI升级批准", scanMs: 0, mustArriveOn: ["p1"] },
    ],
  },
  {
    sampleName: "前一条最终失败：第一条 503 重试后 403 失败，后两条前慢后快仍按先后送达",
    devices: ["p1"],
    settleMs: 30_000,
    steps: [
      {
        agentId: "m1:claude1", provider: "claude_code", state: "error", aiName: "终败首条", scanMs: 0,
        replies: { p1: [{ status: 503, headers: { "retry-after": "8" } }, 403] },
        mustArriveOn: [],
      },
      { agentId: "m1:codex2", provider: "codex", state: "error", aiName: "后续慢扫", scanMs: 12_000, mustArriveOn: ["p1"] },
      { agentId: "m1:agy3", provider: "agy", state: "new_reply", aiName: "后续快扫", scanMs: 0, mustArriveOn: ["p1"] },
    ],
  },
  {
    sampleName: "前一条扫描挂到 gitleaks 20 秒超时回 error：降级后不晚于同 AI 新提醒到达",
    devices: ["p1"],
    settleMs: DEFAULT_GITLEAKS_TIMEOUT_MS + 15_000,
    steps: [
      {
        agentId: "m1:claude1", provider: "claude_code", state: "new_reply", aiName: "秘密超时旧回复",
        scanMs: DEFAULT_GITLEAKS_TIMEOUT_MS, scanOutcome: "error", forbidRawName: true, mustArriveOn: ["p1"],
      },
      { agentId: "m1:claude1", provider: "claude_code", state: "waiting:approval", aiName: "同AI新批准", scanMs: 0, mustArriveOn: ["p1"] },
    ],
  },
  {
    sampleName: "前一条扫描一直不返回又超时：超过 5 分钟才晚返回时不堵后一条、不漏原文、不事后补发顶掉新提醒",
    devices: ["p1"],
    settleMs: DEFAULT_PUSH_EXPIRATION_MS + 45_000,
    steps: [
      {
        agentId: "m1:claude1", provider: "claude_code", state: "new_reply", aiName: "秘密永挂旧名",
        scanMs: DEFAULT_PUSH_EXPIRATION_MS + 30_000, forbidRawName: true, mustArriveOn: ["p1"],
      },
      { agentId: "m1:claude1", provider: "claude_code", state: "waiting:approval", aiName: "同AI后续批准", scanMs: 0, mustArriveOn: ["p1"] },
    ],
  },
  {
    sampleName: "两台设备一快一慢：慢设备 503 退避重试不乱序，快设备不等慢设备",
    devices: ["p1", "p2"],
    settleMs: 35_000,
    fastDeviceMustBeatMs: 2 * SETTLED_MS + 2_000,
    steps: [
      {
        agentId: "m1:claude1", provider: "claude_code", state: "error", aiName: "双机首条", scanMs: 0,
        replies: { p1: [{ status: 503, headers: { "retry-after": "20" } }, 201], p2: [201] },
        mustArriveOn: ["p1", "p2"],
      },
      {
        agentId: "m1:codex2", provider: "codex", state: "new_reply", aiName: "双机次条", scanMs: 0,
        replies: { p1: [201], p2: [201] },
        mustArriveOn: ["p1", "p2"],
      },
    ],
  },
];

function matchesStep(step: SampleStep, payload: PushPayload): boolean {
  const expected = EXPECTED_STEP_PAYLOAD[step.state];
  if (payload.tag !== `agent:${step.agentId}`) return false;
  if (!payload.body.endsWith(` · ${expected.actionLabel}`)) return false;
  const nav = payload.url !== undefined ? parseAlertNavigationUrl(payload.url, "https://orca.local") : null;
  return nav !== null && nav.agentId === step.agentId && nav.focus === expected.focus;
}

function findUniqueStepIndex(steps: readonly SampleStep[], payload: PushPayload): number {
  let matchedIdx = -1;
  for (const [idx, step] of steps.entries()) {
    if (!matchesStep(step, payload)) continue;
    if (matchedIdx !== -1) return -1;
    matchedIdx = idx;
  }
  return matchedIdx;
}

function formatPushSummary(payload: PushPayload): string {
  return `tag=${String(payload.tag)} url=${String(payload.url)} body=${payload.body}`;
}

function requireStepIndex(steps: readonly SampleStep[], payload: PushPayload, context: string): number {
  const idx = findUniqueStepIndex(steps, payload);
  if (idx < 0) throw new Error(`认不出这条推送（${context}）: ${formatPushSummary(payload)}`);
  return idx;
}

function buildSampleScanner(
  steps: readonly SampleStep[],
  waitClock: (ms: number) => Promise<void>,
  onScanReady: (lines: readonly ScanSourceLine[]) => void,
): (params: { readonly lines: readonly ScanSourceLine[] }) => Promise<LeakScanResult> {
  return async ({ lines }) => {
    onScanReady(lines);
    const matched = steps.find((step) => lines.some((line) => line.text === step.aiName));
    if (matched === undefined) return { kind: "clean" };
    if (matched.scanMs > 0) await waitClock(matched.scanMs);
    return matched.scanOutcome === "error"
      ? { kind: "error", message: "gitleaks timed out after 20s" }
      : { kind: "clean" };
  };
}

function buildSamplePushFetch(
  steps: readonly SampleStep[],
  endpoints: ReadonlyMap<string, DeviceSlot>,
  unrecognizedOut: string[],
  getDecrypt: () => AlertsHarness["decryptRequest"],
): PushFetchFn {
  const buckets = new Map<string, FakePushService>();
  return (url, init) => {
    const slot = endpoints.get(url);
    const { payload } = getDecrypt()(url, init);
    const stepIdx = findUniqueStepIndex(steps, payload);
    if (slot === undefined || stepIdx < 0) {
      unrecognizedOut.push(`设备=${String(slot)} ${formatPushSummary(payload)}`);
      return Promise.resolve(new Response(null, { status: 201 }));
    }
    const key = `${slot}:${String(stepIdx)}`;
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      const configured = steps[stepIdx]?.replies?.[slot];
      bucket = createFakePushService(...(configured !== undefined && configured.length > 0 ? configured : [201]));
      buckets.set(key, bucket);
    }
    return bucket.fetch(url, init);
  };
}

async function triggerSampleSteps(
  sample: PushOrderSample,
  harness: AlertsHarness,
  readyLineTexts: ReadonlySet<string>,
): Promise<void> {
  for (const [stepIdx, step] of sample.steps.entries()) {
    harness.board.upsert(agentEntry(step.agentId, step.state, { provider: step.provider, name: step.aiName }));
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    if (stepIdx === 0 || sample.fastDeviceMustBeatMs === undefined) {
      const requireProject = stepIdx === 0;
      await waitForAlertCondition(() => {
        expect(readyLineTexts.has(step.aiName) && (!requireProject || readyLineTexts.has(PROJECT_ORCA.name))).toBe(true);
      });
    }
  }
}

function deviceHasRequiredSteps(
  steps: readonly SampleStep[],
  slot: DeviceSlot,
  delivered: readonly DeliveredPushEntry[],
): boolean {
  const indices = delivered.map((entry) => findUniqueStepIndex(steps, entry.payload));
  if (indices.includes(-1)) return true;
  return steps.every((step, idx) => !step.mustArriveOn.includes(slot) || indices.includes(idx));
}

function hasAllRequiredDeliveries(
  sample: PushOrderSample,
  harness: AlertsHarness,
  slotUrls: Readonly<Partial<Record<DeviceSlot, string>>>,
  unrecognizedPushes: readonly string[],
): boolean {
  if (unrecognizedPushes.length > 0) return true;
  return sample.devices.every((slot) => deviceHasRequiredSteps(sample.steps, slot, harness.deliveredTo(slotUrls[slot])));
}

function assertDeviceDeliveries(
  sample: PushOrderSample,
  slot: DeviceSlot,
  delivered: readonly DeliveredPushEntry[],
): void {
  const indices = delivered.map((entry) => requireStepIndex(sample.steps, entry.payload, `设备 ${slot}`));
  const sortedUnique = [...new Set(indices)].sort((a, b) => a - b);
  expect(indices, `设备 ${slot} 收到的提醒编号须严格递增且无重复`).toEqual(sortedUnique);
  expect(delivered.map((entry) => entry.urgency)).toEqual(indices.map((i) => (sample.steps[i]?.state === "new_reply" ? "normal" : "high")));
  const required = sample.steps
    .map((step, idx) => ({ step, idx }))
    .filter(({ step }) => step.mustArriveOn.includes(slot))
    .map(({ idx }) => idx);
  expect(required.filter((idx) => !indices.includes(idx)), `设备 ${slot} 应送达的后续提醒一条不能少`).toEqual([]);
  for (const step of sample.steps.filter((s) => s.forbidRawName === true)) {
    expect(
      delivered.some((d) => d.plaintext.includes(step.aiName)),
      `扫描超时或挂死的提醒不得在推送中露出未放行原文: ${step.aiName}`,
    ).toBe(false);
  }
}

it.each(PUSH_ORDER_SAMPLES)(
  "性质：同一台设备收到推送的先后与提醒触发一致，前一条卡住或失败不堵后面（$sampleName）",
  async (sample) => {
    const startMs = Date.now();
    const waitClock = createClockWait();
    const readyLineTexts = new Set<string>();
    const endpoints = new Map<string, DeviceSlot>();
    const unrecognizedPushes: string[] = [];
    const decryptBox: { current: AlertsHarness["decryptRequest"] | undefined } = { current: undefined };
    const harness = startAlerts({
      scanLines: buildSampleScanner(sample.steps, waitClock, (lines) => {
        for (const line of lines) readyLineTexts.add(line.text);
      }),
      pushFetch: buildSamplePushFetch(sample.steps, endpoints, unrecognizedPushes, () => {
        if (decryptBox.current === undefined) throw new Error("decryptRequest not wired");
        return decryptBox.current;
      }),
    });
    decryptBox.current = harness.decryptRequest;
    const slotUrls: Partial<Record<DeviceSlot, string>> = {};
    for (const slot of sample.devices) {
      const url = harness.subscribe(slot === "p1" ? PHONE : PHONE_TWO, "mobile", slot);
      endpoints.set(url, slot);
      slotUrls[slot] = url;
    }
    harness.board.reconcile([]);

    await triggerSampleSteps(sample, harness, readyLineTexts);
    await waitForAlertCondition(() => {
      expect(
        sample.fastDeviceMustBeatMs === undefined || harness.deliveredTo(slotUrls.p2).length === sample.steps.length,
        "快设备应在慢设备退避结束前就收齐全部提醒",
      ).toBe(true);
    });
    const p2Early = harness.deliveredTo(slotUrls.p2);
    const fastElapsedOnP2 =
      sample.fastDeviceMustBeatMs !== undefined
        ? (p2Early.length === sample.steps.length ? Math.max(...p2Early.map((d) => d.deliveredAtMs - startMs)) : Infinity)
        : 0;
    await vi.advanceTimersByTimeAsync(sample.settleMs);
    await waitForAlertCondition(() => {
      expect(hasAllRequiredDeliveries(sample, harness, slotUrls, unrecognizedPushes), "应送达的提醒在时限内完成真实读写并送达").toBe(true);
    });

    if (unrecognizedPushes.length > 0) throw new Error(`认不出这条推送: ${unrecognizedPushes.join(" | ")}`);
    for (const slot of sample.devices) assertDeviceDeliveries(sample, slot, harness.deliveredTo(slotUrls[slot]));
    expect(
      sample.fastDeviceMustBeatMs === undefined || fastElapsedOnP2 <= sample.fastDeviceMustBeatMs,
      "快设备应在慢设备退避结束前就收齐全部提醒",
    ).toBe(true);
  },
);

it("第一条合并提醒扫描慢、第二条单条提醒扫描快：按触发先后先到 high 后到 normal", async () => {
  const firstScan = Promise.withResolvers<LeakScanResult>();
  let firstScanCalls = 0;
  let secondScanDone = false;
  const { board, push, subscribe, deliveredTo } = startAlerts({
    scanLines: ({ lines }) => {
      if (lines.some((line) => line.text === "慢扫甲" || line.text === "慢扫乙")) {
        firstScanCalls += 1;
        return firstScan.promise;
      }
      if (lines.some((line) => line.text === "快扫丙")) secondScanDone = true;
      return Promise.resolve({ kind: "clean" });
    },
  });
  const phone = subscribe(PHONE);
  board.reconcile([]);

  board.upsert(agentEntry("m1:t1", "error", { name: "慢扫甲" }));
  board.upsert(agentEntry("m1:t2", "error", { name: "慢扫乙" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(firstScanCalls).toBe(2); });

  board.upsert(agentEntry("m1:t3", "new_reply", { name: "快扫丙" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(secondScanDone).toBe(true); });
  firstScan.resolve({ kind: "clean" });

  await expectPushes(push, [[phone, "high"], [phone, "normal"]]);
  await waitForAlertCondition(() => {
    expect(deliveredTo(phone).map((d) => d.payload.tag)).toEqual(["merged", "agent:m1:t3"]);
  });
});

it("同一个 AI 先后两条（新回复，然后等批准）：旧的不会晚于新的到去盖掉批准提醒", async () => {
  const firstScan = Promise.withResolvers<LeakScanResult>();
  let calls = 0;
  const { board, push, subscribe, deliveredTo } = startAlerts({
    scanLines: () => {
      calls += 1;
      return calls <= 2 ? firstScan.promise : Promise.resolve({ kind: "clean" });
    },
  });
  const phone = subscribe(PHONE);
  board.reconcile([]);

  board.upsert(agentEntry("m1:t1", "new_reply"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(calls).toBe(2); });

  board.upsert(agentEntry("m1:t1", "waiting:approval"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => { expect(calls).toBe(4); });
  firstScan.resolve({ kind: "clean" });

  await expectPushes(push, [[phone, "normal"], [phone, "high"]]);
  await waitForAlertCondition(() => { expect(deliveredTo(phone)).toHaveLength(2); });
  const delivered = deliveredTo(phone);
  expect(delivered.map((d) => d.payload.tag)).toEqual(["agent:m1:t1", "agent:m1:t1"]);
  expect(delivered[0]?.payload.body).toContain("待查看");
  expect(delivered[0]?.payload.url).toContain("focus=new_reply");
  expect(delivered[1]?.payload.body).toContain("等你批准");
  expect(delivered[1]?.payload.url).toContain("focus=waiting");
});

interface NonBlockingFaultCase {
  readonly caseName: string;
  readonly firstScanKind: "throw" | "error" | "clean" | "hang-forever";
  readonly firstPushReplies: readonly PushReply[];
  readonly maxWaitMs: number;
  readonly arrives: readonly (readonly [string, string])[];
}

const SECOND_ONLY = [["agent:m1:t2", "normal"]] as const;
const BOTH_IN_ORDER = [["agent:m1:t1", "high"], ...SECOND_ONLY] as const;

const NON_BLOCKING_FAULT_CASES: readonly NonBlockingFaultCase[] = [
  { caseName: "前一条扫描抛异常", firstScanKind: "throw", firstPushReplies: [201], maxWaitMs: 5_000, arrives: BOTH_IN_ORDER },
  { caseName: "前一条扫描回 error", firstScanKind: "error", firstPushReplies: [201], maxWaitMs: 5_000, arrives: BOTH_IN_ORDER },
  { caseName: "前一条推送直接失败（403）", firstScanKind: "clean", firstPushReplies: [403], maxWaitMs: 5_000, arrives: SECOND_ONLY },
  {
    caseName: "前一条推送退避重试中（503 Retry-After 10 秒）",
    firstScanKind: "clean", firstPushReplies: [{ status: 503, headers: { "retry-after": "10" } }, 201], maxWaitMs: 15_000, arrives: BOTH_IN_ORDER,
  },
  {
    caseName: "前一条推送请求长时间挂着直到 5 分钟过期上限放弃",
    firstScanKind: "clean", firstPushReplies: ["hang"], maxWaitMs: DEFAULT_PUSH_EXPIRATION_MS, arrives: SECOND_ONLY,
  },
  {
    caseName: "前一条私人词扫描长时间挂着不返回（在 5 分钟过期上限内放行后一条）",
    firstScanKind: "hang-forever", firstPushReplies: [201], maxWaitMs: DEFAULT_PUSH_EXPIRATION_MS, arrives: BOTH_IN_ORDER,
  },
];

it.each(NON_BLOCKING_FAULT_CASES)(
  "前一条异常或卡住不堵死后面（$caseName）：后一条在既有时限内照样发出",
  async ({ firstScanKind, firstPushReplies, maxWaitMs, arrives }) => {
    const neverSettled = new Promise<LeakScanResult>(() => undefined);
    const firstTransport = createFakePushService(...firstPushReplies);
    const secondTransport = createFakePushService(201);
    const seenScanTexts = new Set<string>();
    const { board, subscribe, deliveredTo } = startAlerts({
      scanLines: ({ lines }) => {
        for (const line of lines) seenScanTexts.add(line.text);
        if (!lines.some((line) => line.text === "未扫完秘密名")) return Promise.resolve({ kind: "clean" });
        if (firstScanKind === "throw") return Promise.reject(new Error("scanner crashed"));
        if (firstScanKind === "error") return Promise.resolve({ kind: "error", message: "gitleaks failed" });
        if (firstScanKind === "hang-forever") return neverSettled;
        return Promise.resolve({ kind: "clean" });
      },
      pushFetch: (url, init) => {
        const urgency = new Headers(init.headers).get("urgency");
        return urgency === "high" ? firstTransport.fetch(url, init) : secondTransport.fetch(url, init);
      },
    });
    const phone = subscribe(PHONE);
    board.reconcile([]);

    board.upsert(agentEntry("m1:t1", "error", { name: "未扫完秘密名" }));
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    await waitForAlertCondition(() => {
      const firstDispatched = firstScanKind === "hang-forever" || firstTransport.requests.length >= 1;
      expect(seenScanTexts.has("未扫完秘密名") && seenScanTexts.has(PROJECT_ORCA.name) && firstDispatched).toBe(true);
    });

    board.upsert(agentEntry("m1:t2", "new_reply", { name: "正常次条" }));
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    await waitForAlertCondition(() => { expect(seenScanTexts.has("正常次条")).toBe(true); });
    await vi.advanceTimersByTimeAsync(maxWaitMs);

    await waitForAlertCondition(() => {
      expect(deliveredTo(phone).map((d) => [d.payload.tag, d.urgency])).toEqual(arrives);
    });
    const delivered = deliveredTo(phone);
    const leaksRawSecret = firstScanKind !== "clean" && delivered.some((d) => d.plaintext.includes("未扫完秘密名"));
    expect(leaksRawSecret).toBe(false);
  },
);

it("两台设备：一台卡在退避重试时不拖慢另一台，且慢设备恢复后也按触发先后收到", async () => {
  const p1First = createFakePushService({ status: 503, headers: { "retry-after": "30" } }, 201);
  const fast = createFakePushService(201);
  let p1Url = "";
  const { board, subscribe, deliveredTo } = startAlerts({
    pushFetch: (url, init) => {
      const urgency = new Headers(init.headers).get("urgency");
      return url === p1Url && urgency === "high" ? p1First.fetch(url, init) : fast.fetch(url, init);
    },
  });
  p1Url = subscribe(PHONE, "mobile", "p1");
  const p2Url = subscribe(PHONE_TWO, "mobile", "p2");
  board.reconcile([]);

  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => {
    expect(p1First.requests).toHaveLength(1);
    expect(
      deliveredTo(p2Url).map((d) => [d.payload.tag, d.urgency]),
      "慢设备还在等 30 秒重试时，快设备不应被堵住",
    ).toEqual([["agent:m1:t1", "high"]]);
  });

  board.upsert(agentEntry("m1:t2", "new_reply"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await waitForAlertCondition(() => {
    expect(
      deliveredTo(p2Url).map((d) => [d.payload.tag, d.urgency]),
      "慢设备还在等 30 秒重试时，快设备已经按先后收齐两条",
    ).toEqual([["agent:m1:t1", "high"], ["agent:m1:t2", "normal"]]);
  });
  expect(deliveredTo(p1Url)).toEqual([]);

  await vi.advanceTimersByTimeAsync(30_000);
  await waitForAlertCondition(() => {
    expect(
      deliveredTo(p1Url).map((d) => [d.payload.tag, d.urgency]),
      "慢设备重试成功后再发第二条，先后同样与触发一致",
    ).toEqual([["agent:m1:t1", "high"], ["agent:m1:t2", "normal"]]);
  });
});
