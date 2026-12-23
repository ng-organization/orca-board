// 角色推送，该放的推得上去：推完远端只有该动的那条变了，别的一个字没变；内容检查照旧一道不少。
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import { QUOTE, plantOwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import {
  FRESH,
  OTHER,
  OWN,
  ROLE,
  createRolePushLab,
  type PushEnv,
  type PushSandbox,
  type RolePushLab,
  type RunPlace,
} from "./role-push-test-fixture.ts";

let lab: RolePushLab;

beforeAll(async () => {
  lab = await createRolePushLab();
});

afterAll(async () => {
  await lab.cleanup();
});

interface AllowedPush {
  readonly name: string;
  readonly args: readonly string[] | ((box: PushSandbox) => Promise<readonly string[]>);
  /** 推完应该变的那条远端分支。 */
  readonly target: string;
  readonly who?: PushEnv;
  readonly prepare?: (box: PushSandbox) => Promise<unknown>;
  readonly place?: (box: PushSandbox) => RunPlace;
}

const LEASE_OWN = ["push", "--force-with-lease", "origin", OWN] as const;

const ALLOWED: readonly AllowedPush[] = [
  { name: "带保护改写自己的分支，光写选项", args: LEASE_OWN, target: OWN },
  { name: "带保护改写自己的分支，写明分支", args: ["push", `--force-with-lease=${OWN}`, "origin", OWN], target: OWN },
  {
    name: "带保护改写自己的分支，写明分支和提交",
    args: async (box) => {
      const expected = await box.git("rev-parse", `refs/remotes/origin/${OWN}`);
      return ["push", `--force-with-lease=${OWN}:${expected}`, "origin", OWN];
    },
    target: OWN,
  },
  {
    name: "带保护改写自己的分支，仓库由全局选项指过去",
    args: ["-C", "local", ...LEASE_OWN],
    target: OWN,
    place: (box) => ({ cwd: box.dir }),
  },
  {
    name: "自己的分支是从主干开出来的，上游还写着主干，带保护照样只动自己的",
    args: LEASE_OWN,
    target: OWN,
    prepare: (box) => box.git("branch", "-q", "--set-upstream-to=origin/main"),
  },
  { name: "普通推自己的分支", args: ["push", "origin", OWN], target: OWN, prepare: (box) => box.moveAhead(OWN) },
  { name: "普通推自己的分支，没写去向", args: ["push"], target: OWN, prepare: (box) => box.moveAhead(OWN) },
  {
    name: "没写去向，设置里写的就是自己的分支、不强推",
    args: ["push"],
    target: OWN,
    prepare: async (box) => {
      await box.moveAhead(OWN);
      await box.git("config", "remote.origin.push", `refs/heads/${OWN}:refs/heads/${OWN}`);
    },
  },
  {
    name: "第一次推新分支",
    args: ["push", "-u", "origin", FRESH],
    target: FRESH,
    who: { ORCA_ROLE: "worker", ORCA_ROLE_BRANCH: FRESH },
  },
  { name: "普通推别的分支", args: ["push", "origin", OTHER], target: OTHER, prepare: (box) => box.moveAhead(OTHER) },
  {
    name: "不知道自己是哪条分支，普通推送照旧",
    args: ["push", "origin", OWN],
    target: OWN,
    who: { ORCA_ROLE: "worker" },
    prepare: (box) => box.moveAhead(OWN),
  },
];

it.each(ALLOWED)("角色推得上去，别的分支不变：$name", async ({ args, target, who, prepare, place }) => {
  const box = await lab.open();
  await prepare?.(box);
  const before = await box.remoteRefs();
  const res = await box.viaShim(typeof args === "function" ? await args(box) : args, who ?? ROLE, place?.(box));
  expect(res.code, res.stderr).toBe(0);
  const pushed = await box.git("rev-parse", `refs/heads/${target}`);
  expect(before[`refs/heads/${target}`]).not.toBe(pushed);
  expect(await box.remoteRefs()).toEqual({ ...before, [`refs/heads/${target}`]: pushed });
});

it.each([
  { name: "密钥", content: () => `token=${buildFakeGitHubToken()}\n`, reason: "github-pat" },
  { name: "私人词", content: () => "主机 fake-host-alpha-88\n", reason: "fake-private-host" },
  { name: "原话", content: () => `- ${QUOTE.fileLine}。\n`, reason: "原话" },
])("角色带保护推自己的分支，内容里有$name，照样拦下", async ({ content, reason }) => {
  const box = await lab.open();
  const { env } = plantOwnerQuoteHome({ tempDir: box.dir, homeDir: box.homeDir });
  await box.commit("notes.md", content());
  const before = await box.remoteRefs();
  const res = await box.viaShim(LEASE_OWN, ROLE, { env });
  expect(await box.remoteRefs(), res.stderr).toEqual(before);
  expect(res.code).not.toBe(0);
  expect(res.stderr, "要是因为内容拦下的").toContain(reason);
});

it.each(["--help", "-h"])("角色看推送的帮助，跟不经替身一样：%s", async (flag) => {
  const box = await lab.open();
  const direct = await box.viaRealGit(["push", flag]);
  const res = await box.viaShim(["push", flag], ROLE);
  expect(res.stderr).not.toContain("已拦下");
  expect({ code: res.code, stdout: res.stdout }).toEqual({ code: direct.code, stdout: direct.stdout });
});
