import type { IForbiddenRuleType } from "dependency-cruiser";
import { OPENED_LAYOUT_BLOCKS } from "./opened-blocks.ts";

/**
 * 整个仓库通用的测试专用目录正则（testing/）：
 * 无论所属块是否打开，正式代码一律禁止引用这些目录下的任何文件。
 */
export const TEST_DIR_PATH_PATTERN = "(?:^|/)testing/";

const TEST_FILE_EXEMPT_PATTERN =
  "(?:(?:\\.test|\\.(?:integration|e2e)-helper|-test-fixture)\\.tsx?$|(?:^|/)testing/)";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * 照决定第 70 条（docs/adr/0029-claude-statusline-session-quota.md）：
 * packages/host-runtime 仅允许以下两个状态栏桥接文件使用 node:child_process。
 */
export const HOST_RUNTIME_SUBPROCESS_ALLOWLIST = [
  "packages/host-runtime/src/claude-statusline/bridge.ts",
  "packages/host-runtime/src/claude-statusline/bridge-quota-dump.ts",
] as const;

/**
 * ADR 0012「程序内部」：packages/host-runtime 不准连数据库和联网。
 */
export const HOST_RUNTIME_CAPABILITY_RULE: IForbiddenRuleType = {
  name: "host-runtime-no-subprocess-network-db",
  severity: "error",
  comment:
    "packages/host-runtime 不准有起进程、连数据库和联网的能力（node:child_process、node:sqlite、node:http / https / http2 / net / tls / dns / dgram、undici、web-push）。这类能力请留在具体应用包（如 apps/server 或 apps/cli）（见 docs/adr/0012-code-standards-layout-docs.md）。",
  from: {
    path: "^packages/host-runtime/",
  },
  to: {
    path: [
      "^(?:node:)?sqlite$",
      "^(?:node:)?(?:http|https|http2|net|tls|dns|dgram)$",
      "^(?:undici|web-push)(?:/|$)",
      "^node_modules/(?:undici|web-push)(?:/|$)",
      "^(?:apps|packages)/[^/]+/node_modules/(?:undici|web-push)(?:/|$)",
    ],
  },
};

export const HOST_RUNTIME_SUBPROCESS_RULE: IForbiddenRuleType = {
  name: "host-runtime-no-subprocess-except-statusline-bridge",
  severity: "error",
  comment:
    "packages/host-runtime 除 claude-statusline/bridge.ts 与 claude-statusline/bridge-quota-dump.ts 外，禁止使用 node:child_process（照决定第 70 条，见 docs/adr/0029-claude-statusline-session-quota.md）。",
  from: {
    path: "^packages/host-runtime/",
    pathNot: `^(?:${HOST_RUNTIME_SUBPROCESS_ALLOWLIST.map(escapeRegExp).join("|")})$`,
  },
  to: {
    path: ["^(?:node:)?child_process$"],
  },
};

export const HOST_RUNTIME_CAPABILITY_RULES: readonly IForbiddenRuleType[] = [
  HOST_RUNTIME_CAPABILITY_RULE,
  HOST_RUNTIME_SUBPROCESS_RULE,
];

/** 流水账只记已经发生的事；要判断现状得读现有的文档。 */
export const WORK_JOURNAL_RULE: IForbiddenRuleType = {
  name: "work-journal-is-history-only",
  severity: "error",
  comment:
    "流水账只是历史，不许拿它决定下一步：起角色、放行、合并、收尾的代码不准直接引用 work-journal-read.ts 和 sqlite-work-journal.ts。要判断现状，请读花名册、收件箱、合并任务这些现有的文档；只记一笔的，引用 work-journal-write.ts。",
  from: {
    path: "^apps/server/src/service/work-group-(?:spawn[^/]*|lead-launch|supervisor-relaunch|queue|merge[^/]*|disband-cleanup|cleanup[^/]*|orphan-cleanup|reap)\\.ts$",
    pathNot: "\\.test\\.ts$",
  },
  to: {
    path: "^apps/server/src/(?:service/work-journal-read|adapters/sqlite/sqlite-work-journal)\\.ts$",
  },
};

function buildServerSharedRules(slug: string): readonly IForbiddenRuleType[] {
  return [
    {
      name: `layout-shared-no-feature-import-${slug}`,
      severity: "error",
      comment:
        "布局违规（ADR 0012）：apps/server/src/shared/ 是跨功能共用底层，禁止反向引用同程序的功能文件夹或三层业务代码；请移到被引用功能文件夹，或把双方共用的纯底层抽到 shared/。",
      from: { path: "^apps/server/src/shared/", pathNot: TEST_FILE_EXEMPT_PATTERN },
      to: { path: "^apps/server/src/(?!shared/|testing/)" },
    },
    {
      name: `layout-shared-no-feature-import-${slug}-layers`,
      severity: "error",
      comment:
        "布局违规（ADR 0012）：apps/server 分层下的 shared/ 禁止反向引用同层的其他功能文件夹；请移到被引用功能文件夹，或把纯底层抽到 shared/。",
      from: {
        path: "^apps/server/src/(api|service|adapters)/shared/",
        pathNot: TEST_FILE_EXEMPT_PATTERN,
      },
      to: { path: "^apps/server/src/$1/(?!shared/|testing/)" },
    },
  ];
}

function buildBlockSharedRules(block: string): readonly IForbiddenRuleType[] {
  const slug = block.replaceAll("/", "-");
  if (block === "apps/server") return buildServerSharedRules(slug);
  if (block === "tools") {
    return [
      {
        name: `layout-shared-no-feature-import-${slug}`,
        severity: "error",
        comment:
          "布局违规（ADR 0012）：tools/shared/ 是检查工具共用底层，禁止反向引用具体检查主题文件夹；请移到被引用主题文件夹，或把纯底层抽到 tools/shared/。",
        from: { path: "^tools/shared/", pathNot: TEST_FILE_EXEMPT_PATTERN },
        to: { path: "^tools/(?!shared/|testing/)" },
      },
    ];
  }
  const escaped = escapeRegExp(block);
  return [
    {
      name: `layout-shared-no-feature-import-${slug}`,
      severity: "error",
      comment: `布局违规（ADR 0012）：${block}/src/shared/ 是跨功能共用底层，禁止反向引用同包或同程序里的任何功能文件夹或根入口；请移到被引用功能文件夹，或把纯底层抽到 ${block}/src/shared/。`,
      from: { path: `^${escaped}/src/shared/`, pathNot: TEST_FILE_EXEMPT_PATTERN },
      to: { path: `^${escaped}/src/(?!shared/|testing/)` },
    },
  ];
}

export function buildSharedBoundaryRules(
  openedBlocks: readonly string[] = OPENED_LAYOUT_BLOCKS,
): readonly IForbiddenRuleType[] {
  return openedBlocks.flatMap((block) => buildBlockSharedRules(block));
}

export const LAYOUT_DEPCRUISE_RULES: readonly IForbiddenRuleType[] =
  buildSharedBoundaryRules(OPENED_LAYOUT_BLOCKS);
