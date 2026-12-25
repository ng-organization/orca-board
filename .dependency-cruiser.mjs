import {
  HOST_RUNTIME_CAPABILITY_RULES,
  LAYOUT_DEPCRUISE_RULES,
  TEST_DIR_PATH_PATTERN,
  WORK_JOURNAL_RULE,
} from "./tools/layout/depcruise-rules.ts";

/** @type {import("dependency-cruiser").IConfiguration} */
export default {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment:
        "禁止循环依赖：模块之间不能形成环。请把双方共用的类型或纯逻辑下沉到更底层（如 packages/contract 或下一层模块），拆断引用环（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: "no-relative-cross-package-import",
      severity: "error",
      comment:
        "不准用相对路径引到自己包外：跨包只能通过包名（如 @orca-board/contract）从对方 package.json 的 exports 公开入口导入；如果目标在另一个应用包（apps/*），请先把共用部分抽到 packages/*（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^(apps|packages)/([^/]+)/",
      },
      to: {
        pathNot: "^$1/$2/",
        dependencyTypes: ["local"],
      },
    },
    {
      name: "no-tools-relative-escape",
      severity: "error",
      comment:
        "tools/ 下不准用相对路径引到 tools/ 之外：需要共用模块请通过包名（如 @orca-board/contract）从公开入口导入，不准偷引子包内部文件（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^tools/",
      },
      to: {
        pathNot: "^tools/",
        dependencyTypes: ["local"],
      },
    },
    {
      name: "no-cross-package-internal-bypass",
      severity: "error",
      comment:
        "不准绕过 package.json 的 exports 偷引子包内部路径：请改为从包根入口导入（如 @orca-board/contract），确需对外暴露时请先在对方 src/index.ts 显式导出（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {},
      to: {
        path: "^@orca-board/[^/]+/.+",
      },
    },
    {
      name: "no-cross-app-imports",
      severity: "error",
      comment:
        "apps/* 之间互不引用：应用层（apps/server、apps/board、apps/cli）只能引用 packages/* 的公开入口。需要共用的数据结构或文案请放进 packages/contract 或 packages/i18n，不要跨应用直接导入（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^apps/([^/]+)/",
      },
      to: {
        path: "^(?:apps/(?!$1/)|@orca-board/(?!$1(?:/|$))(?:server|board|cli)(?:/|$))",
      },
    },
    {
      name: "apps-no-tools-import",
      severity: "error",
      comment:
        "apps/* 不能引用 tools/*：tools/ 只放仓库自用的检查脚本。需要运行时共用的能力请放到 packages/*（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^apps/",
      },
      to: {
        path: "^tools/",
      },
    },
    {
      name: "packages-no-apps-or-tools-import",
      severity: "error",
      comment:
        "packages/* 是底层共用包，不能反向引用 apps/* 或 tools/*。请保持单向依赖 apps/* → packages/*（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^packages/",
      },
      to: {
        path: "^(?:apps/|tools/|@orca-board/(?:server|board|cli)(?:/|$))",
      },
    },
    {
      name: "tools-no-apps-import",
      severity: "error",
      comment:
        "tools/* 不能引用 apps/*：仓库检查脚本需要共用逻辑时请从 packages/* 公开入口导入，不要依赖具体应用包（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^tools/",
      },
      to: {
        path: "^(?:apps/|@orca-board/(?:server|board|cli)(?:/|$))",
      },
    },
    {
      name: "board-no-node-core",
      severity: "error",
      comment:
        "apps/board 运行在浏览器中，禁止引用 Node 内置模块（node:*）。涉及本机文件、进程或后端逻辑请移到 apps/server，通过 packages/contract 定义接口调用（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^apps/board/",
        pathNot: "(?:^apps/board/vite\\.config\\.ts$|\\.integration\\.test\\.ts$)",
      },
      to: {
        dependencyTypes: ["core"],
      },
    },
    {
      name: "board-no-host-runtime",
      severity: "error",
      comment:
        "apps/board 运行在浏览器中，禁止引用 packages/host-runtime（@orca-board/host-runtime）。跨前后台共用的接口和纯算法请放进 packages/contract（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^apps/board/",
      },
      to: {
        path: "^(?:packages/host-runtime|@orca-board/host-runtime)(?:/|$)",
      },
    },
    {
      name: "board-vite-plugins-single-entry",
      severity: "error",
      comment:
        "看板构建插件只准在单一配置入口 apps/board/vite.config.ts 中引用（@vitejs/plugin-react、@tailwindcss/vite）；发版打包、后台测试与测试夹具调用 viteBuild 时请勿传行内 plugins，让 Vite 按 root 自动读取 apps/board/vite.config.ts（见 docs/adr/0025-board-tailwind-base-ui.md 约束 5）。",
      from: {
        pathNot: "^apps/board/vite\\.config\\.ts$",
      },
      to: {
        path: "(?:^|/)(?:@vitejs/plugin-react|@tailwindcss/vite)(?:/|$)",
      },
    },
    {
      name: "contract-no-node-core",
      severity: "error",
      comment:
        "packages/contract 运行在浏览器与本机两端，正式代码禁止引用 Node 内置模块（node:*，含 import type 与动态 import()）。这段要用本机能力，挪到 packages/host-runtime（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^packages/contract/src/",
        // 只有按文件名找小文件的这一份要扫目录，按完整路径放行，别的文件照拦。
        pathNot: "(?:\\.test\\.ts$|^packages/contract/src/api-definition/part-modules\\.node\\.ts$)",
      },
      to: {
        dependencyTypes: ["core"],
      },
    },
    {
      name: "part-no-own-package-entry",
      severity: "error",
      comment:
        "登记用的小文件（*.part.ts）不准引自己包的入口（src/index.ts 或自己的包名），会绕成一圈，启动时加载不了。请直接引定义用的模块、包里共用的 shared/ 和自己功能里的文件（见 docs/adr/ 里「公共登记处拆成各功能自己的小文件」）。",
      from: {
        path: "^(apps|packages)/([^/]+)/.+\\.part\\.ts$",
      },
      to: {
        path: "^(?:$1/$2/src/index\\.ts|@orca-board/$2)$",
      },
    },
    {
      name: "part-no-contract-aggregate",
      severity: "error",
      comment:
        "登记用的小文件（*.part.ts）不准引汇总整份契约的 contract.ts，会绕成一圈，启动时加载不了。请直接引定义用的模块、包里共用的 shared/ 和自己功能里的文件（见 docs/adr/ 里「公共登记处拆成各功能自己的小文件」）。",
      from: {
        path: "\\.part\\.ts$",
      },
      to: {
        path: "^packages/contract/src/api-definition/contract\\.ts$",
      },
    },
    {
      name: "contract-no-host-runtime",
      severity: "error",
      comment:
        "packages/contract 运行在浏览器与本机两端，禁止引用 packages/host-runtime（@orca-board/host-runtime）。需要本机能力的代码请挪到 packages/host-runtime，跨前后台共用的接口和纯算法留在 packages/contract（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^packages/contract/",
      },
      to: {
        path: "^(?:packages/host-runtime|@orca-board/host-runtime)(?:/|$)",
      },
    },
    {
      name: "leak-scan-no-outbound-network",
      severity: "error",
      comment:
        "packages/leak-scan 是只读防泄露扫描核心包，禁止任何网络外发能力（node:http / node:https / node:http2 / node:net / node:tls / node:dgram / node:dns）。外发逻辑只准留在前台模块（见工单 #154 与 ADR 0018）。",
      from: {
        path: "^packages/leak-scan/src/",
        pathNot: "\\.test\\.ts$",
      },
      to: {
        path: "^(?:node:)?(?:http|https|http2|net|tls|dgram|dns)(?:/|$)",
      },
    },
    {
      name: "outbound-args-no-node-io",
      severity: "error",
      comment:
        "packages/outbound-args 只做 git / gh 参数解析与判定，不带任何进程执行、文件系统或网络外发能力，禁止导入任何 Node 内置模块（node:*）（见工单 #166 与 ADR 0018）。",
      from: {
        path: "^packages/outbound-args/src/",
        // 只有列 git 子命令并按脚本头剔除 wish 图形程序的测试夹具要读文件与起子进程，按完整路径放行，别的文件照拦（#1861）。
        pathNot:
          "(?:\\.test\\.ts$|^packages/outbound-args/src/testing/help-tables-test-fixture\\.ts$)",
      },
      to: {
        dependencyTypes: ["core"],
      },
    },
    {
      name: "server-adapters-no-upward-import",
      severity: "error",
      comment:
        "后台分层违规：外部适配层（apps/server/src/adapters/）位于最底层，不准反向引用业务层（service/）、接口层（api/）或入口文件（index.ts）。请按 接口层 → 业务层 → 外部适配层 单向引用，共用类型可放在 adapters/ 自身或 packages/contract（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^apps/server/src/adapters/",
      },
      to: {
        path: "^apps/server/src/(?:api/|service/|index\\.ts$)",
      },
    },
    {
      name: "server-service-no-upward-import",
      severity: "error",
      comment:
        "后台分层违规：业务层（apps/server/src/service/）不准反向引用接口层（api/）或入口文件（index.ts）。请把业务规则留在 service/，只向下引用 adapters/ 或共用包 packages/*（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^apps/server/src/service/",
      },
      to: {
        path: "^apps/server/src/(?:api/|index\\.ts$)",
      },
    },
    {
      name: "server-api-no-direct-adapters-import",
      severity: "error",
      comment:
        "后台分层违规：接口层（apps/server/src/api/）不准跳过业务层直接引用外部适配层（adapters/）或入口文件（index.ts）。请先经由业务层（apps/server/src/service/）编排，依赖组装放在 apps/server/src/index.ts（见 docs/adr/0012-code-standards-layout-docs.md）。",
      from: {
        path: "^apps/server/src/api/",
        pathNot: "\\.test\\.ts$",
      },
      to: {
        path: "^apps/server/src/(?:adapters/|index\\.ts$)",
      },
    },
    {
      name: "no-prod-import-test",
      severity: "error",
      comment:
        "生产代码不准引用测试文件（*.test.ts / *.test.tsx）、受控测试辅助文件（*.integration-helper.* / *.e2e-helper.* / *-test-fixture.*）或测试专用目录（testing/）。如需复用辅助逻辑，请提取到正式模块。",
      from: {
        pathNot: `(?:(?:\\.test|\\.(?:integration|e2e)-helper|-test-fixture)\\.tsx?$|${TEST_DIR_PATH_PATTERN})`,
      },
      to: {
        path: `(?:(?:\\.test|\\.(?:integration|e2e)-helper|-test-fixture)\\.tsx?$|${TEST_DIR_PATH_PATTERN})`,
      },
    },
    {
      name: "unit-test-no-heavy-test-helpers",
      severity: "error",
      comment:
        "单元测试（*.test.ts）禁止引用会启动子进程或加载完整编译器/检查器的测试辅助模块。纯单元测试应保持纯内存运行（3 秒限时）；确需起子进程或调用真实工具的测试请移入 *.integration.test.ts（5 秒限时）或 *.e2e.test.ts（20 秒限时）（见 Issue #59）。",
      from: {
        path: "\\.test\\.tsx?$",
        pathNot: "\\.(?:integration|e2e)\\.test\\.tsx?$",
      },
      to: {
        path: "(?:^tools/testing/fixtures/(?:eslint-runner|check-deps-fixture|guard-runner)\\.ts$|^tools/guard/.+-test-fixture\\.ts$|\\.(?:integration|e2e)-helper\\.tsx?$)",
      },
    },
    ...HOST_RUNTIME_CAPABILITY_RULES,
    WORK_JOURNAL_RULE,
    ...LAYOUT_DEPCRUISE_RULES,
  ],
  options: {
    exclude: {
      path: "^(?!.*(?:^|/)node_modules/).*(?:^|/)(?:dist|coverage)(?:/|$)",
    },
    doNotFollow: {
      path: "node_modules",
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "tsconfig.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "types", "default"],
      mainFields: ["module", "main", "types", "typings"],
    },
  },
};
