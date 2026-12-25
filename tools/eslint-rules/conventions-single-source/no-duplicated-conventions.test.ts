import { noDuplicatedConventionsRule } from "./no-duplicated-conventions.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-duplicated-conventions",
  rule: noDuplicatedConventionsRule,
  origin: "#194：约定散落多处导致后台与命令工具路径分歧",
  taught: {
    duplicatedEnvVar: [
      { inMessage: "@orca-board/host-runtime", inValid: 'from "@orca-board/host-runtime"' },
      { inMessage: "resolveRuntimePaths", inValid: "resolveRuntimePaths(" },
      { inMessage: "resolveAccountConfigDir", inValid: "resolveAccountConfigDir(" },
      { inMessage: "resolveXdgConfigHome", inValid: "resolveXdgConfigHome(" },
      { inMessage: "resolveXdgDataHome", inValid: "resolveXdgDataHome(" },
      { inMessage: "resolveXdgStateHome", inValid: "resolveXdgStateHome(" },
    ],
    duplicatedFileName: [
      { inMessage: "从 @orca-board/host-runtime 导入", inValid: 'from "@orca-board/host-runtime"' },
      { inMessage: "resolveRuntimePaths", inValid: "resolveRuntimePaths(" },
      { inMessage: "resolvePrivateGitleaksConfigFile", inValid: "resolvePrivateGitleaksConfigFile(" },
    ],
    duplicatedDefaultPort: [
      { inMessage: "DEFAULT_SERVER_PORT", inValid: "DEFAULT_SERVER_PORT" },
      { inMessage: "双语词典示例地址请改用占位符", inValid: "{port}" },
    ],
    duplicatedAppDir: [
      { inMessage: "resolveRuntimePaths", inValid: "resolveRuntimePaths(" },
      { inMessage: "resolveAccountConfigDir", inValid: "resolveAccountConfigDir(" },
      { inMessage: "getDefaultAppDirSegments", inValid: "getDefaultAppDirSegments(" },
      { inMessage: "formatRemoteDefaultPath", inValid: "formatRemoteDefaultPath(" },
    ],
    duplicatedApiPrefix: [
      { inMessage: "从 @orca-board/contract 导入 API_PREFIX", inValid: 'import { API_PREFIX } from "@orca-board/contract"' },
    ],
    duplicatedCheckAdjustmentLabel: [
      {
        inMessage: "从 @orca-board/leak-scan 导入 CHECK_ADJUSTMENT_LABEL",
        inValid: 'import { CHECK_ADJUSTMENT_LABEL } from "@orca-board/leak-scan"',
      },
    ],
  },
  valid: [
    {
      filename: "packages/host-runtime/src/paths/data-locations.ts",
      code: 'export const P = 47821; export const E = process.env.ORCA_HOME; export const F = "config.toml";',
    },
    {
      filename: "packages/contract/src/shared/identifiers.ts",
      code: 'export const API_PREFIX = "/api";',
    },
    {
      filename: "packages/leak-scan/src/leak-guard/protected-paths.ts",
      code: 'export const CHECK_ADJUSTMENT_LABEL = "check-adjustment";',
    },
    {
      filename: "apps/cli/src/sample.ts",
      code: 'export const x = process.env.ORCA_OTHER; export const y = join(home, ".config", "other-app");',
    },
    {
      filename: "packages/i18n/en/cli.ts",
      code: 'export const msg = "Listen port (default: {port}, env: ORCA_PORT)";',
    },
    {
      filename: "tools/layout/vocabulary.ts",
      code: 'export const p = "apps/server/src/api/http-app.ts"; export const u = "https://api.github.com/repos/a/b";',
    },
    {
      filename: "apps/cli/src/sample.ts",
      code: [
        'import { CONFIG_FILE_NAME, DEFAULT_SERVER_PORT, ORCA_HOME_ENV, formatRemoteDefaultPath, getDefaultAppDirSegments, resolveAccountConfigDir, resolvePrivateGitleaksConfigFile, resolveRuntimePaths, resolveXdgConfigHome, resolveXdgDataHome, resolveXdgStateHome } from "@orca-board/host-runtime";',
        'import { API_PREFIX } from "@orca-board/contract";',
        'import { CHECK_ADJUSTMENT_LABEL } from "@orca-board/leak-scan";',
        "export const envVal = process.env[ORCA_HOME_ENV];",
        "export const port = DEFAULT_SERVER_PORT;",
        "export const cfg = CONFIG_FILE_NAME;",
        "export const paths = [resolveRuntimePaths(), resolveAccountConfigDir(), resolveXdgConfigHome(), resolveXdgDataHome(), resolveXdgStateHome(), resolvePrivateGitleaksConfigFile(), getDefaultAppDirSegments('config'), formatRemoteDefaultPath('config')];",
        "export const api = `${API_PREFIX}/events`;",
        "export const label = CHECK_ADJUSTMENT_LABEL;",
      ].join("\n"),
    },
  ],
  invalid: [
    {
      filename: "apps/cli/src/sample.ts",
      code: "export const a = process.env.ORCA_HOME;",
      errors: [{ messageId: "duplicatedEnvVar" }],
    },
    {
      filename: "apps/cli/src/sample.ts",
      code: 'export const a = process.env["ORCA_PORT"];',
      errors: [{ messageId: "duplicatedEnvVar" }],
    },
    {
      filename: "apps/cli/src/sample.ts",
      code: 'export const a = readNonEmptyEnv(env, "XDG_DATA_HOME");',
      errors: [{ messageId: "duplicatedEnvVar" }],
    },
    {
      filename: "apps/cli/src/sample.ts",
      code: "export const a = { ORCA_HOME: '/tmp/x' };",
      errors: [{ messageId: "duplicatedEnvVar" }],
    },
    {
      filename: "packages/leak-scan/src/sample.ts",
      code: 'export const a = process.env["XDG_STATE_HOME"];',
      errors: [{ messageId: "duplicatedEnvVar" }],
    },
    {
      filename: "packages/host-runtime/src/sample.ts",
      code: 'export const a = "/api";',
      errors: [{ messageId: "duplicatedApiPrefix" }],
    },
    {
      filename: "packages/contract/src/sample.ts",
      code: 'export const a = "check-adjustment";',
      errors: [{ messageId: "duplicatedCheckAdjustmentLabel" }],
    },
    {
      filename: "apps/server/src/sample.ts",
      code: 'export const a = "config.toml"; export const b = "owner-credential.json"; export const c = "gitleaks-private.toml";',
      errors: [
        { messageId: "duplicatedFileName" },
        { messageId: "duplicatedFileName" },
        { messageId: "duplicatedFileName" },
      ],
    },
    {
      filename: "tools/sample.ts",
      code: 'export const a = 47821; export const b = "http://127.0.0.1:47821";',
      errors: [
        { messageId: "duplicatedDefaultPort" },
        { messageId: "duplicatedDefaultPort" },
      ],
    },
    {
      filename: "apps/cli/src/sample.ts",
      code: 'export const a = "$HOME/.config/orca-board"; export const b = `${home}/.local/share/orca-board`; export const c = join(home, ".local", "state", "orca-board");',
      errors: [
        { messageId: "duplicatedAppDir" },
        { messageId: "duplicatedAppDir" },
        { messageId: "duplicatedAppDir" },
      ],
    },
    {
      filename: "apps/server/src/sample.ts",
      code: 'export const a = "/api/events"; export const b = `${base}/api/agents`;',
      errors: [
        { messageId: "duplicatedApiPrefix" },
        { messageId: "duplicatedApiPrefix" },
      ],
    },
    {
      filename: "tools/ci-guards/sample.ts",
      code: 'type M = "normal" | "check-adjustment"; export const x: M = "check-adjustment";',
      errors: [
        { messageId: "duplicatedCheckAdjustmentLabel" },
        { messageId: "duplicatedCheckAdjustmentLabel" },
      ],
    },
    {
      filename: "apps/cli/src/packages/host-runtime/sample.ts",
      code: 'export const a = process.env["ORCA_HOME"];',
      errors: [{ messageId: "duplicatedEnvVar" }],
    },
    {
      filename: "tools/packages/contract/sample.ts",
      code: 'export const a = "/api";',
      errors: [{ messageId: "duplicatedApiPrefix" }],
    },
    {
      filename: "apps/server/src/packages/leak-scan/sample.ts",
      code: 'export const a = "check-adjustment";',
      errors: [{ messageId: "duplicatedCheckAdjustmentLabel" }],
    },
  ],
});
