// #978 验收预写（验收标准 3 末条）：validateStagedAppTree 把 Claude Code 状态栏桥接入口
// packages/host-runtime/src/claude-statusline/bridge.ts 当作打包产物的必需文件——其余必需文件齐全、只缺它时必须报错并点名，补上它就通过。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { RELEASE_PUBLIC_KEY_REPO_PATH } from "@orca-board/contract";
import { DEFAULTS_TOML_REPO_PATH } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { validateStagedAppTree } from "./staged-tree.ts";

const BRIDGE_ENTRY_REL = "packages/host-runtime/src/claude-statusline/bridge.ts";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** 一棵除桥接入口外必需文件齐全的打包 app/ 目录；withBridge 为真时再放上 bridge.ts。 */
async function stagedApp(withBridge: boolean): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orca-staged-978-"));
  roots.push(root);
  const entries: readonly (readonly [string, string, number])[] = [
    ["apps/cli/src/bin.ts", "export {};\n", 0o644],
    ["apps/server/src/index.ts", "export {};\n", 0o644],
    ["apps/board/dist/index.html", "<!doctype html>\n", 0o644],
    [DEFAULTS_TOML_REPO_PATH, "# defaults\n", 0o644],
    [posix.join(posix.dirname(DEFAULTS_TOML_REPO_PATH), "orchestration-tables.toml"), "# tables\n", 0o644],
    [RELEASE_PUBLIC_KEY_REPO_PATH, "-----BEGIN PUBLIC KEY-----\n", 0o644],
    ...["check-git-push.mjs", "check-outbound-github.mjs", "owner-quote.mjs"].map((name) => [`shims/${name}`, "export {};\n", 0o644] as const),
    ["shims/git-push-hooks/pre-push", "#!/bin/sh\nexit 0\n", 0o755],
    ["shims/manifest.json", `${JSON.stringify({ version: "snap-978", nodeVersion: "26.13.1" })}\n`, 0o644],
    ...(withBridge ? [[BRIDGE_ENTRY_REL, "export {};\n", 0o644] as const] : []),
  ];
  for (const [rel, content, mode] of entries) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content, { mode });
  }
  return root;
}

it("AC3 validateStagedAppTree：打包产物缺 claude-statusline/bridge.ts 时报错并点名该文件，带上它就通过", async () => {
  await expect(validateStagedAppTree(await stagedApp(false))).rejects.toThrow(/claude-statusline\/bridge\.ts/u);
  await expect(validateStagedAppTree(await stagedApp(true))).resolves.toBeUndefined();
});
