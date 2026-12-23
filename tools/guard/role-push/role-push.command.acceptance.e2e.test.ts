// 角色推送，直接写在命令上的写法：远端一个字不许变，报错写清楚该怎么推。
// 每条先做对照：同一条命令不经替身，远端真的会变。
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  COMMAND_FORMS,
  OWN,
  ROLE,
  createRolePushLab,
  openForm,
  refsWithoutShim,
  tellsHowToPush,
  type RolePushLab,
} from "./role-push-test-fixture.ts";

let lab: RolePushLab;

beforeAll(async () => {
  lab = await createRolePushLab();
});

afterAll(async () => {
  await lab.cleanup();
});

it.each(COMMAND_FORMS)("角色推送拦下，远端不变：$name", async (target) => {
  await refsWithoutShim(lab, target);
  const box = await openForm(lab, target);
  const before = await box.remoteRefs();
  const res = await box.viaShim(target.args, ROLE, target.place?.(box));
  expect(await box.remoteRefs(), res.stderr).toEqual(before);
  expect(res.code).not.toBe(0);
  expect(tellsHowToPush(res.stderr), res.stderr).toBe(true);
});

it.each([
  { name: "没给", ownBranch: undefined },
  { name: "空着", ownBranch: "" },
])("不知道自己是哪条分支（$name）：带保护也拦，不拿签出的分支顶", async ({ ownBranch }) => {
  const box = await lab.open();
  const before = await box.remoteRefs();
  expect(await box.git("branch", "--show-current")).toBe(OWN);
  const res = await box.viaShim(["push", "--force-with-lease", "origin", OWN], {
    ORCA_ROLE: "worker",
    ORCA_ROLE_BRANCH: ownBranch,
  });
  expect(await box.remoteRefs(), res.stderr).toEqual(before);
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("git push origin");
});

it.each([
  { name: "写在命令上", args: (url: string) => ["push", "--force", url, OWN] },
  { name: "写在远端设置里", args: () => ["push", "--force", "origin", OWN] },
])("拦下时的报错不带出网址里的用户名和密码：$name", async ({ args }) => {
  const box = await lab.open();
  const [user, password] = ["made-up-user", "made-up-password"];
  const url = `http://${user}:${password}@127.0.0.1:9/sample.git`;
  await box.git("remote", "set-url", "origin", url);
  const res = await box.viaShim(args(url), ROLE);
  expect(res.code).not.toBe(0);
  expect(tellsHowToPush(res.stderr), res.stderr).toBe(true);
  expect(`${res.stdout}${res.stderr}`).not.toContain(user);
  expect(`${res.stdout}${res.stderr}`).not.toContain(password);
});
