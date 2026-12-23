// 验收测试：旁活（POST /side/start）里带工作目录的 prototyper 也必须在最新主干上，其余旁活不拦。
// 黑盒：真后台 + 假 herdr-core，只经 HTTP；git 在临时仓库上真跑。仓库长什么样见 worktree-freshness-test-fixture.ts。
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { okJson } from "./work-groups-805-test-fixture.ts";
import { COULD_NOT_VERIFY, expectBehind, runSuggested, startedCwds, unverifiedProse } from "./worktree-freshness-expect-test-fixture.ts";
import {
  STALE_BRANCH, bootFreshness, cleanupFreshness, createFreshnessTemplate, disposeFreshnessTemplate, type FreshnessRig, type FreshnessTemplate,
} from "./worktree-freshness-test-fixture.ts";

let template: FreshnessTemplate;
beforeAll(() => { template = createFreshnessTemplate(); });
afterAll(() => { disposeFreshnessTemplate(template); });
afterEach(cleanupFreshness);

function side(rig: FreshnessRig, role: string, cwd?: string): Promise<ApiResult> {
  const body = { role, purpose: "Try a layout", prompt: "Explore it and write the conclusion file.", ...(cwd === undefined ? {} : { cwd }) };
  return api(rig.server, "POST", "/side/start", { token: rig.server.ownerToken, body });
}

it("成功标准1（旁活）：prototyper 带落后的 cwd（本地还没 fetch 过）被拒、目录原样；跑完命令、原样再起就能起", async () => {
  const rig = await bootFreshness(template, { fetched: false });
  const { world } = rig;
  const cwd = world.checkout("proto's dir", STALE_BRANCH, `origin/${STALE_BRANCH}`);
  const before = world.snapshot(cwd);
  const res = await side(rig, "prototyper", cwd);
  const { command } = expectBehind(rig, res, "prototyper with stale cwd", { dirs: [cwd] });
  expect(world.snapshot(cwd)).toBe(before);
  runSuggested(world, command);
  okJson(await side(rig, "prototyper", cwd), "prototyper after rebase");
  expect(startedCwds(rig)).toEqual([cwd]);
});

it("成功标准4（旁活）：prototyper 的 cwd 不是 git 仓库，查不到就不放行", async () => {
  const rig = await bootFreshness(template);
  const res = await side(rig, "prototyper", rig.world.landing);
  expect(unverifiedProse(rig, res, "prototyper outside a repository")).toMatch(COULD_NOT_VERIFY);
});

it("成功标准2（旁活）：prototyper 的 cwd 在最新主干上能起；不带 cwd 的用自己的隔离目录，也能起", async () => {
  const rig = await bootFreshness(template);
  const cwd = rig.world.checkout("proto", "feat/idle", "origin/main");
  okJson(await side(rig, "prototyper", cwd), "prototyper on latest main");
  rig.world.landing = rig.world.checkout("landing", STALE_BRANCH, `origin/${STALE_BRANCH}`);
  okJson(await side(rig, "prototyper"), "prototyper without cwd");
  expect(startedCwds(rig)).toHaveLength(2);
});

it("成功标准6（旁活）：只读的 researcher 带落后的 cwd 照样能起", async () => {
  const rig = await bootFreshness(template);
  const cwd = rig.world.checkout("research", STALE_BRANCH, `origin/${STALE_BRANCH}`);
  okJson(await side(rig, "researcher", cwd), "researcher in stale cwd");
  expect(startedCwds(rig)).toEqual([cwd]);
});
