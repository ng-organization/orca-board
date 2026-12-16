import { expect, it } from "vitest";
import {
  RELEASE_THIRD_PARTY_NOTICES_FILENAME,
  THIRD_PARTY_NOTICES_REPO_PATH,
  checkBoardSourceHeaders,
  checkBundledBoardPackages,
  extractBundledPackageNameFromModuleId,
} from "./third-party-notices.ts";

it("extracts unscoped and scoped npm packages across pnpm and flat node_modules paths", () => {
  expect(THIRD_PARTY_NOTICES_REPO_PATH).toBe("docs/reference/third-party-notices.md");
  expect(RELEASE_THIRD_PARTY_NOTICES_FILENAME).toBe("THIRD_PARTY_NOTICES.md");

  expect(
    extractBundledPackageNameFromModuleId(
      "/repo/node_modules/.pnpm/react-dom@19.3.1_react@19.3.1/node_modules/react-dom/client.js?v=123",
    ),
  ).toBe("react-dom");
  expect(
    extractBundledPackageNameFromModuleId(
      "/repo/node_modules/.pnpm/@orpc+client@1.16.4/node_modules/@orpc/client/dist/index.mjs#chunk",
    ),
  ).toBe("@orpc/client");
  expect(
    extractBundledPackageNameFromModuleId(
      "C:\\repo\\node_modules\\@tanstack\\react-query\\build\\modern\\index.js",
    ),
  ).toBe("@tanstack/react-query");
  expect(
    extractBundledPackageNameFromModuleId("node_modules/uqr/dist/index.mjs"),
  ).toBe("uqr");
});

it("ignores virtual modules, local source files, dot-directories, and @orca-board workspace packages", () => {
  expect(
    extractBundledPackageNameFromModuleId("\0vite/modulepreload-polyfill.js"),
  ).toBeNull();
  expect(
    extractBundledPackageNameFromModuleId(
      "\0/repo/node_modules/extend/index.js?commonjs-es-import",
    ),
  ).toBeNull();
  expect(
    extractBundledPackageNameFromModuleId("/repo/apps/board/src/BoardApp.tsx"),
  ).toBeNull();
  expect(
    extractBundledPackageNameFromModuleId(
      "/repo/apps/board/node_modules/@orca-board/contract/src/index.ts",
    ),
  ).toBeNull();
  expect(
    extractBundledPackageNameFromModuleId("/repo/node_modules/.vite/deps/chunk.js"),
  ).toBeNull();
});

it("enforces exact package boundaries without matching substrings or repository URLs", () => {
  const noticesMarkdown = [
    "# Third-Party Notices",
    "",
    "## Bundled Packages",
    "",
    "### react-dom",
    "",
    "- Package: `react-dom`",
    "- Repository: https://github.com/react/react",
    "",
    "```text",
    "### react",
    "- Package: `react`",
    "```",
    "",
  ].join("\n");

  expect(
    checkBundledBoardPackages({
      noticesMarkdown,
      bundledPackages: ["react-dom", "react"],
    }),
  ).toEqual({
    ok: false,
    missingPackages: ["react"],
  });
});

it("supports headings, explicit Package bullets, backticked list items, and Markdown table cells", () => {
  const noticesMarkdown = [
    "# Third-Party Notices",
    "## @orpc/client",
    "- Package: `@tanstack/react-query`",
    "- `uqr` — MIT",
    "| Package | License |",
    "| --- | --- |",
    "| `zod` | MIT |",
  ].join("\n");

  expect(
    checkBundledBoardPackages({
      noticesMarkdown,
      bundledPackages: ["zod", "@orpc/client", "uqr", "@tanstack/react-query"],
    }),
  ).toEqual({
    ok: true,
    missingPackages: [],
  });
});

