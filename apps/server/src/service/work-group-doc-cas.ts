import { HerdrDocNameSchema, type HerdrDocName } from "@orca-board/contract";
import { z } from "zod";
import { DescribedError } from "../adapters/failure-code.ts";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";

const MAX_DOC_CAS_ATTEMPTS = 8;

const FallbackConflictErrorSchema = z.object({
  name: z.literal("HerdrRpcError"),
  data: z.object({ kind: z.literal("conflict") }),
});

class DocCasConflictError extends DescribedError {
  readonly docName: HerdrDocName;
  readonly attempts: number;

  constructor(docName: HerdrDocName, attempts: number) {
    super(
      `herdr-core document "${docName}" CAS conflict exhausted after ${String(attempts)} attempts`,
    );
    this.name = "DocCasConflictError";
    this.docName = docName;
    this.attempts = attempts;
  }
}

export class DocBackendUnavailableError extends Error {
  constructor(reason: string) {
    super(`herdr-core document API unavailable: ${reason}`);
    this.name = "DocBackendUnavailableError";
  }
}

function isHerdrConflictError(err: unknown): boolean {
  if (extractHerdrRpcErrorKind(err) === "conflict") {
    return true;
  }
  return FallbackConflictErrorSchema.safeParse(err).success;
}

export async function readDocOrNull<T>(
  herdrClient: HerdrClientPort,
  rawDocName: string,
  parseDoc: (raw: unknown) => T,
): Promise<{ readonly value: T | null; readonly version: number }> {
  const docName = HerdrDocNameSchema.parse(rawDocName);
  if (herdrClient.getDoc === undefined) {
    throw new DocBackendUnavailableError("herdrClient.getDoc is not configured");
  }
  const entry = await herdrClient.getDoc({ name: docName });
  if (entry.value === null || entry.value === undefined) {
    return { value: null, version: entry.version };
  }
  return { value: parseDoc(entry.value), version: entry.version };
}

interface CasMutateStep<TDoc, TResult> {
  readonly nextDoc: TDoc | null;
  readonly shouldWrite: boolean;
  readonly result: TResult;
}

export interface CasUpdateDocParams<TDoc, TResult> {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly docName: string;
  readonly parseDoc: (raw: unknown) => TDoc;
  readonly mutate: (current: TDoc | null) => CasMutateStep<TDoc, TResult>;
  readonly maxAttempts?: number;
}

async function tryWriteDocOnce(
  herdrDispatch: HerdrDispatchPort,
  docName: HerdrDocName,
  value: unknown,
  version: number,
): Promise<"ok" | "conflict"> {
  if (herdrDispatch.setDoc === undefined) {
    throw new DocBackendUnavailableError("herdrDispatch.setDoc is not configured");
  }
  try {
    await herdrDispatch.setDoc({ name: docName, value, version });
    return "ok";
  } catch (err: unknown) {
    if (isHerdrConflictError(err)) {
      return "conflict";
    }
    throw err;
  }
}

export async function casUpdateDoc<TDoc, TResult>(
  params: CasUpdateDocParams<TDoc, TResult>,
): Promise<TResult> {
  const validName = HerdrDocNameSchema.parse(params.docName);
  if (params.herdrDispatch.setDoc === undefined) {
    throw new DocBackendUnavailableError("herdrDispatch.setDoc is not configured");
  }
  const maxAttempts = params.maxAttempts ?? MAX_DOC_CAS_ATTEMPTS;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const current = await readDocOrNull(params.herdrClient, validName, params.parseDoc);
    const step = params.mutate(current.value);
    if (!step.shouldWrite) {
      return step.result;
    }
    const outcome = await tryWriteDocOnce(params.herdrDispatch, validName, step.nextDoc, current.version);
    if (outcome === "ok") {
      return step.result;
    }
  }
  throw new DocCasConflictError(validName, maxAttempts);
}
