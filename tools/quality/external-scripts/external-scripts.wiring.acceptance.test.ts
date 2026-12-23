// #1208 验收预写：留言一.5 和二的命令名。只读真仓库的 package.json，不起子进程。
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_RUN = "pnpm run check:external-scripts";
const PREVIOUS_RUN = "pnpm run check:stopgap";

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });

async function readScripts(): Promise<Readonly<Record<string, string>>> {
  return parseJson(await readFile(join(REPO_ROOT, "package.json"), "utf8"), PackageSchema).scripts;
}

it("#1208 留言一.5：package.json 有 check:external-scripts，跑的是 tools/quality/check-external-scripts.ts", async () => {
  expect((await readScripts())["check:external-scripts"] ?? "").toContain("tools/quality/check-external-scripts.ts");
});

it("#1208 留言一.5：pnpm run check 那一串里，check:external-scripts 紧跟在 check:stopgap 后面", async () => {
  const steps = ((await readScripts())["check"] ?? "").split("&&").map((part) => part.trim());
  expect(steps.filter((step) => step === CHECK_RUN)).toHaveLength(1);
  expect(steps.indexOf(CHECK_RUN)).toBe(steps.indexOf(PREVIOUS_RUN) + 1);
});

it("#1208 留言二：package.json 有 scripts:audit，跑的是 tools/quality/audit-scripts.ts，不带 --weekly", async () => {
  const command = (await readScripts())["scripts:audit"] ?? "";
  expect(command).toContain("tools/quality/audit-scripts.ts");
  expect(command).not.toContain("--weekly");
});
