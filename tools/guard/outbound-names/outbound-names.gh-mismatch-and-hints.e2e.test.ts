// 标签名、文件名检查的补充测试：验收测试没碰到的几处——gh 实际发的不是我们读的那个文件、
// 提示里会不会带出参数值和路径。内容全是编的，不联网、不真发。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CLEAN_FILES,
  DIRTY,
  DIRTY_KINDS,
  createGhNamesFixture,
  dirtyNamed,
  dirtyNamedMissing,
  leakedKinds,
  type GhNamesFixture,
} from "./outbound-gh-names-test-fixture.ts";
import { requireDeniedReason } from "../outbound-github/outbound-gh-test-fixture.ts";

let fx: GhNamesFixture;

const DIRTY_BODY = `${DIRTY.私人词}\n`;

beforeAll(async () => {
  fx = await createGhNamesFixture();
  const files: Readonly<Record<string, string>> = {
    // gh 会把 [a]pp.txt 当通配符展开成 app.txt，--attach 会选 shot.png#x.png 而不是 shot.png。
    "[a]pp.txt": "干净\n",
    "shot.png#x.png": DIRTY_BODY,
    "#lead.txt": DIRTY_BODY,
    "dirty.md": DIRTY_BODY,
    [`${DIRTY.原话}-dirty.md`]: DIRTY_BODY,
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(fx.base.tempDir, name), text, "utf8");
});

afterAll(async () => {
  await fx.base.cleanup();
});

async function denyReason(args: readonly string[]): Promise<string> {
  return requireDeniedReason(await fx.check(args), "应拦下，实际放行");
}

it.each([
  { label: "release 附件带通配符", args: ["release", "upload", "v1.0.0", "[a]pp.txt"], hint: "通配符" },
  { label: "gist 文件带通配符", args: ["gist", "create", "[a]pp.txt"], hint: "通配符" },
  { label: "--attach 的 # 有两种拆法", args: ["issue", "comment", "1", "--attach", "shot.png#x.png"], hint: "拆法" },
])("$label，读得到同名文件也拦下，说明原因", async ({ args, hint }) => {
  expect(await denyReason(args)).toContain(hint);
});

it("以 # 开头的附件整段是文件名，内容照样查", async () => {
  expect(await denyReason(["release", "upload", "v1.0.0", "#lead.txt"])).toContain("fake-private-host");
});

it("gist edit 的第二个位置参数只发内容，文件名不查", async () => {
  const args = ["gist", "edit", "abc123", dirtyNamed("私人词"), "--filename", CLEAN_FILES.txt];
  expect(await fx.check(args)).toEqual({ action: "allow", stdinBytes: null });
});

const HIDDEN_VALUE_CASES = DIRTY_KINDS.flatMap((kind) => [
  { label: `不认识的参数用等号带${kind}`, args: ["release", "create", "v1.0.0", `--tagname=${DIRTY[kind]}`], shown: "--tagname" },
  { label: `前置参数用等号带${kind}`, args: [`--tagname=${DIRTY[kind]}`, "release", "create"], shown: "--tagname" },
  { label: `参数名本身是${kind}`, args: ["release", "create", "v1.0.0", `--${DIRTY[kind]}`], shown: "不显示" },
  { label: `漏写子命令，${kind}落在子命令的位置`, args: ["release", DIRTY[kind]], shown: "不显示" },
  { label: `--body-file 不存在、文件名带${kind}`, args: ["issue", "comment", "1", "--body-file", dirtyNamedMissing(kind)], shown: "ENOENT" },
]);

it.each(HIDDEN_VALUE_CASES)("$label，拦下且不打印内容", async ({ args, shown }) => {
  const reason = await denyReason(args);
  expect(leakedKinds(reason)).toEqual([]);
  expect(reason).toContain(shown);
});

it("文件内容命中时，路径干净就写出来，路径也命中就不写", async () => {
  const clean = await denyReason(["issue", "comment", "1", "--body-file", "dirty.md"]);
  expect(clean).toContain("dirty.md");
  const both = await denyReason(["issue", "comment", "1", "--body-file", `${DIRTY.原话}-dirty.md`]);
  expect(leakedKinds(both)).toEqual([]);
  expect(both).not.toContain("dirty.md");
});
