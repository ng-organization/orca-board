// 验收测试：起旁活的结果经完整命令行 `orca side start` 打给人看时，真正的原因还在，不再是「后台服务当前不可达」。
// 真后台（假 herdr-core）+ 以子进程跑 apps/cli 的 orca 入口。一次冷启动要两三秒，放 e2e 档。
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { afterEach, expect, it } from "vitest";
import { trustDialog } from "./claude-startup-dialogs-test-fixture.ts";
import { runCleanups } from "./work-group-server-test-fixture.ts";
import {
  PROMPT, RAW_MARK, SIDE_CWD, accountToml, bootSide, createSideHarness, launchedSide, startSideByCli,
} from "./work-groups-side-launch-test-fixture.ts";
import { rpcError } from "./work-groups-spawn-delivery-test-fixture.ts";

afterEach(runCleanups);

const VAGUE = [enMessages, zhCnMessages].flatMap((messages) => [messages["errors.message.backend_unavailable"], messages["errors.message.invalid_input"]]);
const NOT_IN_OUTPUT = [...VAGUE, "OLD-OUTPUT-MARK", "No, exit", RAW_MARK, "/srv/orca", "/tmp/orca-side"];
const RETRY = /retry|again|重试|再起/iu;

it("默认配置的研究角色：命令回成功，任务恰好送到一次", async () => {
  const h = await createSideHarness();
  const { code, output } = await startSideByCli(h, await bootSide(h));
  expect(code, output).toBe(0);
  const texts = h.core.sendsTo(launchedSide(h).address).map((send) => send.text);
  expect(texts).toHaveLength(1);
  expect(texts[0]).toContain(PROMPT);
});

it("停在信任框上、目录对不上：命令行写明是信任框、哪个终端、下一步怎么办，不写笼统那句，不带屏幕上的字和本机路径", async () => {
  const h = await createSideHarness();
  const server = await bootSide(h);
  h.named.dialogFor = (cwd) => trustDialog({ directory: `${cwd}-2`, above: ["OLD-OUTPUT-MARK"] });
  const { code, output } = await startSideByCli(h, server);
  expect(code, output).not.toBe(0);
  expect(output).toMatch(/trust|信任/iu);
  expect(output).toMatch(new RegExp(String.raw`\b${launchedSide(h).address}\b`, "u"));
  expect(output).toMatch(RETRY);
  expect(NOT_IN_OUTPUT.filter((mark) => output.includes(mark))).toEqual([]);
});

it("herdr-core 没让起：命令行写明是起终端这一步没成、下一步怎么办，不写笼统那句，不带异常原文", async () => {
  const h = await createSideHarness();
  const server = await bootSide(h);
  h.named.runError = rpcError("spawn_failed", `${RAW_MARK} ${SIDE_CWD}`);
  const { code, output } = await startSideByCli(h, server);
  expect(h.spawn.runs, "走到起终端这一步了").toHaveLength(1);
  expect(code, output).not.toBe(0);
  expect(output).toMatch(/(?:not|n't|fail\w*)[^"]*(?:start|launch|deliver)|(?:没|未|失败)/iu);
  expect(output).toMatch(RETRY);
  expect(NOT_IN_OUTPUT.filter((mark) => output.includes(mark))).toEqual([]);
});

it("账号绑定真没配：命令行写明是哪个账号短名、哪台电脑没配", async () => {
  const h = await createSideHarness();
  const { code, output } = await startSideByCli(h, await bootSide(h, accountToml("cc-side", ["box2-core-id"])));
  expect(code, output).not.toBe(0);
  expect(output).toContain("cc-side");
  expect(output).toMatch(/\bm1\b/u);
});

it("替人确认过信任框、起成了：命令行打出来的结果里写明确认过", async () => {
  const h = await createSideHarness();
  const server = await bootSide(h);
  h.named.dialogFor = (cwd) => trustDialog({ directory: cwd });
  const { code, output } = await startSideByCli(h, server);
  expect(code, output).toBe(0);
  expect(output).toMatch(/trust|信任/iu);
  expect(launchedSide(h).params.cwd).toBe(SIDE_CWD);
});
