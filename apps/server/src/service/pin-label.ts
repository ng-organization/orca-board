import { IsoTimestampSchema } from "@orca-board/contract";

export const ORCA_PINNED_LABEL = "orca.pinned";
const POSITIVE_DECIMAL_INT_RE = /^[1-9][0-9]*$/u;

/**
 * Parses `orca.pinned` (positive decimal millisecond timestamp) into a valid
 * 4-digit-year ISO timestamp, or null when missing, empty, or invalid.
 */
export function parseOrcaPinnedLabel(
  labels: Readonly<Record<string, string>>,
): string | null {
  const raw = labels[ORCA_PINNED_LABEL];
  if (raw === undefined || !POSITIVE_DECIMAL_INT_RE.test(raw)) {
    return null;
  }
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    return null;
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const iso = date.toISOString();
  return IsoTimestampSchema.safeParse(iso).success ? iso : null;
}

export function pinnedAtField(
  labels: Readonly<Record<string, string>>,
): { readonly pinnedAt?: string } {
  const pinnedAt = parseOrcaPinnedLabel(labels);
  return pinnedAt !== null ? { pinnedAt } : {};
}

const ORCA_SAME_VENDOR_REVIEW_LABEL = "orca.vendor.same_review";

export function sameVendorReviewField(
  labels: Readonly<Record<string, string>>,
): { readonly sameVendorReview?: true } {
  return labels[ORCA_SAME_VENDOR_REVIEW_LABEL] === "true"
    ? { sameVendorReview: true }
    : {};
}
