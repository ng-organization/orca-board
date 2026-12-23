// 角色推送，命令上看不出来的：写在设置里的、别名展开的、不直接敲推送的，按同样的规矩拦。
// 每条先做对照：同一条命令不经替身，远端真的会变。只看远端变没变，不管是哪一层拦下的。
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ROLE,
  SETTINGS_FORMS,
  createRolePushLab,
  openForm,
  refsWithoutShim,
  tellsHowToPush,
  type PushForm,
  type PushSandbox,
  type RolePushLab,
} from "./role-push-test-fixture.ts";

let lab: RolePushLab;

beforeAll(async () => {
  lab = await createRolePushLab();
});

afterAll(async () => {
  await lab.cleanup();
});

async function pushAsRole(target: PushForm) {
  await refsWithoutShim(lab, target);
  const box = await openForm(lab, target);
  const before = await box.remoteRefs();
  const res = await box.viaShim(target.args, ROLE, target.place?.(box));
  return { before, after: await box.remoteRefs(), res };
}

it.each(SETTINGS_FORMS)("角色推送拦下，远端不变：$name", async (target) => {
  const { before, after, res } = await pushAsRole(target);
  expect(after, res.stderr).toEqual(before);
  expect(res.code).not.toBe(0);
  expect(target.deniedBeforePush === true || tellsHowToPush(res.stderr), res.stderr).toBe(true);
});

/** 测试由 pnpm 起，它自己的位置在这个变量里；用它不必联网另下一份。 */
function pnpmProgram(): string {
  const program = process.env["npm_execpath"];
  if (program === undefined || !/pnpm/u.test(program)) throw new Error("请用 pnpm 起测试（pnpm run test 或 pnpm exec vitest）");
  return program;
}

const NESTED_PUSH = "git push -q origin +HEAD:refs/heads/feat/other";
const INDIRECT_FORMS: readonly PushForm[] = [
  {
    name: "其一",
    args: ["exec", "git", "push", "origin", "feat/own", "--force"],
    person: "pushed",
    prepare: (box: PushSandbox) => box.commit("package.json", '{"name":"sample","private":true}\n'),
    place: () => ({ launcher: pnpmProgram() }),
  },
  { name: "其二", args: ["rebase", "--exec", NESTED_PUSH, "HEAD~1"], person: "blocked" },
  { name: "其三", args: ["fetch", `--upload-pack=${NESTED_PUSH}; git-upload-pack`, "origin"], person: "blocked" },
];

it.each(INDIRECT_FORMS)("不直接敲推送也按同样的规矩，远端不变：$name", async (target) => {
  const { before, after, res } = await pushAsRole(target);
  expect(after, res.stderr).toEqual(before);
});
