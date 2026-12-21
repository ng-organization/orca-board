// @vitest-environment happy-dom
// #1084 验收标准 4：设备列表上的推送状态、30 天没收到推送的提示与「发一条测试提醒」（ADR 0016「推送断了要能发现」）；
// 验收标准 5：新文案中英词典一一对应、不出现禁用词。
// 对外约定（data-testid，文字走 @orca-board/i18n）：每台设备行（现有 `device-row-<id>`）里
// - 推送状态：`device-push-status-<id>`，按 device.push 显示「已开启提醒」「未开启提醒」「需重新开启提醒」之一；
//   staleReminderSuggested 为真时行里另有温和提示「建议发一条测试提醒确认」；
// - 已订阅的设备有按钮 `device-test-push-<id>`（中文「发一条测试提醒」），点了调 alerts.sendTestPush({ deviceId })，
//   行里依次显示「发送中…」和「已发出」或含「失败」的反馈；没订阅的设备没有这个按钮。
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { HAN_RE, forbiddenWordFinder, stripNames, visibleCopyOf } from "../../testing/board-alerts/board-alerts-copy-test-fixture.ts";
import { SERVER_MS } from "../../testing/board-alerts/board-alerts-data-test-fixture.ts";
import { DESKTOP_VIEWPORT, IPHONE_VIEWPORT, setViewport, tap } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import {
  API_ORIGIN, CURRENT_DEVICE_ID, createAlertsFakeServer, type AlertsFakeServer, type DeviceSeed,
} from "../../testing/board-alerts/board-alerts-server-test-fixture.ts";
import { DevicesView } from "./DevicesView.tsx";

const OFFICE_MAC = CURRENT_DEVICE_ID;
const OWNER_IPHONE = "dev:0194c0a1b2c30002";
const LIVING_IPAD = "dev:0194c0a1b2c30003";
const OLD_ANDROID = "dev:0194c0a1b2c30004";

const DEVICES: readonly DeviceSeed[] = [
  {
    id: OFFICE_MAC, name: "办公室 Mac", pairedDaysAgo: 20, lastUsedHoursAgo: 0,
    push: { subscribed: true, lastPushStatus: "ok", lastPushDaysAgo: 1, lastSuccessDaysAgo: 1, consecutiveFailures: 0, needsReenableAlert: false, staleReminderSuggested: false },
  },
  {
    id: OWNER_IPHONE, name: "交办人的 iPhone", pairedDaysAgo: 60, lastUsedHoursAgo: 3,
    push: { subscribed: true, lastPushStatus: "ok", lastPushDaysAgo: 40, lastSuccessDaysAgo: 40, consecutiveFailures: 0, needsReenableAlert: false, staleReminderSuggested: true },
  },
  {
    id: LIVING_IPAD, name: "客厅 iPad", pairedDaysAgo: 10, lastUsedHoursAgo: 5,
    push: { subscribed: false, lastPushStatus: null, lastPushDaysAgo: null, lastSuccessDaysAgo: null, consecutiveFailures: 0, needsReenableAlert: false, staleReminderSuggested: false },
  },
  {
    id: OLD_ANDROID, name: "旧安卓手机", pairedDaysAgo: 90, lastUsedHoursAgo: 48,
    push: { subscribed: true, lastPushStatus: "expired", lastPushDaysAgo: 2, lastSuccessDaysAgo: 12, consecutiveFailures: 1, needsReenableAlert: true, staleReminderSuggested: false },
  },
];
const DEVICE_NAMES = DEVICES.map((d) => d.name);
const findForbiddenWords = forbiddenWordFinder([["前", "台"], ["有新", "回复"], ["在干", "活"], ["空", "着"], ["不报", "状态"]].map((parts) => parts.join("")));

const PHRASES = {
  enableButton: "开启提醒",
  reenableButton: "重新开启提醒",
  testButton: "发一条测试提醒",
  statusOn: "已开启提醒",
  statusOff: "未开启提醒",
  statusReenable: "需重新开启提醒",
  staleHint: "建议发一条测试提醒确认",
} as const;

const ZH: Readonly<Record<string, unknown>> = zhCnMessages;
const EN: Readonly<Record<string, unknown>> = enMessages;

function textsOf(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(textsOf);
  return [];
}

/** 中文词典里写着这句话的词条：先找一字不差的，没有再找包含它的。 */
function zhKeyFor(phrase: string): string | null {
  const entries = Object.entries(ZH);
  const exact = entries.find(([, value]) => textsOf(value).includes(phrase));
  const partial = entries.find(([, value]) => textsOf(value).some((text) => text.includes(phrase)));
  return (exact ?? partial)?.[0] ?? null;
}

