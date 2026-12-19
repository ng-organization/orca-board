import { z } from "zod";

const CHECKOUT_RELEASE_VERSION_RE = /^checkout-[0-9a-f]{6,40}$/u;

export const CheckoutReleaseVersionSchema = z.string().regex(CHECKOUT_RELEASE_VERSION_RE);

export interface CheckoutMetadataShape {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly releaseSeq: null;
  readonly tag?: string | null | undefined;
  readonly commitSha: string;
  readonly target: string;
  readonly nodeVersion: string;
  readonly builtAt: string;
  readonly buildId: string;
}

export function isValidCheckoutMetadataTag(data: CheckoutMetadataShape): boolean {
  return typeof data.tag !== "string" || data.tag === data.version;
}

export function formatCheckoutTagMismatch(tag: string, version: string): string {
  return `Checkout metadata tag "${tag}" must match "${version}" or be null.`;
}