it("does not treat inline triple-backtick spans as unclosed CommonMark code fences", () => {
  const noticesMarkdown = [
    "# Third-Party Notices",
    "",
    "```react``` inline code span on the start of a paragraph line",
    "",
    "### react",
    "- Package: `react`",
    "### uqr",
    "- Package: `uqr`",
  ].join("\n");

  expect(
    checkBundledBoardPackages({
      noticesMarkdown,
      bundledPackages: ["react", "uqr"],
    }),
  ).toEqual({
    ok: true,
    missingPackages: [],
  });
});

it("parses Adapted from / Ported from, multiline block comments, and ignores strings in code body", () => {
  const noticesMarkdown = [
    "# Third-Party Notices",
    "",
    "## Adapted / Copied Third-Party Sources",
    "",
    "### @base-ui/react",
    "",
    "- Source: `@base-ui/react`",
    "- URL: https://github.com/mui/base-ui/",
    "",
  ].join("\n");

  const files = new Map<string, string>([
    [
      "apps/board/src/shared/menu.tsx",
      [
        "// Copyright 2026",
        "// Adapted from: @base-ui/react (MODIFIED)",
        "export const SAMPLE = '// Source: fake-body-pkg (modified)';",
      ].join("\n"),
    ],
    [
      "apps/board/src/shared/menu.css",
      [
        "/**",
        " * Menu base sheet",
        " * Ported from: https://github.com/mui/base-ui (modified)",
        " */",
        ".menu { display: flex; }",
      ].join("\n"),
    ],
    [
      "apps/board/src/shared/unregistered.tsx",
      "// Copied from: unknown-kit (modified)\nexport const X = 1;\n",
    ],
  ]);

  expect(checkBoardSourceHeaders({ noticesMarkdown, files })).toEqual({
    ok: false,
    unregisteredSources: [
      {
        file: "apps/board/src/shared/unregistered.tsx",
        source: "unknown-kit",
      },
    ],
  });
});

it("catches colon-less Adapted/Ported/Copied/Derived headers, strips extended modified tags, and ignores plain English from comments", () => {
  const noticesMarkdown = [
    "# Third-Party Notices",
    "",
    "## Adapted / Copied Third-Party Sources",
    "",
    "### @base-ui/react",
    "- Source: `@base-ui/react`",
    "- URL: https://github.com/mui/base-ui",
    "",
    "### radix-ui",
    "- Source: `radix-ui`",
    "",
    "### react-modified",
    "- Source: `react-modified`",
    "",
  ].join("\n");

  const files = new Map<string, string>([
    [
      "apps/board/src/shared/unregistered-no-colon.tsx",
      "// Adapted from shadcn/ui (modified)\nexport const A = 1;\n",
    ],
    [
      "apps/board/src/shared/registered-comma-tag.tsx",
      "// Ported from @base-ui/react (modified, MIT)\nexport const B = 2;\n",
    ],
    [
      "apps/board/src/shared/registered-dash-tag.tsx",
      "// Derived from radix-ui - modified for orca-board\nexport const C = 3;\n",
    ],
    [
      "apps/board/src/shared/registered-bracket-url.css",
      "/* Copied from https://github.com/mui/base-ui [modified, MIT] */\n.item { display: flex; }\n",
    ],
    [
      "apps/board/src/shared/hyphenated-pkg-name.ts",
      "// Adapted from react-modified\nexport const D = 4;\n",
    ],
    [
      "apps/board/src/shared/plain-english.ts",
      [
        "// Reads cached filter state from session storage on mount",
        "// Source helper utilities derived internally for layout calculations",
        "// Prevent focus from escaping the active modal dialog",
        "export const E = 5;",
      ].join("\n"),
    ],
  ]);

  expect(checkBoardSourceHeaders({ noticesMarkdown, files })).toEqual({
    ok: false,
    unregisteredSources: [
      {
        file: "apps/board/src/shared/unregistered-no-colon.tsx",
        source: "shadcn/ui",
      },
    ],
  });
});
