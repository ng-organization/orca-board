// #1547：磁盘上跟主干不一样的文件，是这个目录改的，还是早就合进过主干、后来主干自己往前走了。
// 认不准合没合入就列出来：多列只是多等一下，漏列会让两个 AI 改同一个文件。
import { isAbsentOid, type MachineShell, type PathVersions, type RawEntry, type Version } from "./work-group-changed-files-git.ts";

export const ABSENT: Version = { mode: null, oid: "" };

export const fingerprintOf = ({ mode, oid }: Version): string => (mode === null || isAbsentOid(oid) ? "deleted" : `${mode}:${oid}`);

const same = (a: Version, b: Version): boolean => fingerprintOf(a) === fingerprintOf(b);
const isRegular = ({ mode, oid }: Version): boolean => (mode === "100644" || mode === "100755") && !isAbsentOid(oid);

// 一版一版地三方合并很慢，主干改过很多次的文件会拖到超时。只试分叉后最早和最近的几版：
// 合入那一版夹在中间的认不出来，按没合入列出来。
const MERGES_PER_END = 2;
/** 目录自己提交过的版本里，只拿最近几版做合并判断。 */
const OWN_VERSIONS_MERGED = 4;

// 把 `mine` 里相对 `base` 的改动合到每一版上，合出来跟那一版一样，说明改动那一版里全有了。
// 中间结果放在临时目录里，不碰仓库。`mine` 是对象号（kind=blob）或目录里的文件（kind=file）。
const CONTAINED_SCRIPT = `set -e
cd "$1"; base=$2; kind=$3; mine=$4; shift 4
tmp=$(mktemp -d)
trap 'rm -f "$tmp/base" "$tmp/mine" "$tmp/theirs" "$tmp/merged"; rmdir "$tmp"' EXIT
git cat-file blob "$base" > "$tmp/base"
if [ "$kind" = blob ]; then git cat-file blob "$mine" > "$tmp/mine"; else cat "./$mine" > "$tmp/mine"; fi
for version; do
  git cat-file blob "$version" > "$tmp/theirs"
  if git merge-file -p -q "$tmp/theirs" "$tmp/base" "$tmp/mine" > "$tmp/merged" 2>/dev/null && cmp -s "$tmp/theirs" "$tmp/merged"; then echo contained; exit 0; fi
done
echo new
`;

/** 一个目录里比较用得上的东西。 */
export interface Comparison {
  readonly shell: MachineShell;
  readonly worktreePath: string;
  readonly tracked: ReadonlyMap<string, RawEntry>;
  /** 从分叉点到主干，现在不一样的文件。 */
  readonly trunkChanges: ReadonlyMap<string, RawEntry>;
  /** 从分叉点到主干，主干走过的每一版（改了又改回去的也在）。 */
  readonly landed: PathVersions;
  /** 这个目录停着的提交比分叉点多出来、自己写的版本。 */
  readonly committed: PathVersions;
}

/** 一个文件要拿来比的几样。`source` 是磁盘上那一版从哪读。 */
interface FileCase {
  readonly comparison: Comparison;
  readonly path: string;
  readonly base: Version;
  readonly disk: Version;
}

type Source = { readonly kind: "file"; readonly path: string } | { readonly kind: "blob"; readonly oid: string };

/** 进没进过主干。`unsure`：版本超过上限没试全，试过的里面没有。 */
type Reach = "yes" | "no" | "unsure";

/** `source` 相对分叉点的改动，是不是已经全在 `versions` 某一版里；权限改了的，那一版的权限也得一样。 */
async function mergedInto(file: FileCase, mine: Version, source: Source, versions: readonly Version[]): Promise<Reach> {
  const { base, comparison: { shell, worktreePath } } = file;
  if (!isRegular(base) || !isRegular(mine)) return "no";
  const candidates = versions.filter((version) => isRegular(version) && (mine.mode === base.mode || version.mode === mine.mode));
  const oids = [...new Set(candidates.map(({ oid }) => oid))];
  if (oids.length === 0) return "no";
  const tried = oids.length > MERGES_PER_END * 2 ? [...oids.slice(0, MERGES_PER_END), ...oids.slice(-MERGES_PER_END)] : oids;
  const argv = ["sh", "-c", CONTAINED_SCRIPT, "sh", worktreePath, base.oid, source.kind, source.kind === "file" ? source.path : source.oid, ...tried];
  if ((await shell.run("merged content check", argv)).stdout.toString("utf8").trim() === "contained") return "yes";
  return tried.length < oids.length ? "unsure" : "no";
}

