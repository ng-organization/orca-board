import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { afterEach, expect, it, vi } from "vitest";
import { expandCollapsedProjects } from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { NAME_A } from "./project-from-labels-test-fixture.ts";
import { readSidebarHeaders, withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeFolder, makeRepo, readAgents } from "./project-other-group-test-fixture.ts";
import {
  createLaunchHarness, directOk, runLaunchCleanups, startDirect, type LaunchHarness,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";

// 验收第 10 条（`orca` 起的那一半）：真后台、真起组接口、真看板页面，只有 herdr-core 是假的。
// 只看接口不够：接口里负责人已经归在项目 A，页面左栏却可能按上级终端把它挂到「其他」里。
// 仓库 alpha-repo 里开着一个 AI，所以看板认得这个项目；`orca` 自己起的底座终端和负责人都在仓库外。

const OTHER = "其他";
const LEAD_NAME = "lead-orca";

afterEach(runLaunchCleanups);

/** 起真后台；`tailscale` 换成只会失败的假命令，不碰这台机器上真的那个。 */
async function bootWithBoard(h: LaunchHarness, boardDistDir: string): Promise<RunningServer> {
  const home = makeFolder(join(h.root, "home"));
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  const tailscale = join(h.root, "fake-tailscale");
  writeFileSync(tailscale, `#!/bin/sh\n: > "$0.called"\nexit 1\n`);
  chmodSync(tailscale, 0o755);
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "orchestration.toml"), '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]\n');
  return startServer({
    boardDistDir,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale }, homeDir: home },
    herdrClient: h.launch.client, herdrDispatch: h.launch.dispatch,
  });
}

it("验收 10 `orca` 起组：负责人和底座都在仓库外 → 看板左栏里负责人在项目 alpha-repo 下面，不在「其他」", async () => {
  await withBoardTools(async ({ distDir, openBoard }) => {
    const h = await createLaunchHarness();
    const repo = makeRepo(join(h.root, "repos", NAME_A), `https://example.com/example-org/${NAME_A}.git`);
    await h.core.addTerminal("m1:t1", { "orca.provider": "claude_code", "orca.name": "alpha-lead" }, repo);
    const server = await bootWithBoard(h, distDir);
    try {
      const groupWith = async (terminalId: string) => (await readAgents(server)).groups.find((group) => group.members.includes(terminalId));
      await vi.waitFor(async () => { expect((await groupWith("m1:t1"))?.name).toBe(NAME_A); }, { timeout: 5_000, interval: 50 });
      const projectId = (await groupWith("m1:t1"))?.id;

      const page = await openBoard(server, "zh-CN");
      const started = directOk(
        await startDirect(server, { projectId, name: LEAD_NAME, cwd: makeFolder(join(h.root, "loose", "lead")) }), "workGroups.start",
      );
      const lead = started.workGroup.leadTerminalId;
      expect((await groupWith(lead))?.name, "接口里负责人的项目").toBe(NAME_A);
      expect((await groupWith(started.baseTerminalId))?.kind, "底座在仓库外").toBe("other");
      expect(existsSync(join(h.root, "fake-tailscale.called")), "后台用的是假 tailscale").toBe(true);

      await expandCollapsedProjects(page);
      await page.getByText("alpha-lead", { exact: true }).filter({ visible: true }).first().click();
      const sidebar = page.locator("aside.board-sidebar");
      await sidebar.waitFor({ state: "visible", timeout: 5_000 });
      await vi.waitFor(async () => {
        await expandCollapsedProjects(sidebar);
        const read = await readSidebarHeaders(page, [OTHER, NAME_A]);
        expect(read.placement[lead], `左栏里负责人所在的项目头：${JSON.stringify(read)}`).toBe(NAME_A);
      }, { timeout: 5_000, interval: 100 });
    } finally {
      await server.stop();
    }
  });
});
