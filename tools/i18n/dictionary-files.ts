import type { I18nViolation } from "./ast-inspect.ts";

const VALID_FEATURE_FILE = /^([a-z][a-z0-9_]*(?:\.part)?)\.ts$/u;
const PART_SUFFIX = ".part";

/** 登记用的词典小文件（<名字>.part.ts）由程序按文件名找到，不登记进 index.ts。 */
export function isDictionaryPart(feature: string): boolean {
  return feature.endsWith(PART_SUFFIX);
}

/** 词典键的前缀：小文件跟普通词典文件一样，用文件名里的 <名字>。 */
export function getFeatureKeyPrefix(feature: string): string {
  return isDictionaryPart(feature) ? feature.slice(0, -PART_SUFFIX.length) : feature;
}

/** 返回「去掉 .ts 的文件名 → 路径」，小文件的键带 .part，跟同名的普通词典文件分得开。 */
export function extractLocaleFeatures(
  sortedFiles: readonly string[],
  prefix: string,
  violations: I18nViolation[],
): ReadonlyMap<string, string> {
  const features = new Map<string, string>();
  for (const filePath of sortedFiles) {
    if (!filePath.startsWith(prefix)) continue;
    const rel = filePath.slice(prefix.length);
    if (rel === "index.ts") continue;
    if (rel.includes("/")) {
      violations.push({
        file: filePath,
        line: 1,
        message: `${prefix} 下按功能平铺 .ts 文件，不建嵌套子目录；请移到 ${prefix}<feature>.ts。`,
      });
      continue;
    }
    const feature = VALID_FEATURE_FILE.exec(rel)?.[1];
    if (feature === undefined) {
      violations.push({
        file: filePath,
        line: 1,
        message: `词典功能文件名 "${rel}" 不合法；请命名为小写字母/数字/下划线（如 "errors.ts"）。`,
      });
      continue;
    }
    features.set(feature, filePath);
  }
  return features;
}