/** 这一版进过主干没有：一模一样地出现过，或改动全在某一版里。 */
async function reachedTrunk(file: FileCase, version: Version, source: Source): Promise<Reach> {
  const landed = file.comparison.landed.get(file.path) ?? [];
  return landed.some((other) => same(other, version)) ? "yes" : mergedInto(file, version, source, landed);
}

/** 目录自己提交过的一版；太早的不做合并判断，一模一样的找不到就是认不准。 */
async function ownVersionReached(file: FileCase, version: Version, mergeChecked: boolean): Promise<Reach> {
  if (mergeChecked) return reachedTrunk(file, version, { kind: "blob", oid: version.oid });
  if ((file.comparison.landed.get(file.path) ?? []).some((other) => same(other, version))) return "yes";
  return isRegular(file.base) && isRegular(version) ? "unsure" : "no";
}

/** 磁盘上这一版是不是从 `merged`（目录第 `at` 版）往回退出来的：回到分叉点、回到更早的一版、或只留了一部分。 */
async function isStepBack(file: FileCase, merged: Version, at: number): Promise<boolean> {
  const { base, disk, path, comparison: { committed } } = file;
  if (same(disk, base)) return true;
  const earlier = (committed.get(path) ?? []).slice(0, at);
  if (earlier.some((version) => same(version, disk))) return true;
  // 权限只能停在分叉点或那一版的样子，不然是又改了权限。
  if (disk.mode !== base.mode && disk.mode !== merged.mode) return false;
  return (await mergedInto(file, disk, { kind: "file", path }, [merged])) === "yes";
}

/** 目录里提交过、进过主干（认不准的也算进过）的某一版，现在是不是被目录退掉了。 */
async function undoneHere(file: FileCase): Promise<boolean> {
  const own = file.comparison.committed.get(file.path) ?? [];
  const firstMergeChecked = own.length - OWN_VERSIONS_MERGED;
  for (const [at, version] of [...own.entries()].toReversed()) {
    if (same(version, file.disk) || same(version, file.base)) continue;
    const reached = await ownVersionReached(file, version, at >= firstMergeChecked);
    if (reached !== "no" && (await isStepBack(file, version, at))) return true;
  }
  return false;
}

function fileCase(comparison: Comparison, path: string, disk: Version): { readonly file: FileCase; readonly trunk: Version } {
  const onTrunk = comparison.trunkChanges.get(path);
  const before = comparison.tracked.get(path) ?? onTrunk;
  const base: Version = before === undefined ? ABSENT : { mode: before.fromMode, oid: before.fromOid };
  const trunk: Version = onTrunk === undefined ? base : { mode: onTrunk.toMode, oid: onTrunk.toOid };
  return { file: { comparison, path, base, disk }, trunk };
}

/** 磁盘上这个文件算不算这个目录改过的。 */
export async function isChanged(comparison: Comparison, path: string, disk: Version): Promise<boolean> {
  const { file, trunk } = fileCase(comparison, path, disk);
  if (same(disk, trunk)) return false;
  // 分叉以后主干没碰过这个文件：跟分叉点不一样就是它改的。
  if (!comparison.landed.has(path)) return true;
  // 停在分叉点的样子，通常是主干自己往前走了；除非是合进去以后在目录里退掉的。
  if (same(disk, file.base)) return undoneHere(file);
  if ((await reachedTrunk(file, disk, { kind: "file", path })) !== "yes") return true;
  return undoneHere(file);
}
