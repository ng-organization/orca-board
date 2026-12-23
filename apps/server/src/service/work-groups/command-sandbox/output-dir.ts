/**
 * 起角色时 `mktemp` 建出来的目录名。后缀最多 19 个字：产出目录要当 `CLAUDE_CODE_TMPDIR`，
 * 超过 33 个字符 Claude 会悄悄退回同一个用户共用的临时目录（2.1.356 在 macOS 上量的）。
 */
const ROLE_DIR_PATTERN = /^\/tmp\/orca-role\.([A-Za-z0-9]{1,19})$/u;

/** 角色目录里有凭证、设置和 `orca`，不许写；能写的另放一个目录，名字由角色目录推出来，不另外登记。 */
export function outputDirPathFor(roleDirPath: string): string {
  const suffix = ROLE_DIR_PATTERN.exec(roleDirPath)?.[1];
  if (suffix === undefined) throw new Error("Cannot derive an output directory from this role directory");
  return `/tmp/orca-out.${suffix}`;
}

/** 清角色目录时要一起清的。认不出的（以前登记的别的目录）只清它自己。 */
export function roleDirsToRemove(roleDirPath: string): readonly string[] {
  return ROLE_DIR_PATTERN.test(roleDirPath) ? [roleDirPath, outputDirPathFor(roleDirPath)] : [roleDirPath];
}
