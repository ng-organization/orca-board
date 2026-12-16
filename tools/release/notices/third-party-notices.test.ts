import { describe, expect, it } from "vitest";
import {
  RELEASE_THIRD_PARTY_NOTICES_FILENAME,
  THIRD_PARTY_NOTICES_REPO_PATH,
  checkBoardSourceHeaders,
  checkBundledBoardPackages,
  extractBundledPackageNameFromModuleId,
} from "./third-party-notices.ts";

describe("extractBundledPackageNameFromModuleId", () => {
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
});

describe("checkBundledBoardPackages", () => {
  it("Enforces exact package boundaries without matching substrings or repository URLs", () => {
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
});

describe("checkBoardSourceHeaders", () => {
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
});
