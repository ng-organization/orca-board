import { resolve } from "node:path";
import eslintReact from "@eslint-react/eslint-plugin";
import tseslint from "typescript-eslint";
import { beforeAll, expect, it } from "vitest";
import {
  REPO_ROOT,
  createRepoEslint,
  createSyntaxOnlyRepoEslint,
  lintMinimalTypedJsxSamples,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../testing/fixtures/eslint-runner.ts";

const syntaxEslint = createSyntaxOnlyRepoEslint();

beforeAll(async () => {
  await warmRepoEslint(syntaxEslint);
});

const JSX_BYPASS_SAMPLE = [
  'import type { LocalizedText } from "../../../packages/i18n/src/types.ts";',
  "export function BadView(props: { readonly raw: string; readonly ok: LocalizedText; readonly list: readonly string[] }): JSX.Element {",
  '  const tip = "Submit";',
  '  const searchHint = "Search...";',
  "  const joined = `${props.ok}!`;",
  "  return (",
  "    <div>",
  "      <button>{tip}</button>",
  "      <input placeholder={searchHint} title={props.raw} />",
  "      <span>{joined}</span>",
  "      <p>{props.list}</p>",
  "    </div>",
  "  );",
  "}",
  "",
].join("\n");

const JSX_FORGED_BRAND_SAMPLE = [
  "declare const ORCA_LOCALIZED_TEXT_BRAND: unique symbol;",
  'type FakeLocalized = string & { readonly [ORCA_LOCALIZED_TEXT_BRAND]: "LocalizedText" };',
  "export function ForgedView(props: { readonly fake: FakeLocalized }): JSX.Element {",
  "  return <button>{props.fake}</button>;",
  "}",
  "",
].join("\n");

const JSX_GOOD_LOCALIZED_SAMPLE = [
  'import type { LocalizedText } from "../../../packages/i18n/src/types.ts";',
  "interface Props {",
  "  readonly label: LocalizedText;",
  "  readonly hint: LocalizedText | undefined;",
  "  readonly items: readonly LocalizedText[];",
  "  readonly count: number;",
  "  readonly ready: boolean;",
  "}",
  "export function GoodView(props: Props): JSX.Element {",
  "  const child = <span />;",
  "  return (",
  '    <section className="panel">',
  "      <button title={props.label} aria-label={props.label}>{props.label}</button>",
  "      <input placeholder={props.hint} />",
  "      <img alt={props.label} />",
  "      <div>{props.items}</div>",
  "      <div>{props.count}</div>",
  "      <div>{props.ready ? child : null}</div>",
  "    </section>",
  "  );",
  "}",
  "",
].join("\n");

const JSX_SPREAD_BYPASS_SAMPLE = [
  'import type { LocalizedText } from "../../../packages/i18n/src/types.ts";',
  "export function SpreadBad(props: { readonly dyn: Record<string, string>; readonly ok: LocalizedText }): JSX.Element {",
  '  const attrs = { placeholder: "Hardcoded search", title: "Hardcoded title", children: "Submit" };',
  '  const safe = { className: "btn", placeholder: props.ok };',
  "  return (",
  "    <div>",
  "      <input {...attrs} />",
  "      <input {...props.dyn} />",
  "      <input {...safe} />",
  "    </div>",
  "  );",
  "}",
  "",
].join("\n");

it("源码中文检查范围：拦 apps/、packages/（含 packages/i18n/src 与 en）与 *.spec.*，只放行 packages/i18n/zh-CN/、*.test.* 与 tools/", async () => {
  const chineseCode = 'export const msg = "未连接";\n';

  for (const targetPath of [
    "apps/board/src/index.ts",
    "apps/server/src/index.ts",
    "apps/cli/src/index.ts",
    "packages/contract/src/index.ts",
    "packages/contract/src/leak.spec.ts",
    "packages/i18n/src/format.ts",
    "packages/i18n/en/common.ts",
  ]) {
    expect(
      await lintRepoSnippetSyntaxOnly(syntaxEslint, chineseCode, targetPath),
    ).toContain("orca/no-chinese-in-source");
  }

  for (const exemptPath of [
    "packages/i18n/zh-CN/common.ts",
    "packages/contract/src/api-definition/parse-json.test.ts",
    "apps/board/src/view.test.tsx",
    "tools/check-layout.ts",
  ]) {
    expect(
      await lintRepoSnippetSyntaxOnly(syntaxEslint, chineseCode, exemptPath),
    ).not.toContain("orca/no-chinese-in-source");
  }
});

it("JSX 文字与 LocalizedText 类型区分：拦写死文案、普通 string 变量绕过与伪造品牌，放行来自词典的 LocalizedText", async () => {
  const [bypassMsgs, forgedMsgs, goodMsgs] = await lintMinimalTypedJsxSamples([
    JSX_BYPASS_SAMPLE,
    JSX_FORGED_BRAND_SAMPLE,
    JSX_GOOD_LOCALIZED_SAMPLE,
  ]);
  const bypassJsxErrors = (bypassMsgs ?? []).filter(
    (m) => m.ruleId === "orca/no-hardcoded-jsx-text",
  );
  expect(bypassJsxErrors).toHaveLength(5);
  expect((forgedMsgs ?? []).map((m) => m.ruleId)).toContain("orca/no-hardcoded-jsx-text");
  expect((goodMsgs ?? []).filter((m) => m.ruleId === "orca/no-hardcoded-jsx-text")).toEqual(
    [],
  );
});

it("JSX 展开属性绕过、packages/i18n 内的 JSX 与缺失类型服务时均被拦下", async () => {
  const [spreadMsgs, i18nJsxMsgs] = await lintMinimalTypedJsxSamples([
    JSX_SPREAD_BYPASS_SAMPLE,
    {
      relativePath: "packages/i18n/src/BadView.tsx",
      code: "export function I18nView(): JSX.Element { return <button>Submit</button>; }\n",
    },
  ]);
  const spreadErrors = (spreadMsgs ?? []).filter(
    (m) => m.ruleId === "orca/no-hardcoded-jsx-text",
  );
  expect(spreadErrors).toHaveLength(4);
  expect((i18nJsxMsgs ?? []).map((m) => m.ruleId)).toContain("orca/no-hardcoded-jsx-text");

  const untyped = createRepoEslint({
    overrideConfig: [
      tseslint.configs.disableTypeChecked,
      {
        files: ["apps/board/**/*.{ts,tsx}"],
        ...eslintReact.configs["disable-type-checked"],
      },
    ],
  });
  await expect(
    untyped.lintText("export function V(): unknown { return <button>{x}</button>; }\n", {
      filePath: resolve(REPO_ROOT, "apps/board/src/V.tsx"),
    }),
  ).rejects.toThrow(/type information/iu);
});
