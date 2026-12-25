import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RuleTester } from "@typescript-eslint/rule-tester";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";
import { noHardcodedJsxTextRule } from "./no-hardcoded-jsx-text.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const fixtureDir = mkdtempSync(join(tmpdir(), "orca-jsx-rule-tester-"));
const i18nTypesPath = join(fixtureDir, "packages/i18n/src/types.ts");
mkdirSync(dirname(i18nTypesPath), { recursive: true });
writeFileSync(
  i18nTypesPath,
  readFileSync(join(REPO_ROOT, "packages/i18n/src/types.ts"), "utf8"),
  "utf8",
);
writeFileSync(
  join(fixtureDir, "jsx-env.d.ts"),
  [
    "declare namespace JSX {",
    "  interface Element { readonly __el: true; }",
    "  interface IntrinsicElements { [tag: string]: Record<string, unknown>; }",
    "}",
    "",
  ].join("\n"),
  "utf8",
);
const tsconfigPath = join(fixtureDir, "tsconfig.json");
writeFileSync(
  tsconfigPath,
  JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      jsx: "preserve",
      lib: ["ES2022"],
      types: [],
    },
    include: ["jsx-env.d.ts", "packages/i18n/src/types.ts", "packages/i18n/zh-CN/*.ts", "packages/i18n/en/*.ts", "apps/board/src/*.tsx"],
  }),
  "utf8",
);

RuleTester.afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

const HEADER = 'import type { LocalizedText } from "../../../packages/i18n/src/types.ts";\n';
const FILE = join(fixtureDir, "apps/board/src/sample.tsx");

