import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import eslintReact from "@eslint-react/eslint-plugin";
import { ESLint, type Linter } from "eslint";
import tseslint from "typescript-eslint";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const REPO_ESLINT_CONFIG_PATH = join(REPO_ROOT, "eslint.config.ts");
const repoRequire = createRequire(import.meta.url);

let cachedRepoBaseConfig: readonly Linter.Config[] | undefined;

function isFlatConfigObject(value: unknown): value is Linter.Config {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFlatConfigList(value: unknown): value is readonly Linter.Config[] {
  return Array.isArray(value) && value.every(isFlatConfigObject);
}

/**
 * 通过 Node 26 原生模块加载器（内置 TypeScript 类型擦除 + require(esm)）单次加载仓库 eslint.config.ts，
 * 并在同一进程内复用配置数组，避免 ESLint 默认走 jiti（moduleCache: false + $TMPDIR/jiti 冷缓存）
 * 把 eslint.config.ts 传递依赖的 120+ 个 .ts 文件经 Babel 从头转译落盘。
 */
function getRepoEslintBaseConfig(): readonly Linter.Config[] {
  if (cachedRepoBaseConfig !== undefined) {
    return cachedRepoBaseConfig;
  }
  const loaded: unknown = repoRequire(REPO_ESLINT_CONFIG_PATH);
  const candidate: unknown =
    typeof loaded === "object" && loaded !== null && "default" in loaded
      ? loaded.default
      : loaded;
  if (!isFlatConfigList(candidate) || candidate.length === 0) {
    throw new Error(`加载 ${REPO_ESLINT_CONFIG_PATH} 失败：默认导出不是非空 Flat Config 数组`);
  }
  cachedRepoBaseConfig = candidate;
  return candidate;
}

const SYNTAX_ONLY_DISABLE_HARDCODED_JSX_CONFIG: Linter.Config = {
  files: ["apps/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
  rules: {
    "orca/no-hardcoded-jsx-text": "off",
  },
};

const SYNTAX_ONLY_REACT_DISABLE_TYPE_CHECKED_CONFIG: Linter.Config = {
  files: ["apps/board/**/*.{ts,tsx}"],
  ...eslintReact.configs["disable-type-checked"],
};

const FORCE_DISABLE_TYPE_SERVICE_CONFIG: Linter.Config = {
  languageOptions: {
    parserOptions: {
      program: null,
      project: false,
      projectService: false,
    },
  },
};

/**
 * 模块私有底层构造器：基于进程内已加载的仓库真实 eslint.config.ts 构造受控 ESLint 实例
 * （`overrideConfigFile: true` + `baseConfig`，跳过 `findUp` 与 `jiti` 冷转译）。
 *
 * 注意 `basePath` 语义：ESLint 的 `ConfigLoader` 在 `overrideConfigFile: true`（不查找磁盘配置文件）时，
 * 会将 `FlatConfigArray` 的 `basePath` 直接绑定为传入的 `cwd`（而非 `dirname(configFilePath)`）。
 * 因此针对仓库路径做检查必须传 `REPO_ROOT`，针对隔离临时工作区做最小类型检查（`runMinimalTypedLint`）必须传该临时目录根路径，
 * 且调用方必须显式传入已关闭整仓 `projectService` 的 `overrideConfig`。本函数不对外导出，防止外部漏传类型服务关闭项而绕过
 * `orca/no-unbounded-test-compile` 守卫，或传入子目录 `cwd` 导致 `eslint.config.ts` 中相对仓库根的 `files` / `ignores` 失效。
 */
function createRepoEslint(options: {
  readonly cwd: string;
  readonly overrideConfig: Linter.Config[];
  readonly ruleFilter?: ESLint.Options["ruleFilter"];
}): ESLint {
  return new ESLint({
    cwd: options.cwd,
    overrideConfigFile: true,
    baseConfig: [...getRepoEslintBaseConfig()],
    overrideConfig: options.overrideConfig,
    ...(options.ruleFilter === undefined ? {} : { ruleFilter: options.ruleFilter }),
  });
}

/**
 * 加载仓库真实的 eslint.config.ts，锁定 `cwd: REPO_ROOT` 并强制关闭整仓 TypeScript 类型服务。
 * 默认同时关闭依赖类型信息的 `orca/no-hardcoded-jsx-text`，用于测纯 AST 规则、测试规则、体积/复杂度规则和 React hooks 规则，
 * 避免冷启动整仓 TypeScript Program；如需保留 `orca/no-hardcoded-jsx-text`（例如验证缺失类型服务时的拦截报错）或追加语法级覆盖配置，
 * 可传 `disableHardcodedJsxText: false` 或 `extraOverrideConfig`（末尾仍强制锁死 `projectService: false` 与 `project: false`）。
 * 只想跑其中几条规则时传 `onlyRuleIds`：配置照旧，其余规则不执行。
 */
export function createSyntaxOnlyRepoEslint(options?: {
  readonly disableHardcodedJsxText?: boolean;
  readonly extraOverrideConfig?: readonly Linter.Config[];
  readonly onlyRuleIds?: ReadonlySet<string>;
}): ESLint {
  const disableHardcodedJsxText = options?.disableHardcodedJsxText ?? true;
  const onlyRuleIds = options?.onlyRuleIds === undefined ? undefined : new Set(options.onlyRuleIds);
  return createRepoEslint({
    cwd: REPO_ROOT,
    ...(onlyRuleIds === undefined ? {} : { ruleFilter: ({ ruleId }) => onlyRuleIds.has(ruleId) }),
    overrideConfig: [
      tseslint.configs.disableTypeChecked,
      ...(disableHardcodedJsxText ? [SYNTAX_ONLY_DISABLE_HARDCODED_JSX_CONFIG] : []),
      SYNTAX_ONLY_REACT_DISABLE_TYPE_CHECKED_CONFIG,
      ...(options?.extraOverrideConfig ?? []),
      FORCE_DISABLE_TYPE_SERVICE_CONFIG,
    ],
  });
}

/**
 * 在 beforeAll 中预先完成 FlatConfigArray 归一化与解析器热身，
 * 避免首次配置归一化与解析器初始化耗时记入第一条测试用例的计时窗口。
 */
export async function warmRepoEslint(eslint: ESLint): Promise<void> {
  await lintRepoSnippetSyntaxOnly(
    eslint,
    "export const warmed = 1;\n",
    "tools/sample.test.ts",
  );
}

export async function lintRepoSnippetSyntaxOnly(
  eslint: ESLint,
  code: string,
  relativePath: string,
): Promise<readonly string[]> {
  const results = await eslint.lintText(code, {
    filePath: resolve(REPO_ROOT, relativePath),
  });
  return results.flatMap((res) =>
    res.messages.map((msg) => msg.ruleId ?? "fatal"),
  );
}

export interface TypedJsxLintMessage {
  readonly ruleId: string;
  readonly message: string;
}

export interface TypedJsxSampleInput {
  readonly code: string;
  readonly relativePath?: string;
}

const MINIMAL_JSX_DECLARATIONS = [
  "declare namespace JSX {",
  "  interface Element { readonly __jsxElement: true; }",
  "  interface IntrinsicElements {",
  "    [elemName: string]: {",
  "      readonly children?: unknown;",
  "      readonly className?: string;",
  "      readonly placeholder?: string | undefined;",
  "      readonly title?: string | undefined;",
  '      readonly "aria-label"?: string | undefined;',
  "      readonly alt?: string | undefined;",
  "      readonly type?: string | undefined;",
  "    };",
  "  }",
  "}",
  "",
].join("\n");

async function runMinimalTypedLint(params: {
  readonly dir: string;
  readonly entries: readonly { readonly relativePath: string; readonly code: string }[];
  readonly compilerOptions: Readonly<Record<string, unknown>>;
  readonly include: readonly string[];
}): Promise<readonly (readonly TypedJsxLintMessage[])[]> {
  const filePaths: string[] = [];
  for (const entry of params.entries) {
    const samplePath = join(params.dir, entry.relativePath);
    await mkdir(dirname(samplePath), { recursive: true });
    await writeFile(samplePath, entry.code, "utf8");
    filePaths.push(samplePath);
  }

  const tsconfigPath = join(params.dir, "tsconfig.json");
  await writeFile(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: [],
        ...params.compilerOptions,
      },
      include: params.include,
    }),
    "utf8",
  );

  const eslint = createRepoEslint({
    cwd: params.dir,
    overrideConfig: [
      {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
          parserOptions: {
            projectService: false,
            project: [tsconfigPath],
            tsconfigRootDir: params.dir,
          },
        },
      },
    ],
  });

  const results = await eslint.lintFiles(filePaths);
  const byPath = new Map<string, readonly TypedJsxLintMessage[]>(
    results.map((res) => [
      res.filePath,
      res.messages.map((msg) => ({ ruleId: msg.ruleId ?? "fatal", message: msg.message })),
    ]),
  );
  return filePaths.map((p) => byPath.get(p) ?? []);
}

