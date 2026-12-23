// #1547：标了「不算」的改动。记的是哪台机器、哪个目录、哪个文件、当时的内容；内容没变就不列。
/** fingerprint：现在的内容变了它就变；文件删了也有一个固定的值。 */
export interface ChangedFile { readonly path: string; readonly fingerprint: string }

/** 标了「不算」的一处改动；内容用 fingerprint 认。 */
export interface IgnoredChange {
  readonly machineCode: string; readonly worktreePath: string; readonly path: string; readonly fingerprint: string;
  /** merged＝合入；closed＝关掉、撤掉、组解散；manual＝对接手工标的。 */
  readonly reason: "merged" | "closed" | "manual"; readonly issueNumber: number | null;
}

export function withoutIgnored(
  files: readonly ChangedFile[],
  ignored: readonly IgnoredChange[],
  at: { readonly machineCode: string; readonly worktreePath: string },
): readonly ChangedFile[] {
  const here = ignored.filter((entry) => entry.machineCode === at.machineCode && entry.worktreePath === at.worktreePath);
  return files.filter((file) => !here.some((entry) => entry.path === file.path && entry.fingerprint === file.fingerprint));
}

/** 这张单重新占上文件时，哪些「不算」还留着。`covers`：某个路径这次占没占到。 */
export function keepIgnoredAfterClaim(
  ignored: readonly IgnoredChange[],
  claim: { readonly issueNumber: number; readonly covers: (path: string) => boolean },
): readonly IgnoredChange[] {
  return ignored.filter((entry) => {
    if (entry.issueNumber !== claim.issueNumber || entry.reason === "manual") return true;
    return entry.reason === "merged" && !claim.covers(entry.path);
  });
}
