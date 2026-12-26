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

// https://eslint.org/docs/latest/integrate/nodejs-api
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

// https://typescript-eslint.io/packages/parser/#disallowautomaticsingleruninference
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