/**
 * 加载仓库真实的 eslint.config.ts，但只对临时目录里的最小 tsconfig 启用类型检查
 * （types: [] + lib: ["ES5"]），避免加载整仓 100+ 文件与全部 @types。
 *
 * 每个样例写入独立真实文件并用 lintFiles 检查：CI=true 下 @typescript-eslint/typescript-estree
 * 会自动切到 single-run 模式（读磁盘文件而非 lintText 内存文本），写实文件可保证本地与 CI 行为完全一致。
 */
export async function lintMinimalTypedSamples(
  samples: readonly string[],
): Promise<readonly (readonly string[])[]> {
  const dir = await mkdtemp(join(tmpdir(), "orca-eslint-typed-"));
  try {
    const results = await runMinimalTypedLint({
      dir,
      entries: samples.map((code, idx) => ({
        relativePath: `sample-${String(idx)}.ts`,
        code,
      })),
      compilerOptions: { lib: ["ES5"] },
      include: ["sample-*.ts"],
    });
    return results.map((msgs) => msgs.map((m) => m.ruleId));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * 加载仓库真实的 eslint.config.ts，在最小隔离目录中对指定 `.tsx` 文件
 * 启用完整类型检查（带仓库真实的 `packages/i18n/src/types.ts`），用于验证
 * `orca/no-hardcoded-jsx-text` 的 `LocalizedText` 类型区分、展开属性与防伪造检查。
 */
export async function lintMinimalTypedJsxSamples(
  samples: readonly (string | TypedJsxSampleInput)[],
): Promise<readonly (readonly TypedJsxLintMessage[])[]> {
  const dir = await mkdtemp(join(tmpdir(), "orca-eslint-jsx-"));
  try {
    const i18nTypesTarget = join(dir, "packages", "i18n", "src", "types.ts");
    await mkdir(dirname(i18nTypesTarget), { recursive: true });
    const i18nTypesSource = await readFile(
      join(REPO_ROOT, "packages", "i18n", "src", "types.ts"),
      "utf8",
    );
    await writeFile(i18nTypesTarget, i18nTypesSource, "utf8");
    await writeFile(join(dir, "jsx-env.d.ts"), MINIMAL_JSX_DECLARATIONS, "utf8");

    const entries = samples.map((item, idx) =>
      typeof item === "string"
        ? { relativePath: `apps/board/src/sample-${String(idx)}.tsx`, code: item }
        : {
            relativePath:
              item.relativePath ?? `apps/board/src/sample-${String(idx)}.tsx`,
            code: item.code,
          },
    );
    return await runMinimalTypedLint({
      dir,
      entries,
      compilerOptions: { jsx: "preserve", lib: ["ES2022"] },
      include: [
        "jsx-env.d.ts",
        "packages/i18n/src/types.ts",
        ...entries.map((entry) => entry.relativePath),
      ],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
