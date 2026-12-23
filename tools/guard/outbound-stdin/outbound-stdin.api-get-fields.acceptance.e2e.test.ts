// 验收测试：gh api 写明只读方法时，字段内容要查过才发，干净的查询原样放行（标准 1、2、6、7）。
// 一律起真的入口进程；真 gh 是只记参数的假脚本，密钥、私人词、原话全是编的，不联网、不真发。
// 各种参数写法的细查在 packages/outbound-args/src/gh/command/api.get-fields.acceptance.test.ts。
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import { leakedKinds } from "../outbound-names/outbound-gh-names-test-fixture.ts";
import {
  DIRTY_INPUT,
  callsAsText,
  createGhStdinFixture,
  titled,
  type GhStdinFixture,
  type SecretKind,
} from "./outbound-gh-stdin-test-fixture.ts";

let fx: GhStdinFixture;

beforeAll(async () => {
  fx = await createGhStdinFixture();
});

afterAll(async () => {
  await fx.cleanup();
});

/** 拦下时说的是哪一类，免得因为别的缘故被拦也算过。 */
const BLAMES: Readonly<Record<SecretKind, string>> = {
  密钥: "默认密钥规则",
  私人词: "本机私人词规则",
  原话: "原话",
};

interface DirtyCase {
  readonly kind: SecretKind;
  /** 字段的值接在最后一个参数后面。 */
  readonly args: readonly string[];
}

it.each(titled<DirtyCase>([
  { kind: "密钥", args: ["api", "-X", "GET", "search/issues", "-f", "q="] },
  { kind: "私人词", args: ["api", "--method=get", "search/issues", "-F", "q="] },
  { kind: "原话", args: ["api", "-XHEAD", "search/issues", "--raw-field", "q="] },
  { kind: "密钥", args: ["api", "search/issues", "--method", "GET", "--field", "q="] },
  { kind: "私人词", args: ["api", "-iX=GET", "search/issues", "-F", "q="] },
]))("标准 1、6、7：$title 字段里带$kind ，拦下，提示里不露内容", async ({ kind, args }) => {
  const dirtyArgs = [...args.slice(0, -1), `${args.at(-1) ?? ""}${DIRTY_INPUT[kind]}`];
  const res = await fx.run(dirtyArgs, "", "管道");
  expect({ code: res.code, calls: callsAsText(res), leaked: leakedKinds(res.output) }).toEqual({
    code: 1,
    calls: [],
    leaked: [],
  });
  expect(res.output).toContain("已拦下");
  expect(res.output).toContain(BLAMES[kind]);
});

it("标准 6、7：方法连写又带 = 、不带字段，网址路径里带密钥，照旧拦下，提示里不露内容", async () => {
  const res = await fx.run(["api", "-iX=GET", `repos/o/r/contents/${buildFakeGitHubToken()}`], "", "管道");
  expect({ code: res.code, calls: callsAsText(res), leaked: leakedKinds(res.output) }).toEqual({
    code: 1,
    calls: [],
    leaked: [],
  });
  expect(res.output).toContain(BLAMES.密钥);
});

it.each(titled([
  { args: ["api", "-X", "GET", "repos/o/r/issues", "-f", "per_page=10", "-f", "state=open"] },
  { args: ["api", "--method", "GET", "repos/o/r/issues", "-F", "per_page=10", "--paginate", "--jq", ".[] | .number"] },
  { args: ["api", "search/issues", "--raw-field", "q=repo:o/r is:open 干净的 查询", "--field=per_page=10", "-XGET"] },
  { args: ["api", "-X", "HEAD", "repos/o/r/issues", "-f", "state=open"] },
]))("标准 2：$title 是干净的查询，放行，真 gh 收到的参数一个不变", async ({ args }) => {
  const res = await fx.run(args, "", "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: "" }] });
});
