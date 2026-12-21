export type HttpContentEncoding = "br" | "gzip";

interface ParsedAcceptEncodingItem {
  readonly coding: string;
  readonly weight: number;
}

const TOKEN_OR_WILDCARD_PATTERN = /^(?:\*|[!#$%&'*+\-.^_`|~0-9a-z]+)$/u;
const QVALUE_PATTERN = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/u;

function parseQualityParam(rawValue: string): number | null {
  const trimmed = rawValue.trim();
  if (!QVALUE_PATTERN.test(trimmed)) {
    return null;
  }
  return Number(trimmed);
}

function parseAcceptEncodingParams(
  rawParams: readonly string[],
): number | null {
  let weight = 1;
  let sawQuality = false;
  for (const rawParam of rawParams) {
    const param = rawParam.trim();
    if (param.length === 0) {
      continue;
    }
    const eqIndex = param.indexOf("=");
    if (eqIndex === -1) {
      if (param.toLowerCase() === "q") {
        return null;
      }
      continue;
    }
    const name = param.slice(0, eqIndex).trim().toLowerCase();
    if (name !== "q") {
      continue;
    }
    if (sawQuality) {
      return null;
    }
    const parsed = parseQualityParam(param.slice(eqIndex + 1));
    if (parsed === null) {
      return null;
    }
    sawQuality = true;
    weight = parsed;
  }
  return weight;
}

function parseAcceptEncodingItem(
  rawItem: string,
): ParsedAcceptEncodingItem | null {
  const trimmed = rawItem.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const [rawCoding, ...rawParams] = trimmed.split(";");
  const coding = (rawCoding ?? "").trim().toLowerCase();
  if (!TOKEN_OR_WILDCARD_PATTERN.test(coding)) {
    return null;
  }
  const weight = parseAcceptEncodingParams(rawParams);
  if (weight === null) {
    return null;
  }
  return { coding, weight };
}

export function negotiateContentEncoding(
  acceptEncoding: string | undefined,
): HttpContentEncoding | null {
  if (acceptEncoding === undefined || acceptEncoding.trim().length === 0) {
    return null;
  }
  const explicitWeights = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const parsed = parseAcceptEncodingItem(part);
    if (parsed !== null) {
      explicitWeights.set(parsed.coding, parsed.weight);
    }
  }
  const wildcardWeight = explicitWeights.get("*") ?? 0;
  const brWeight = explicitWeights.get("br") ?? wildcardWeight;
  const gzipWeight = explicitWeights.get("gzip") ?? wildcardWeight;
  const identityWeight = explicitWeights.get("identity") ?? 0;

  const bestEncoding: HttpContentEncoding | null =
    brWeight >= gzipWeight
      ? brWeight > 0
        ? "br"
        : null
      : gzipWeight > 0
        ? "gzip"
        : null;
  if (bestEncoding === null) {
    return null;
  }
  const bestWeight = bestEncoding === "br" ? brWeight : gzipWeight;
  return identityWeight > bestWeight ? null : bestEncoding;
}
