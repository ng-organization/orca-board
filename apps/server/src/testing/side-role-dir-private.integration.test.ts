// 旁支任务的角色目录放在公共 /tmp 里，里面有章程、设置和整段任务：同一台机器上别的账号一眼都不能看到。
// 目录真建在磁盘上、看真的权限位；用哪条命令建都行，只看结果。假核心怎么落盘见夹具文件头。
import { posix } from "node:path";
import { renderRoleLaunchAssets } from "@orca-board/charters";
import { LOCAL_MACHINE_CODE, type AiProgramEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  REMOTE_NAME, SIDE_PROMPT, exposedSteps, modesOf, plantedProblems, roleDirAtLaunch, roleDirStep, runSideTask,
  type PlantKind, type SideRun, type Where,
} from "./side-role-dir-private-test-fixture.ts";

const PLACES: readonly Where[] = ["local", "remote"];
const CASES = PLACES.flatMap((where) => [0o002, 0o022].map((umask) => ({ where, umask, mask: umask.toString(8).padStart(3, "0") })));
const PLANTS: readonly PlantKind[] = ["open directory", "private directory", "symlink"];

const program = (id: string, adapter: AiProgramEntry["adapter"], command?: string[]): AiProgramEntry => ({
  id, mode: "cli", defaultMachine: LOCAL_MACHINE_CODE, adapter, statusReporting: "unknown",
  modelVendorRules: { claude: "anthropic" }, ...(command !== undefined ? { command } : {}),
});
const PROGRAMS: readonly AiProgramEntry[] = [
  program("claude-side", "builtin:claude_code"),
  program("agy-side", "builtin:agy"),
  program("codex-side", "builtin:codex"),
  program("custom-side", "custom", ["my-ai", "{model}"]),
];

/** 渲染那一步给出的东西：命令，和每份章程文件标的权限。 */
function renderedFor(run: SideRun, roleDirPath: string): ReturnType<typeof renderRoleLaunchAssets> {
  return renderRoleLaunchAssets({
    role: run.role, program: run.program, roleDirPath,
    settingsFilePath: posix.join(roleDirPath, "role-settings.json"), cwd: run.launches[0]?.params.cwd ?? "",
  });
}

it.each(CASES)("$where, umask $mask: the role directory is 0700 and everything in it is private when the AI starts", async ({ where, umask }) => {
  const run = await runSideTask({ where, umask });
  expect(run.error).toBe("");
  const { path, entries } = roleDirAtLaunch(run);
  const dirs = modesOf(entries, "dir");
  const files = modesOf(entries, "file");

  expect(Object.keys(files)).toEqual(expect.arrayContaining([
    "role-settings.json", "task-prompt.md", ...renderedFor(run, path).files.map((file) => file.relativePath),
  ]));
  expect(run.disk.read(posix.join(path, "task-prompt.md"))).toContain(SIDE_PROMPT);
  expect(dirs).toEqual(Object.fromEntries(Object.keys(dirs).map((name) => [name, "0700"])));
  expect(files).toEqual(Object.fromEntries(Object.keys(files).map((name) => [name, "0600"])));
});

it.each(CASES)("$where, umask $mask: nothing is ever written before the directory is closed to other accounts", async ({ where, umask }) => {
  const run = await runSideTask({ where, umask });
  expect(run.launches).toHaveLength(1);
  expect(exposedSteps(run)).toEqual([]);
});

it.each(PROGRAMS)("$id: each charter file lands with exactly the mode it was rendered with", async (entry) => {
  const run = await runSideTask({ where: "local", umask: 0o002, program: entry });
  expect(run.error).toBe("");
  const { path, entries } = roleDirAtLaunch(run);
  const { files } = renderedFor(run, path);
  expect(files.length).toBeGreaterThan(0);
  expect(modesOf(entries, "file")).toMatchObject(
    Object.fromEntries(files.map((file) => [file.relativePath, file.mode.toString(8).padStart(4, "0")])),
  );
});

it.each(PLACES.flatMap((where) => PLANTS.map((kind) => ({ where, kind }))))(
  "$where: someone else's $kind already at that path stops the side task and is left untouched",
  async ({ where, kind }) => {
    // 先正常起一次，看清目录是在第几步出现的；再起一次，正好赶在那一步之前放上别人的东西。
    const step = roleDirStep(await runSideTask({ where, umask: 0o022 }));
    expect(step).toBeGreaterThanOrEqual(0);
    const run = await runSideTask({ where, umask: 0o022, plant: { step, kind } });
    expect(plantedProblems(run)).toEqual([]);
  },
);

it.each(PLACES)("%s: command, labels, environment and result directory stay as they were", async (where) => {
  const run = await runSideTask({ where, umask: 0o022 });
  const { path } = roleDirAtLaunch(run);
  const launch = run.launches[0]?.params;
  const sideId = run.output?.sideId ?? "";
  const machine = where === "local" ? LOCAL_MACHINE_CODE : REMOTE_NAME;
  const resultDir = where === "local"
    ? posix.join(run.disk.stateDir, "side", sideId)
    : posix.join(run.disk.home, ".local/state/orca-board/side", sideId);
  const outputFile = posix.join(resultDir, "report.md");
  const marker = run.output?.marker ?? "";

  expect(sideId).toMatch(/^side-[0-9a-f]{12}$/u);
  expect(run.output).toMatchObject({ role: run.role.id, machine, outputFile, degradedToSameVendor: false });
  expect(launch?.on).toBe(where === "local" ? undefined : REMOTE_NAME);
  expect(launch?.cwd).toBe(resultDir);
  expect(launch?.argv).toEqual(renderedFor(run, path).command);
  expect(launch?.labels).toEqual({
    group: "side", "orca.managed": "1", "orca.side": "1", "orca.role": run.role.id, "orca.provider": run.program.id,
    "orca.name": run.role.displayName, "orca.model": run.role.model, "orca.side.output": outputFile, "orca.side.marker": marker,
  });
  expect(launch?.env).toMatchObject({
    ORCA_SIDE_ID: sideId, ORCA_SIDE_OUTPUT: outputFile, ORCA_SIDE_MARKER: marker, ORCA_ROLE: run.role.id, ORCA_MACHINE: machine,
  });
  expect(run.disk.modeOf(resultDir)).toBe("0700");
  expect(run.elsewhere).toEqual([]);
});
