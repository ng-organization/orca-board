// #1461 验收测试（标准 1、4）：推送通知发出去之前，项目名里的密钥前后紧挨符号也要换成中性称呼。
// 走真的 gitleaks、不注入假扫描器；私人词配置是临时目录里造的。
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPushPrivacyFilter, type PushPrivacyFilter } from "../adapters/push-privacy-filter.ts";

const KEY = ["rk", "_live_", "Mock7Key42QwErTyUiOp19"].join("");
const AI_NAME = "reviewer-two";
const LEAKING_NAMES: readonly { readonly shape: string; readonly projectName: string }[] = [
  { shape: "后面紧挨 @", projectName: `${KEY}@demo` },
  { shape: "后面紧挨 _", projectName: `${KEY}_demo` },
  { shape: "前面紧挨 _", projectName: `demo_${KEY}` },
];

let homeDir = "";
let filter: PushPrivacyFilter;

beforeAll(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "orca-push-key-symbols-"));
  const privateConfigPath = join(homeDir, "private.toml");
  await writeFile(privateConfigPath, `[[rules]]\nid = "made-up-word"\nregex = '''zz-made-up-word-zz'''\n`, { mode: 0o600 });
  filter = createPushPrivacyFilter({ env: { PATH: process.env["PATH"], HOME: homeDir }, homeDir, privateConfigPath });
});

afterAll(async () => {
  if (homeDir.length > 0) await rm(homeDir, { recursive: true, force: true });
});

it.each(LEAKING_NAMES)("项目名里的密钥$shape，换成中性称呼，AI 名不动", async ({ projectName }) => {
  const result = await filter.filter({ projectName, aiName: AI_NAME });
  expect(JSON.stringify(result).includes(KEY), "发出去的内容里带了密钥").toBe(false);
  expect(result).toMatchObject({ projectReplaced: true, aiName: AI_NAME, aiReplaced: false });
});

it("平常的项目名原样发出", async () => {
  const projectName = "desk_live_dashboardrefresh@next";
  expect(await filter.filter({ projectName, aiName: AI_NAME })).toMatchObject({ projectName, projectReplaced: false });
});
