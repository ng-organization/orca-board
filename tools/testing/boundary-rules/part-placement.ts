import { FEATURE_NAME_SET } from "../../layout/vocabulary.ts";

export interface PartPlacementViolation {
  readonly path: string;
  readonly message: string;
}

interface PartPlace {
  readonly dir: string;
  readonly shape: string;
  readonly accepts: (relPath: string) => boolean;
}

const isDirectFile = (relPath: string): boolean => !relPath.includes("/");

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

function suggestPlaces(filePath: string): readonly PartPlace[] {
  const ranked = PART_PLACES.map((place) => ({ place, shared: countSharedSegments(filePath, place.dir) }));
  const nearest = Math.max(...ranked.map(({ shared }) => shared));
  if (nearest < 2) return PART_PLACES;
  return ranked.filter(({ shared }) => shared === nearest).map(({ place }) => place);
}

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