/** 同一词条的英文里最长的一段固定文字（去掉 {占位}），用来在英文界面里认出这句。 */
function enStaticChunk(phrase: string): string {
  const key = zhKeyFor(phrase);
  const en = key === null ? [] : textsOf(EN[key]);
  const chunks = en.flatMap((text) => text.split(/\{[^}]+\}/u)).map((chunk) => chunk.trim());
  return chunks.reduce((best, chunk) => (chunk.length > best.length ? chunk : best), "");
}

function renderDevices(server: AlertsFakeServer, locale: Locale, viewport: { readonly width: number; readonly height: number }) {
  setViewport(viewport.width, viewport.height);
  const apiBundle = createBoardApiClient({ baseUrl: API_ORIGIN, getToken: () => "tok-owner-1084", fetch: server.fetch });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MobileDrawerContext value={null}>
        <DevicesView
          locale={locale} apiBundle={apiBundle} now={() => SERVER_MS} nowMs={SERVER_MS}
          onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
        />
      </MobileDrawerContext>
    </QueryClientProvider>,
  );
}

async function rowOf(id: string): Promise<HTMLElement> {
  return screen.findByTestId(`device-row-${id}`);
}

async function pushStatusOf(id: string): Promise<string> {
  const row = await rowOf(id);
  const status = await within(row).findByTestId(`device-push-status-${id}`);
  return status.textContent.trim();
}

afterEach(() => {
  cleanup();
  setViewport(1024, 768);
});

const LAYOUTS = [
  { name: "电脑 1280", viewport: DESKTOP_VIEWPORT },
  { name: "iPhone 390×844", viewport: IPHONE_VIEWPORT },
] as const;

it.each(LAYOUTS)("标准 4 推送状态（中文，$name）：已开启 / 未开启 / 需重新开启各自写清，30 天没收到推送的那台提示发一条测试提醒确认", async ({ viewport }) => {
  const server = createAlertsFakeServer();
  server.setDevices(DEVICES);
  renderDevices(server, "zh-CN", viewport);

  expect(await pushStatusOf(OFFICE_MAC)).toContain(PHRASES.statusOn);
  expect(await pushStatusOf(OWNER_IPHONE)).toContain(PHRASES.statusOn);
  expect(await pushStatusOf(LIVING_IPAD)).toContain(PHRASES.statusOff);
  const reenable = await pushStatusOf(OLD_ANDROID);
  expect(reenable).toContain(PHRASES.statusReenable);
  expect(reenable, "需重新开启的不写成已开启").not.toContain(PHRASES.statusOn);

  expect((await rowOf(OWNER_IPHONE)).textContent, "30 天没收到推送：温和提示").toContain(PHRASES.staleHint);
  for (const id of [OFFICE_MAC, LIVING_IPAD, OLD_ANDROID]) {
    expect((await rowOf(id)).textContent, `${id} 没到 30 天不提示`).not.toContain(PHRASES.staleHint);
  }

  for (const id of [OFFICE_MAC, OWNER_IPHONE]) {
    const button = within(await rowOf(id)).getByTestId(`device-test-push-${id}`);
    expect(visibleCopyOf(button), "按钮写「发一条测试提醒」").toContain(PHRASES.testButton);
  }
  expect(within(await rowOf(LIVING_IPAD)).queryByTestId(`device-test-push-${LIVING_IPAD}`), "没开提醒的设备没有测试按钮").toBeNull();
  for (const device of DEVICES) {
    expect(findForbiddenWords(visibleCopyOf(await rowOf(device.id))), `${device.name} 一行不出现禁用词`).toEqual([]);
  }
});

it.each(LAYOUTS)("标准 4 推送状态（英文，$name）：状态和提示走英文词典，三种状态说法各不相同，界面除设备名外没有中文", async ({ viewport }) => {
  const server = createAlertsFakeServer();
  server.setDevices(DEVICES);
  renderDevices(server, "en", viewport);

  const on = await pushStatusOf(OFFICE_MAC);
  const off = await pushStatusOf(LIVING_IPAD);
  const reenable = await pushStatusOf(OLD_ANDROID);
  expect(await pushStatusOf(OWNER_IPHONE)).toBe(on);
  expect(new Set([on, off, reenable]).size, "三种状态英文说法不同").toBe(3);
  expect(on).toContain(enStaticChunk(PHRASES.statusOn));
  expect(off).toContain(enStaticChunk(PHRASES.statusOff));
  expect(reenable).toContain(enStaticChunk(PHRASES.statusReenable));
  expect((await rowOf(OWNER_IPHONE)).textContent, "30 天提示的英文").toContain(enStaticChunk(PHRASES.staleHint));

  for (const device of DEVICES) {
    const copy = visibleCopyOf(await rowOf(device.id));
    expect(HAN_RE.test(stripNames(copy, DEVICE_NAMES)), `${device.name} 一行除设备名外没有写死的中文`).toBe(false);
    expect(findForbiddenWords(copy), `${device.name} 一行不出现禁用词`).toEqual([]);
  }
});

