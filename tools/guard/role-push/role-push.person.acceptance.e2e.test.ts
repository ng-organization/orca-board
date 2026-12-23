// 人在推（没有 ORCA_ROLE）：同样的写法结果照原来的，一点不变。每种的结果在夹具的 person 里，是改之前量好的。
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  COMMAND_FORMS,
  OWN,
  PERSON,
  SETTINGS_FORMS,
  createRolePushLab,
  openForm,
  refsWithoutShim,
  type PushEnv,
  type PushForm,
  type RolePushLab,
} from "./role-push-test-fixture.ts";

let lab: RolePushLab;

beforeAll(async () => {
  lab = await createRolePushLab();
});

afterAll(async () => {
  await lab.cleanup();
});

/** 推完远端是什么样，和按改之前量好的结果应该是什么样。 */
async function pushAndCompare(target: PushForm, who: PushEnv) {
  const withoutShim = await refsWithoutShim(lab, target);
  const box = await openForm(lab, target);
  const before = await box.remoteRefs();
  const res = await box.viaShim(target.args, who, target.place?.(box));
  return { actual: await box.remoteRefs(), expected: target.person === "pushed" ? withoutShim : before, stderr: res.stderr };
}

it.each([...COMMAND_FORMS, ...SETTINGS_FORMS])("人在推，结果照旧：$name", async (target) => {
  const { actual, expected, stderr } = await pushAndCompare(target, PERSON);
  expect(actual, stderr).toEqual(expected);
});

it.each([
  { name: "角色记号空着", who: { ORCA_ROLE: "" } },
  { name: "只有分支名、没有角色记号", who: { ORCA_ROLE_BRANCH: OWN } },
])("$name，也算人在推", async ({ who }) => {
  for (const target of COMMAND_FORMS.slice(0, 2)) {
    const { actual, expected, stderr } = await pushAndCompare(target, who);
    expect(actual, stderr).toEqual(expected);
  }
});