runOrcaRuleTest({
  ruleName: "no-hardcoded-jsx-text",
  rule: noHardcodedJsxTextRule,
  origin: "#47：建中英文两套词典时加的规则",
  ruleTesterConfig: {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["apps/board/src/*.tsx", "packages/i18n/zh-CN/*.ts", "packages/i18n/en/*.ts"],
          defaultProject: tsconfigPath,
        },
        tsconfigRootDir: fixtureDir,
      },
    },
  },
  taught: {
    hardcodedJsxText: [
      { inMessage: "packages/i18n/zh-CN/", inValid: "packages/i18n/zh-CN/" },
      { inMessage: "packages/i18n/en/", inValid: "packages/i18n/en/" },
      { inMessage: "LocalizedText 渲染", inValid: "<button>{p.s}</button>" },
    ],
    hardcodedJsxAttribute: [
      { inMessage: "packages/i18n/zh-CN/", inValid: "packages/i18n/zh-CN/" },
      { inMessage: "packages/i18n/en/", inValid: "packages/i18n/en/" },
      { inMessage: "传入 @orca-board/i18n 返回的 LocalizedText", inValid: "placeholder={p.s}" },
    ],
    unlocalizedJsxText: [
      { inMessage: "调用翻译函数", inValid: "<button>{t()}</button>" },
      { inMessage: "把参数类型改为 LocalizedText", inValid: "p: { readonly s: LocalizedText }) { return <button>{p.s}</button>" },
    ],
    unlocalizedJsxAttribute: [
      { inMessage: "调用翻译函数", inValid: "placeholder={t()}" },
      { inMessage: "把参数类型改为 LocalizedText", inValid: "placeholder={p.s}" },
    ],
    unlocalizedJsxSpread: [
      {
        inMessage: "显式传入具名属性，并将界面文字属性类型限定为 @orca-board/i18n 的 LocalizedText",
        inValid: "title={p.s} aria-label={p.s}",
      },
    ],
  },
  valid: [
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <div className="box" id="main" data-testid="panel">{/* comment */}</div>; }`,
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly s: LocalizedText }) { return <input type="text" name="q" placeholder={p.s} />; }`,
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly s: LocalizedText }) { return <button title={p.s} aria-label={p.s}><img src="/logo.svg" alt={p.s} /></button>; }`,
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly s: LocalizedText }) { const safe = { className: "btn", placeholder: p.s, title: p.s, "aria-label": p.s, alt: p.s }; return <input {...safe} />; }`,
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <div>\n  <span />\n</div>; }`,
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly s: LocalizedText }) { return <button>{p.s}</button>; }`,
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(t: () => LocalizedText) { return <div><button>{t()}</button><input placeholder={t()} /></div>; }`,
    },
    {
      filename: join(fixtureDir, "packages/i18n/zh-CN/common.ts"),
      code: 'export const common = { ok: "确定" };',
    },
    {
      filename: join(fixtureDir, "packages/i18n/en/common.ts"),
      code: 'export const common = { ok: "OK" };',
    },
  ],
  invalid: [
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <button>Submit</button>; }`,
      errors: [{ messageId: "hardcodedJsxText" }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <button>{"Submit"}</button>; }`,
      errors: [{ messageId: "hardcodedJsxText" }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly n: number }) { return <button>{\`Submit \${p.n}\`}</button>; }`,
      errors: [{ messageId: "hardcodedJsxText" }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly raw: string }) { return <button>{p.raw}</button>; }`,
      errors: [{ messageId: "unlocalizedJsxText" }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <input placeholder="Search..." />; }`,
      errors: [{ messageId: "hardcodedJsxAttribute", data: { attr: "placeholder" } }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <button aria-label="Dismiss" />; }`,
      errors: [{ messageId: "hardcodedJsxAttribute", data: { attr: "aria-label" } }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <button title="Close" aria-label={"Dismiss"} />; }`,
      errors: [
        { messageId: "hardcodedJsxAttribute", data: { attr: "title" } },
        { messageId: "hardcodedJsxAttribute", data: { attr: "aria-label" } },
      ],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <img alt="Logo" title={"Preview"} />; }`,
      errors: [
        { messageId: "hardcodedJsxAttribute", data: { attr: "alt" } },
        { messageId: "hardcodedJsxAttribute", data: { attr: "title" } },
      ],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <input placeholder={"Filter"} />; }`,
      errors: [{ messageId: "hardcodedJsxAttribute", data: { attr: "placeholder" } }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly n: number }) { return <input placeholder={\`Search \${p.n}\`} title={\`Tip \${p.n}\`} aria-label={\`Item \${p.n}\`} />; }`,
      errors: [
        { messageId: "hardcodedJsxAttribute", data: { attr: "placeholder" } },
        { messageId: "hardcodedJsxAttribute", data: { attr: "title" } },
        { messageId: "hardcodedJsxAttribute", data: { attr: "aria-label" } },
      ],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly n: number }) { return <img src="/a.png" alt={\`Avatar \${p.n}\`} />; }`,
      errors: [{ messageId: "hardcodedJsxAttribute", data: { attr: "alt" } }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly raw: string }) { return <input placeholder={p.raw} title={p.raw} aria-label={p.raw} />; }`,
      errors: [
        { messageId: "unlocalizedJsxAttribute", data: { attr: "placeholder" } },
        { messageId: "unlocalizedJsxAttribute", data: { attr: "title" } },
        { messageId: "unlocalizedJsxAttribute", data: { attr: "aria-label" } },
      ],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly raw: string }) { return <img src="/a.png" alt={p.raw} />; }`,
      errors: [{ messageId: "unlocalizedJsxAttribute", data: { attr: "alt" } }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { return <button children="Submit" />; }`,
      errors: [{ messageId: "hardcodedJsxAttribute", data: { attr: "children" } }],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { const attrs = { placeholder: "Search", title: "Tip" }; return <input {...attrs} />; }`,
      errors: [
        { messageId: "unlocalizedJsxAttribute", data: { attr: "placeholder" } },
        { messageId: "unlocalizedJsxAttribute", data: { attr: "title" } },
      ],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View() { const attrs = { "aria-label": "Dismiss", alt: "Logo" }; return <img {...attrs} />; }`,
      errors: [
        { messageId: "unlocalizedJsxAttribute", data: { attr: "aria-label" } },
        { messageId: "unlocalizedJsxAttribute", data: { attr: "alt" } },
      ],
    },
    {
      filename: FILE,
      code: `${HEADER}export function View(p: { readonly dyn: Record<string, string> }) { return <input {...p.dyn} />; }`,
      errors: [{ messageId: "unlocalizedJsxSpread" }],
    },
  ],
});
