import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  THIRD_PARTY_NOTICES_REPO_PATH,
  checkBoardSourceHeaders,
} from "./third-party-notices.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_SRC_DIR = join(REPO_ROOT, "apps/board/src");
const BOARD_SOURCE_EXT_RE = /\.(?:tsx?|css)$/u;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function collectBoardSourceFilePaths(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        return collectBoardSourceFilePaths(fullPath);
      }
      if (entry.isFile() && BOARD_SOURCE_EXT_RE.test(entry.name)) {
        return [fullPath];
      }
      return [];
    }),
  );
  return nested.flat();
}

async function readBoardSourceFiles(
  boardSrcDir: string,
  repoRoot: string,
): Promise<ReadonlyMap<string, string>> {
  const fullPaths = await collectBoardSourceFilePaths(boardSrcDir);
  const pairs = await Promise.all(
    fullPaths.map(async (fullPath) => {
      const relPath = relative(repoRoot, fullPath).replaceAll("\\", "/");
      const content = await readFile(fullPath, "utf8");
      const pair: readonly [string, string] = [relPath, content];
      return pair;
    }),
  );
  pairs.sort((a, b) => compareCodeUnits(a[0], b[0]));
  return new Map(pairs);
}

it("reports unregistered English source headers in fixture files", () => {
  const noticesMarkdown = [
    "# Third-Party Notices",
    "",
    "## react",
    "",
    "- License: MIT",
    "",
  ].join("\n");

  const files = new Map<string, string>([
    [
      "apps/board/src/shared/drawer.tsx",
      "// Source: example-ui-kit (modified)\nexport function Drawer(): null {\n  return null;\n}\n",
    ],
    [
      "apps/board/src/shared/drawer.css",
      "/* Source: https://github.com/shadcn-ui/ui (modified) */\n.drawer { display: block; }\n",
    ],
  ]);

  const result = checkBoardSourceHeaders({ noticesMarkdown, files });
  expect(result.ok).toBe(false);
  expect(result.unregisteredSources).toHaveLength(2);
  expect(result.unregisteredSources).toEqual(
    expect.arrayContaining([
      {
        file: "apps/board/src/shared/drawer.tsx",
        source: "example-ui-kit",
      },
      {
        file: "apps/board/src/shared/drawer.css",
        source: "https://github.com/shadcn-ui/ui",
      },
    ]),
  );
});

it("accepts registered English source headers and ignores plain files without source headers", () => {
  const noticesMarkdown = [
    "# Third-Party Notices",
    "",
    "## shadcn/ui",
    "",
    "- Source: `shadcn/ui`",
    "- URL: https://github.com/shadcn-ui/ui",
    "- License: MIT",
    "",
    "## example-ui-kit",
    "",
    "- Source: `example-ui-kit`",
    "- License: MIT",
    "",
  ].join("\n");

  const files = new Map<string, string>([
    [
      "apps/board/src/shared/drawer.tsx",
      "// Source: shadcn/ui (modified)\nexport function Drawer(): null {\n  return null;\n}\n",
    ],
    [
      "apps/board/src/shared/dialog.tsx",
      "// Source: example-ui-kit (modified)\nexport function Dialog(): null {\n  return null;\n}\n",
    ],
    [
      "apps/board/src/shared/drawer.css",
      "/* Source: https://github.com/shadcn-ui/ui (modified) */\n.drawer { display: block; }\n",
    ],
    [
      "apps/board/src/shared/plain.ts",
      "// Regular comment describing helper logic\nexport const VALUE = 1;\n",
    ],
    [
      "apps/board/src/shared/plain.css",
      "/* Regular stylesheet comment */\n.plain { display: block; }\n",
    ],
  ]);

  expect(checkBoardSourceHeaders({ noticesMarkdown, files })).toEqual({
    ok: true,
    unregisteredSources: [],
  });
});

it("does not report false positives for plain files when notices markdown has no entries", () => {
  const files = new Map<string, string>([
    [
      "apps/board/src/shared/plain.ts",
      "// Ordinary comment without attribution header\nexport const OK = true;\n",
    ],
    [
      "apps/board/src/shared/plain.css",
      "/* Ordinary style comment */\n.plain { display: block; }\n",
    ],
  ]);

  expect(checkBoardSourceHeaders({ noticesMarkdown: "", files })).toEqual({
    ok: true,
    unregisteredSources: [],
  });
});

it("verifies all source files under apps/board/src against docs/reference/third-party-notices.md", async () => {
  const [noticesMarkdown, files] = await Promise.all([
    readFile(join(REPO_ROOT, THIRD_PARTY_NOTICES_REPO_PATH), "utf8"),
    readBoardSourceFiles(BOARD_SRC_DIR, REPO_ROOT),
  ]);

  expect(files.size).toBeGreaterThan(0);
  expect(checkBoardSourceHeaders({ noticesMarkdown, files })).toEqual({
    ok: true,
    unregisteredSources: [],
  });
});
