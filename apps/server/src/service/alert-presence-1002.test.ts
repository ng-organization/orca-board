// #1002 验收测试（标准 1）：交办人在用看板 2 分钟抑制——任一台设备页面可见且 2 分钟内动过就不推手机，走开满 2 分钟、
// 切后台或被清理（且没有别的活跃设备）就恢复。
// 被测模块 apps/server/src/service/alert-presence-tracker.ts 的约定见 alert-rule-engine-1002.test.ts 开头；
// 时间一律经 nowMs 注入（另装了假时钟），不真等。
import { expect, it } from "vitest";
import { T0, createPresence, setupAlertTest } from "./alert-rule-engine-1002-test-fixture.ts";

setupAlertTest("presence");

const LAPTOP = "dev:laptop1002";
const PHONE = "dev:phone10020";
const WINDOW = 120_000;

it("标准 1：没有设备上报时不抑制", async () => {
  const p = await createPresence();
  expect(await p.state(T0)).toMatchObject({ pushSuppressed: false, suppressUntilMs: null });
});

it("标准 1：任一设备上报 visible: true 后 2 分钟内抑制，满 2 分钟自动恢复", async () => {
  const p = await createPresence();
  await p.report(LAPTOP, true, T0);
  expect(await p.state(T0)).toMatchObject({ pushSuppressed: true, suppressUntilMs: T0 + WINDOW });
  expect(await p.state(T0 + WINDOW - 1)).toMatchObject({ pushSuppressed: true, suppressUntilMs: T0 + WINDOW });
  expect(await p.state(T0 + WINDOW + 1)).toMatchObject({ pushSuppressed: false, suppressUntilMs: null });
});

it("标准 1：多台设备时任一台仍页面可见且在 2 分钟内就保持抑制，抑制到最晚一台的活跃时间 + 2 分钟", async () => {
  const p = await createPresence();
  await p.report(LAPTOP, true, T0);
  await p.report(PHONE, true, T0 + 60_000);
  expect(await p.state(T0 + 150_000)).toMatchObject({ pushSuppressed: true, suppressUntilMs: T0 + 60_000 + WINDOW });
  await p.report(LAPTOP, true, T0 + 100_000);
  expect(await p.state(T0 + 190_000)).toMatchObject({ pushSuppressed: true, suppressUntilMs: T0 + 100_000 + WINDOW });
  expect(await p.state(T0 + 100_000 + WINDOW + 1)).toMatchObject({ pushSuppressed: false, suppressUntilMs: null });
});

it("标准 1：设备切后台（visible: false）立即退出活跃；还有别的设备页面可见时保持，都切后台后立即解除", async () => {
  const p = await createPresence();
  await p.report(LAPTOP, true, T0);
  await p.report(PHONE, true, T0 + 1_000);
  await p.report(PHONE, false, T0 + 2_000);
  expect(await p.state(T0 + 2_000)).toMatchObject({ pushSuppressed: true, suppressUntilMs: T0 + WINDOW });
  await p.report(LAPTOP, false, T0 + 3_000);
  expect(await p.state(T0 + 3_000)).toMatchObject({ pushSuppressed: false, suppressUntilMs: null });
});

it("标准 1：设备被清理（clearDevice）后，若没有别的活跃设备立即解除", async () => {
  const p = await createPresence();
  await p.report(LAPTOP, true, T0);
  await p.report(PHONE, true, T0 + 1_000);
  await p.clear(PHONE);
  expect(await p.state(T0 + 2_000)).toMatchObject({ pushSuppressed: true, suppressUntilMs: T0 + WINDOW });
  await p.clear(LAPTOP);
  expect(await p.state(T0 + 2_000)).toMatchObject({ pushSuppressed: false, suppressUntilMs: null });
});
