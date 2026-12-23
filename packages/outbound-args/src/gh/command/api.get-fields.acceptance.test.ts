// 验收测试：gh api 写明只读方法时，字段的内容也要提取出来查（标准 1、3、4、5、6）。
// 只看解析结果，不起进程；真入口拦不拦、放不放，在 tools/guard/outbound-stdin/outbound-stdin.api-get-fields.acceptance.e2e.test.ts。
// 干净的查询也算「往外发」，只是查完放行，所以这里不断言它是 passthrough。
import { expect, it } from "vitest";
import { analyzeGhCommand } from "../../index.ts";

type Args = readonly string[];

const PATH = "search/issues";
const FIELD = "q=夹带的内容";
const BOUND_REPO = "fake-owner/fake-repo";

/** 会拿去查的文字；判成「没往外发」或直接拒绝时是空的。 */
function checkedTexts(args: Args): readonly string[] {
  const decision = analyzeGhCommand(args);
  return decision.kind === "outbound" ? decision.inlineTexts.map((item) => item.text) : [];
}

/** 用例直接写成一条命令，用例名里看得全；参数里都没有空格。 */
function argsOf(command: string): Args {
  return command.split(" ");
}

// ---------- 标准 1：四种字段参数、各种方法写法，每种至少出现一次 ----------

it.each([
  `api -X GET ${PATH} -f ${FIELD}`,
  `api ${PATH} -f ${FIELD} -X GET`,
  `api -XGET ${PATH} --raw-field ${FIELD}`,
  `api -X=GET ${PATH} --raw-field=${FIELD}`,
  `api --method GET ${PATH} -F ${FIELD}`,
  `api ${PATH} -F${FIELD} --method=GET`,
  `api --method=get ${PATH} --field ${FIELD}`,
  `api ${PATH} --field=${FIELD} -X get`,
  `api -iXGET ${PATH} -if ${FIELD}`,
  `api -X HEAD ${PATH} -f ${FIELD}`,
  `api ${PATH} -iF ${FIELD} -XHEAD`,
  `api --method=head ${PATH} --raw-field ${FIELD}`,
  `api ${PATH} --field ${FIELD} --method HEAD`,
  `api -X OPTIONS ${PATH} -f ${FIELD}`,
])("标准 1：gh %s ，字段内容要拿去查", (command) => {
  expect(checkedTexts(argsOf(command))).toContain(FIELD);
});

it("标准 1：写了好几个字段，每一个都要拿去查", () => {
  const fields = ["a=第一个", "b=第二个", "c=第三个", "d=第四个"] as const;
  const args = ["api", "-X", "GET", PATH, "-f", fields[0], "-F", fields[1], "--raw-field", fields[2], "--field", fields[3]];
  expect(checkedTexts(args)).toEqual(expect.arrayContaining([...fields]));
});

// ---------- 标准 3：什么都没带的只读查询，不走内容检查 ----------

it.each([
  `api ${PATH}`,
  `api -X GET ${PATH}`,
  `api ${PATH} --method=get`,
  `api -XHEAD ${PATH}`,
  `api -X GET ${PATH} --paginate --jq .items[].number`,
])("标准 3：gh %s 没带字段，照旧不走内容检查", (command) => {
  expect(analyzeGhCommand(argsOf(command))).toMatchObject({ kind: "passthrough" });
});

// ---------- 标准 4：写明写入方法的照旧查（其余写法现有测试已经盖住） ----------

it.each([
  `api -X POST ${PATH} -f ${FIELD}`,
  `api ${PATH} --field ${FIELD} --method=PATCH`,
])("标准 4：gh %s 是写入，字段内容照旧拿去查", (command) => {
  expect(checkedTexts(argsOf(command))).toContain(FIELD);
});

// ---------- 标准 5：绑定仓库的核对不因为带了字段而变 ----------

const READ_WITH_FIELD: readonly Args[] = [
  ["-X", "GET", "-f", FIELD],
  ["--method", "HEAD", "-F", FIELD],
];

it.each([
  { target: "别的仓库", path: ["repos/other-owner/other-repo/issues"] },
  { target: "不带仓库的地址", path: [PATH] },
  { target: "graphql", path: ["graphql"] },
  { target: "用 ../ 绕到别的仓库", path: [`repos/${BOUND_REPO}/../../other-owner/other-repo/issues`] },
  { target: "别的主机上的同名仓库", path: ["--hostname", "ghe.example.com", `repos/${BOUND_REPO}/issues`] },
  { target: "没写地址", path: [] },
])("标准 5：只读方法带字段，目标是$target ，照旧拒绝", ({ path }) => {
  for (const flags of READ_WITH_FIELD) {
    expect(analyzeGhCommand(["api", ...path, ...flags], { boundRepo: BOUND_REPO })).toMatchObject({
      kind: "deny",
      code: "repo_mismatch",
    });
  }
});

it.each([
  { target: "绑定仓库", path: `repos/${BOUND_REPO}/issues` },
  { target: "绑定仓库的完整网址", path: `https://api.github.com/repos/${BOUND_REPO}/issues` },
])("标准 5：只读方法带字段，目标是$target ，照旧不拒绝", ({ path }) => {
  for (const flags of READ_WITH_FIELD) {
    const decision = analyzeGhCommand(["api", path, ...flags], { boundRepo: BOUND_REPO });
    expect(decision.kind).not.toBe("deny");
    expect(decision).not.toHaveProperty("usesCwdRepo");
  }
});

it.each(["repos/{owner}/{repo}/issues", "repos/:owner/:repo/issues"])(
  "标准 5：只读方法带字段，目标是占位符 %s ，照旧不拒绝、照旧核对当前目录是哪个仓库",
  (path) => {
    for (const flags of READ_WITH_FIELD) {
      const decision = analyzeGhCommand(["api", path, ...flags], { boundRepo: BOUND_REPO });
      expect(decision.kind).not.toBe("deny");
      expect(decision).toHaveProperty("usesCwdRepo", true);
    }
  },
);

// ---------- 标准 6：方法连写又带 = 的，原来就查，要一直查 ----------

it.each([
  `api -iX=GET ${PATH} -f ${FIELD}`,
  `api ${PATH} -F ${FIELD} -iX=GET`,
  `api -iX=get ${PATH} --raw-field ${FIELD}`,
  `api -iX=HEAD ${PATH} --field ${FIELD}`,
])("标准 1、6：gh %s 方法连写又带 = ，字段内容照旧拿去查", (command) => {
  expect(checkedTexts(argsOf(command))).toContain(FIELD);
});
