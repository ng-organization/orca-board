import { FEATURE_NAME_SET } from "../../layout/vocabulary.ts";

export interface PartPlacementViolation {
  readonly path: string;
  readonly message: string;
}

interface PartPlace {
  readonly dir: string;
  readonly shape: string;
  /** 收去掉 dir 以后的相对路径。 */
  readonly accepts: (relPath: string) => boolean;
}

const isDirectFile = (relPath: string): boolean => !relPath.includes("/");

/** 程序会来找登记用小文件的全部位置（docs/adr/「公共登记处拆成各功能自己的小文件」第 1 节那张表）。 */
const PART_PLACES: readonly PartPlace[] = [
  {
    dir: "packages/contract/src/",
    shape: "<功能>/<名字>.part.ts",
    accepts: (relPath) => {
      const [feature, ...rest] = relPath.split("/");
      return feature !== undefined && FEATURE_NAME_SET.has(feature) && rest.length === 1;
    },
  },
  { dir: "apps/server/src/service/", shape: "<名字>.part.ts（可以再分子文件夹）", accepts: () => true },
  { dir: "apps/server/src/api/", shape: "<名字>.part.ts（可以再分子文件夹）", accepts: () => true },
  { dir: "packages/i18n/zh-CN/", shape: "<名字>.part.ts", accepts: isDirectFile },
  { dir: "packages/i18n/en/", shape: "<名字>.part.ts", accepts: isDirectFile },
  {
    dir: "apps/server/src/adapters/sqlite/migrations/",
    shape: "<四位版本号>-<名字>.part.ts",
    accepts: (relPath) => /^\d{4}-[^/]+$/u.test(relPath),
  },
];

/** 发版包不带的文件，跟 tools/release/packaging/staging.ts 的筛选一致；程序也就不会收。 */
const LEFT_OUT_OF_RELEASE_RE =
  /(?:^|\/)(?:(?:node_modules|dist|coverage|testing)\/|[^/]+(?:\.test|-test-fixture|\.(?:integration|e2e)-helper)\.[^/]+$)/u;

function isWellPlaced(filePath: string): boolean {
  if (LEFT_OUT_OF_RELEASE_RE.test(filePath)) return false;
  return PART_PLACES.some(({ dir, accepts }) => filePath.startsWith(dir) && accepts(filePath.slice(dir.length)));
}

function countSharedSegments(filePath: string, dir: string): number {
  const fileSegments = filePath.split("/");
  const dirSegments = dir.split("/");
  const firstDifferent = dirSegments.findIndex((segment, i) => segment !== fileSegments[i]);
  return firstDifferent === -1 ? dirSegments.length : firstDifferent;
}

/** 同一个包里离得最近的位置；包里没有能放的地方，就把全部位置都列出来。 */
function suggestPlaces(filePath: string): readonly PartPlace[] {
  const ranked = PART_PLACES.map((place) => ({ place, shared: countSharedSegments(filePath, place.dir) }));
  const nearest = Math.max(...ranked.map(({ shared }) => shared));
  if (nearest < 2) return PART_PLACES;
  return ranked.filter(({ shared }) => shared === nearest).map(({ place }) => place);
}

/** 登记用的小文件（*.part.ts）放在程序不会去找的地方时，逐份报出来并写明该放哪。 */
export function checkPartPlacement(files: readonly string[]): readonly PartPlacementViolation[] {
  return files
    .filter((filePath) => filePath.endsWith(".part.ts") && !isWellPlaced(filePath))
    .map((filePath) => {
      const places = suggestPlaces(filePath).map(({ dir, shape }) => `${dir}${shape}`);
      return {
        path: filePath,
        message: `登记用的小文件 "${filePath}" 放在这里，程序不会收进来；请移到 ${places.join("、")}，不要放进 testing/，文件名也不要带 .test、-test-fixture、.integration-helper 或 .e2e-helper。`,
      };
    });
}