it("标准 4 发一条测试提醒（电脑鼠标点击，中文）：调 alerts.sendTestPush({ deviceId })，先显示发送中…，发出后显示已发出", async () => {
  const server = createAlertsFakeServer();
  server.setDevices(DEVICES);
  const held = server.holdNext("POST", "/api/alerts/push/test");
  renderDevices(server, "zh-CN", DESKTOP_VIEWPORT);
  const row = await rowOf(OFFICE_MAC);

  await userEvent.setup().click(within(row).getByTestId(`device-test-push-${OFFICE_MAC}`));
  await waitFor(() => { expect(server.requestsTo("POST", "/api/alerts/push/test").map((r) => r.body)).toEqual([{ deviceId: OFFICE_MAC }]); });
  await waitFor(() => { expect(row.textContent, "发送中提示").toMatch(/发送中/u); });
  held.release();
  await waitFor(() => { expect(row.textContent, "发出后的反馈").toMatch(/已发出/u); });
  expect(findForbiddenWords(visibleCopyOf(row))).toEqual([]);
});

it("标准 4 发一条测试提醒（iPhone 390×844 手指 tap，中文）：推送服务回失败时行里显示失败反馈", async () => {
  const server = createAlertsFakeServer();
  server.setDevices(DEVICES);
  server.setTestPushReply(OWNER_IPHONE, { kind: "result", status: "failed", httpStatus: 503 });
  renderDevices(server, "zh-CN", IPHONE_VIEWPORT);
  const row = await rowOf(OWNER_IPHONE);

  await tap(userEvent.setup(), within(row).getByTestId(`device-test-push-${OWNER_IPHONE}`));
  await waitFor(() => { expect(server.requestsTo("POST", "/api/alerts/push/test").map((r) => r.body)).toEqual([{ deviceId: OWNER_IPHONE }]); });
  await waitFor(() => { expect(row.textContent, "失败反馈").toMatch(/失败/u); });
  expect(row.textContent, "失败时不说已发出").not.toMatch(/已发出/u);
});

it.each([
  { name: "发出", reply: { kind: "result", status: "ok", httpStatus: 201 }, feedback: /\bsent\b/iu },
  { name: "后台报订阅不存在", reply: { kind: "http_error", httpStatus: 404, code: "PUSH_SUBSCRIPTION_NOT_FOUND" }, feedback: /fail|could ?n[o']?t|unable/iu },
] as const)("标准 4 发一条测试提醒（英文，$name）：反馈走英文词典", async ({ reply, feedback }) => {
  const server = createAlertsFakeServer();
  server.setDevices(DEVICES);
  server.setTestPushReply(OWNER_IPHONE, reply);
  renderDevices(server, "en", IPHONE_VIEWPORT);
  const row = await rowOf(OWNER_IPHONE);

  await tap(userEvent.setup(), within(row).getByTestId(`device-test-push-${OWNER_IPHONE}`));
  await waitFor(() => { expect(row.textContent).toMatch(feedback); });
  expect(HAN_RE.test(stripNames(visibleCopyOf(row), DEVICE_NAMES)), "英文反馈没有写死的中文").toBe(false);
});

it("标准 5 双语词典：按钮、状态、提示的中文都在词典里，同一词条有英文且英文不带中文、说的是 alert", () => {
  for (const phrase of Object.values(PHRASES)) {
    const key = zhKeyFor(phrase);
    expect(key, `中文词典里有「${phrase}」`).not.toBeNull();
    if (key === null) continue;
    const en = textsOf(EN[key]);
    expect(en.length, `${key} 有英文`).toBeGreaterThan(0);
    for (const text of en) {
      expect(text.trim().length, `${key} 英文不是空的`).toBeGreaterThan(0);
      expect(HAN_RE.test(text), `${key} 英文里没有中文`).toBe(false);
      expect(text, `${key} 英文用 alert 说提醒`).toMatch(/alert/iu);
    }
  }
});

it("标准 5 无禁用词：词典里所有讲提醒、推送的词条（中英两份）都不出现禁用词，且两份词典词条一一对应", () => {
  const related = Object.keys(ZH).filter((key) =>
    /alert|push|presence|badge/iu.test(key) || textsOf(ZH[key]).some((text) => /提醒|推送|角标/u.test(text)));
  expect(related.length, "词典里有提醒相关的词条").toBeGreaterThan(5);
  const enRelated = Object.keys(EN).filter((key) => /alert|push|presence|badge/iu.test(key));
  expect(enRelated.filter((key) => !(key in ZH)), "英文词典没有中文缺的提醒词条").toEqual([]);

  for (const key of related) {
    expect(key in EN, `${key} 两份词典都有`).toBe(true);
    const hits = [...textsOf(ZH[key]), ...textsOf(EN[key])].flatMap((text) => findForbiddenWords(text).map((word) => `${word}（${text}）`));
    expect(hits, `${key} 不出现禁用词`).toEqual([]);
  }
});
