import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllErrorCodeSchema, parseJson } from "@orca-board/contract";
import { onTestFinished } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";

export const GROUP = "wg-42-abc123";
export const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
export const HAN = /\p{Script=Han}/u;

const EnvelopeSchema = z.object({
  error: z.object({
    code: AllErrorCodeSchema,
    params: z.record(z.string(), z.unknown()),
    retryable: z.boolean(),
    aiHint: z.string(),
    message: z.string(),
    detailKey: z.string().optional(),
  }),
});

interface SeenRequest {
  readonly endpoint: string;
  readonly origin: string;
  readonly authorization: string | null;
  /** Parsed JSON body; null when the request had no body. */
  readonly body: unknown;
}

export interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly requests: readonly SeenRequest[];
}

export interface RunCliOptions {
  readonly lang?: "en";
  readonly orcaHome?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Replies keyed by "METHOD /api/path"; any other endpoint answers 404. */
  readonly replies?: Readonly<Record<string, unknown>>;
  readonly networkDown?: boolean;
  /** Runs when a request arrives, before it is answered. */
  readonly onRequest?: () => Promise<void>;
}

export async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-work-groups-cli-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function makeOrcaHome(token: string): Promise<string> {
  const dir = await makeTempDir();
  await mkdir(join(dir, "config"));
  await mkdir(join(dir, "home"));
  await writeFile(join(dir, "config", "owner-credential.json"), `${JSON.stringify({ token })}\n`, { mode: 0o600 });
  return dir;
}

/** Runs the real CLI entry in process, against an in-memory backend and a throwaway home. */
export async function runCli(argv: readonly string[], options: RunCliOptions = {}): Promise<CliRun> {
  const orcaHome = options.orcaHome ?? (await makeOrcaHome(OWNER_TOKEN));
  const homeDir = join(orcaHome, "home");
  const stdout: string[] = [];
  const stderr: string[] = [];
  const requests: SeenRequest[] = [];
  const fetchImpl = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const endpoint = `${request.method} ${url.pathname}`;
    const text = await request.text();
    requests.push({
      endpoint,
      origin: url.origin,
      authorization: request.headers.get("authorization"),
      body: text === "" ? null : parseJson(text, z.unknown()),
    });
    await options.onRequest?.();
    if (options.networkDown === true) throw new TypeError("fetch failed");
    const reply = options.replies?.[endpoint];
    return reply === undefined ? Response.json({ code: "NOT_FOUND" }, { status: 404 }) : Response.json(reply);
  };
  const env = {
    ORCA_HOME: orcaHome,
    HC_SESSION: "orca-work-groups-cli-test",
    ...(options.lang === undefined ? {} : { ORCA_LANG: options.lang }),
    ...options.env,
  };
  const code = await runOrcaCli(argv, createDefaultCliDeps({
    env,
    homeDir,
    realHomeDir: homeDir,
    fetchImpl,
    writeStdout: (text) => { stdout.push(text); },
    writeStderr: (text) => { stderr.push(text); },
  }));
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), requests };
}

export interface CliFailureReport {
  readonly exit: number;
  readonly stdout: string;
  readonly code: string;
  readonly retryable: boolean;
  readonly detailKey: string | undefined;
  readonly field: unknown;
}

/** Reads the unified error envelope from stderr; throws when stderr holds anything else. */
export function failureOf(run: CliRun): CliFailureReport {
  const { error } = parseJson(run.stderr, EnvelopeSchema);
  return {
    exit: run.code,
    stdout: run.stdout,
    code: error.code,
    retryable: error.retryable,
    detailKey: error.detailKey,
    field: error.params["field"],
  };
}

/** What failureOf reports when the CLI itself stops a bad argument. */
export function invalidOption(field: string): CliFailureReport {
  return { exit: 2, stdout: "", code: "INVALID_INPUT", retryable: false, detailKey: "cli.error.invalid_option", field };
}
