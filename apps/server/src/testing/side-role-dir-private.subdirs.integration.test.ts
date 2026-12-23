// 旁支任务的章程要是放在角色目录的子目录里（agy 放在 .agents/agents/<名字>/ 下），每一层子目录也都得只有自己能进。
// 先断言真的有不止一层子目录，再看权限：哪天章程改放最外层，这里会红，不会悄悄空过。假核心怎么落盘见夹具文件头。
import { posix } from "node:path";
import { renderRoleLaunchAssets } from "@orca-board/charters";
import { LOCAL_MACHINE_CODE, type AiProgramEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { modesOf, roleDirAtLaunch, runSideTask, type SideRun, type Where } from "./side-role-dir-private-test-fixture.ts";

const PLACES: readonly Where[] = ["local", "remote"];
const CASES = PLACES.flatMap((where) => [0o002, 0o022].map((umask) => ({ where, umask, mask: umask.toString(8).padStart(3, "0") })));
const AGY: AiProgramEntry = {
  id: "agy-side", mode: "cli", defaultMachine: LOCAL_MACHINE_CODE, adapter: "builtin:agy",
  statusReporting: "unknown", modelVendorRules: { claude: "anthropic" },
};

/** 从外到里的每一层上级目录（不含角色目录自己）。 */
function parentsOf(relativePath: string): readonly string[] {
  const parts = relativePath.split("/").slice(0, -1);
  return Array.from(parts.keys(), (index) => parts.slice(0, index + 1).join("/"));
}

/** 渲染给出的章程文件标的权限，和它们要用到的每一层子目录。 */
function renderedLayout(run: SideRun, roleDirPath: string): { readonly files: Readonly<Record<string, string>>; readonly subdirs: readonly string[] } {
  const { files } = renderRoleLaunchAssets({
    role: run.role, program: run.program, roleDirPath,
    settingsFilePath: posix.join(roleDirPath, "role-settings.json"), cwd: run.launches[0]?.params.cwd ?? "",
  });
  return {
    files: Object.fromEntries(files.map((file) => [file.relativePath, file.mode.toString(8).padStart(4, "0")])),
    subdirs: [...new Set(files.flatMap((file) => parentsOf(file.relativePath)))],
  };
}

/** 哪一步做完以后，角色目录里有文件，它上面却有一层目录（连角色目录在内）还不是 0700。 */
function writtenBeforeClosed(run: SideRun, roleDirPath: string): readonly string[] {
  return run.disk.steps.flatMap((step) => {
    const open = step.after.filter((entry) => entry.kind === "dir" && entry.mode !== 0o700 && `${entry.path}/`.startsWith(`${roleDirPath}/`));
    const files = step.after.filter((entry) => entry.kind === "file");
    return open.flatMap((dir) => files
      .filter((file) => file.path.startsWith(`${dir.path}/`))
      .map((file) => `after "${step.text}": ${file.path} is inside ${dir.path} (0${dir.mode.toString(8)})`));
  });
}

it.each(CASES)("$where, umask $mask: every level of subdirectory is 0700 and its files keep their rendered mode", async ({ where, umask }) => {
  const run = await runSideTask({ where, umask, program: AGY });
  expect(run.error).toBe("");
  const { path, entries } = roleDirAtLaunch(run);
  const rendered = renderedLayout(run, path);
  const dirs = modesOf(entries, "dir");

  expect(rendered.subdirs.length).toBeGreaterThan(1);
  expect(Object.keys(dirs)).toEqual(expect.arrayContaining([...rendered.subdirs]));
  expect(dirs).toEqual(Object.fromEntries(Object.keys(dirs).map((name) => [name, "0700"])));
  expect(modesOf(entries, "file")).toMatchObject(rendered.files);
});

it.each(CASES)("$where, umask $mask: nothing is written into any level before that level is closed", async ({ where, umask }) => {
  const run = await runSideTask({ where, umask, program: AGY });
  expect(run.error).toBe("");
  const { path, entries } = roleDirAtLaunch(run);
  const nested = Object.keys(modesOf(entries, "file")).filter((name) => parentsOf(name).length > 1);

  expect(nested).not.toEqual([]);
  expect(writtenBeforeClosed(run, path)).toEqual([]);
});
