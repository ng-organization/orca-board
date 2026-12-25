import { noUnboundedTestCompileRule } from "./no-unbounded-test-compile.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-unbounded-test-compile",
  rule: noUnboundedTestCompileRule,
  origin: "PR #50、#53 -> #59：测试冷启动整仓 ESLint 类型服务或全仓 ts.createProgram 导致超时",
  taught: {
    noUnboundedEslint: [
      { inMessage: "tools/testing/fixtures/eslint-runner.ts", inValid: "tools/testing/fixtures/eslint-runner.ts" },
      { inMessage: "createSyntaxOnlyRepoEslint()", inValid: "createSyntaxOnlyRepoEslint()" },
      { inMessage: "lintMinimalTypedSamples()", inValid: "lintMinimalTypedSamples(" },
      { inMessage: "overrideConfigFile: true", inValid: "overrideConfigFile: true" },
    ],
    noFullProjectCreateProgram: [
      { inMessage: "只传入最小虚拟样例文件路径数组", inValid: "ts.createProgram([badFile, goodFile]" },
      {
        inMessage: "ts.getPreEmitDiagnostics(program, sourceFile)",
        inValid: "ts.getPreEmitDiagnostics(program, sourceFile)",
      },
    ],
  },
  valid: [
    'const plain = new ESLint({ overrideConfigFile: true, overrideConfig: [{ rules: { "no-empty": "error" } }] });',
    "const syntax = new ESLint({ cwd: REPO_ROOT, overrideConfig: [tseslint.configs.disableTypeChecked] });",
    'const reactSyntax = new ESLint({ cwd: REPO_ROOT, overrideConfig: [eslintReact.configs["disable-type-checked"]] });',
    'const minimalTyped = new ESLint({ cwd: dir, overrideConfigFile: cfg, overrideConfig: [{ languageOptions: { parserOptions: { projectService: false, project: [tsconfigPath] } } }] });',
    'import { createSyntaxOnlyRepoEslint, lintMinimalTypedSamples } from "./tools/testing/fixtures/eslint-runner.ts"; const eslint = createSyntaxOnlyRepoEslint(); await lintMinimalTypedSamples(["export const x = 1;"]);',
    "const program = ts.createProgram(probePaths, parsed.options, host);",
    "const program = ts.createProgram([badFile, goodFile], parsed.options, host); const diagnostics = ts.getPreEmitDiagnostics(program, sourceFile);",
  ],
  invalid: [
    {
      code: "const eslint = new ESLint();",
      errors: [{ messageId: "noUnboundedEslint" }],
    },
    {
      code: "const eslint = new ESLint({ cwd: REPO_ROOT });",
      errors: [{ messageId: "noUnboundedEslint" }],
    },
    {
      code: 'const eslint = new ESLint({ cwd: REPO_ROOT, overrideConfig: [{ rules: { eqeqeq: "error" } }] });',
      errors: [{ messageId: "noUnboundedEslint" }],
    },
    {
      code: "const eslint = new eslintPkg.ESLint({ cwd: REPO_ROOT });",
      errors: [{ messageId: "noUnboundedEslint" }],
    },
    {
      code: "const program = ts.createProgram(parsed.fileNames, parsed.options, host);",
      errors: [{ messageId: "noFullProjectCreateProgram" }],
    },
    {
      code: "const program = ts.createProgram([...parsed.fileNames, probePath], parsed.options, host);",
      errors: [{ messageId: "noFullProjectCreateProgram" }],
    },
    {
      code: "const program = createProgram(parsed.fileNames.concat(probePath), parsed.options);",
      errors: [{ messageId: "noFullProjectCreateProgram" }],
    },
  ],
});
