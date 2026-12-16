import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { implement } from "@orpc/server";
import { contract, parseJson } from "@orca-board/contract";
import { enMessages, zhCnMessages, type MessageValue } from "@orca-board/i18n";
import { expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS } from "../shared/messages.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import type { BrowserOpener } from "./open-command.ts";

const OWNER_CRED_JSON = JSON.stringify({
  token: "owner_token_0123456789abcdef0123456789abcdef",
});
const ONE_TIME_CODE = "one_time_code_0123456789abcdef";
const EXPIRES_AT = "2026-12-08T12:03:00Z";
const TTL_SECONDS = 180;
const CONFIGURED_PORT = 48210;
const LOOPBACK_ORIGIN = `http://127.0.0.1:${String(CONFIGURED_PORT)}`;
const PLACEHOLDER_REGEX = /\{[A-Za-z][A-Za-z0-9_]*\}/gu;

const BASE_OPEN_OUTPUT_KEYS = new Set([
  "url",
  "expiresAt",
  "ttlSeconds",
  "opened",
  "warningKey",
]);

const OpenOutputSchema = z.looseObject({
  url: z.string(),
  expiresAt: z.string(),
  ttlSeconds: z.number().int(),
  opened: z.boolean(),
  warningKey: z.string().optional(),
});

type ParsedOpenOutput = z.infer<typeof OpenOutputSchema>;

interface OpenRunOptions {
  readonly argv?: readonly string[];
  readonly boardUrl: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openBrowser?: BrowserOpener;
}

interface OpenRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: ParsedOpenOutput;
  readonly openedUrls: readonly string[];
}

function createPairingFetch(boardUrl: string | null) {
  const base = implement(contract);
  const handler = new OpenAPIHandler({
    pairing: {
      create: base.pairing.create.handler(() => ({
        code: ONE_TIME_CODE,
        shortCode: "AB23CD45",
        expiresAt: EXPIRES_AT,
        ttlSeconds: TTL_SECONDS,
        boardUrl,
      })),
    },
  });
  return async (request: Request): Promise<Response> => {
    const handled = await handler.handle(request, { prefix: "/api" });
    return handled.matched ? handled.response : new Response("Not Found", { status: 404 });
  };
}

async function runOpenCli(options: OpenRunOptions): Promise<OpenRunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const openedUrls: string[] = [];
  const openBrowser: BrowserOpener = async (url) => {
    openedUrls.push(url);
    if (options.openBrowser !== undefined) {
      return options.openBrowser(url);
    }
    return { opened: true };
  };
  const exitCode = await runOrcaCli(
    options.argv ?? ["open"],
    createDefaultCliDeps({
      env: {
        ORCA_HOME: "/tmp/orca-open-658-unit",
        ORCA_PORT: String(CONFIGURED_PORT),
        ORCA_LANG: "zh-CN",
        ...options.env,
      },
      homeDir: "/tmp/orca-open-658-home",
      realHomeDir: "/tmp/orca-open-658-home",
      writeStdout: (chunk) => {
        stdout.push(chunk);
      },
      writeStderr: (chunk) => {
        stderr.push(chunk);
      },
      readFileOutcome: (filePath) =>
        filePath.endsWith("owner-credential.json")
          ? Promise.resolve({ ok: true, text: OWNER_CRED_JSON })
          : Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
      fetchImpl: createPairingFetch(options.boardUrl),
      openBrowser,
    }),
  );
  const rawStdout = stdout.join("");
  return {
    exitCode,
    stdout: rawStdout,
    stderr: stderr.join(""),
    output: parseJson(rawStdout, OpenOutputSchema),
    openedUrls,
  };
}

function collectExtraStrings(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectExtraStrings(item));
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value).flatMap((item) => collectExtraStrings(item));
  }
  return [];
}

function collectFallbackCandidates(output: ParsedOpenOutput): string[] {
  return Object.entries(output)
    .filter(([key]) => !BASE_OPEN_OUTPUT_KEYS.has(key))
    .flatMap(([, val]) => collectExtraStrings(val));
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function matchesI18nTemplate(candidate: string, template: string): boolean {
  if (!template.includes("{")) {
    return candidate === template;
  }
  const literalParts = template.split(PLACEHOLDER_REGEX);
  const hasMeaningfulLiteral = literalParts.some((part) => part.trim().length > 0);
  if (!hasMeaningfulLiteral) {
    return false;
  }
  const pattern = `^${literalParts.map(escapeRegExp).join(".+")}$`;
  return new RegExp(pattern, "su").test(candidate);
}

interface MatchedI18nEntry {
  readonly key: string;
  readonly text: string;
}

function findMatchingI18nEntries(
  candidates: readonly string[],
  dictionary: Readonly<Record<string, MessageValue>>,
): MatchedI18nEntry[] {
  const matches: MatchedI18nEntry[] = [];
  for (const candidate of candidates) {
    for (const [key, entry] of Object.entries(dictionary)) {
      if (typeof entry === "string" && matchesI18nTemplate(candidate, entry)) {
        matches.push({ key, text: candidate });
      }
    }
  }
  return matches;
}

function expectNoFallbackNotice(output: ParsedOpenOutput): void {
  const candidates = collectFallbackCandidates(output);
  expect(findMatchingI18nEntries(candidates, zhCnMessages)).toEqual([]);
  expect(findMatchingI18nEntries(candidates, enMessages)).toEqual([]);
}

it("AC1 (#658): uses backend boardUrl (default HTTPS 443) when --url and ORCA_URL are unset", async () => {
  const boardUrl = "https://m1.tailnet.example";
  const expectedUrl = `${boardUrl}/#code=${ONE_TIME_CODE}`;
  const result = await runOpenCli({ boardUrl, env: { ORCA_LANG: "zh-CN" } });

  expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(result.stderr).toBe("");
  expect(result.openedUrls).toEqual([expectedUrl]);
  expect(result.output.url).toBe(expectedUrl);
  expect(result.output.expiresAt).toBe(EXPIRES_AT);
  expect(result.output.ttlSeconds).toBe(TTL_SECONDS);
  expect(result.output.opened).toBe(true);
  expectNoFallbackNotice(result.output);
});

it("AC1 (#658): uses backend boardUrl with custom HTTPS port when --url and ORCA_URL are unset", async () => {
  const boardUrl = "https://m1.tailnet.example:8443";
  const expectedUrl = `${boardUrl}/#code=${ONE_TIME_CODE}`;
  const result = await runOpenCli({ boardUrl, env: { ORCA_LANG: "en" } });

  expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(result.stderr).toBe("");
  expect(result.openedUrls).toEqual([expectedUrl]);
  expect(result.output.url).toBe(expectedUrl);
  expect(result.output.expiresAt).toBe(EXPIRES_AT);
  expect(result.output.ttlSeconds).toBe(TTL_SECONDS);
  expect(result.output.opened).toBe(true);
  expectNoFallbackNotice(result.output);
});

it("AC2 (#658): falls back to 127.0.0.1 with localized i18n explanation in stdout JSON and empty stderr when boardUrl is null", async () => {
  const expectedUrl = `${LOOPBACK_ORIGIN}/#code=${ONE_TIME_CODE}`;
  const zhRun = await runOpenCli({ boardUrl: null, env: { ORCA_LANG: "zh-CN" } });
  const enRun = await runOpenCli({ boardUrl: null, env: { ORCA_LANG: "en" } });

  for (const run of [zhRun, enRun]) {
    expect(run.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(run.stderr).toBe("");
    expect(run.openedUrls).toEqual([expectedUrl]);
    expect(run.output.url).toBe(expectedUrl);
    expect(run.output.expiresAt).toBe(EXPIRES_AT);
    expect(run.output.ttlSeconds).toBe(TTL_SECONDS);
    expect(run.output.opened).toBe(true);
  }

  const zhMatches = findMatchingI18nEntries(collectFallbackCandidates(zhRun.output), zhCnMessages);
  const enMatches = findMatchingI18nEntries(collectFallbackCandidates(enRun.output), enMessages);
  const sharedLocalizedPairs = zhMatches.flatMap((zh) =>
    enMatches
      .filter((en) => en.key === zh.key && en.text !== zh.text)
      .map((en) => ({ key: zh.key, zh: zh.text, en: en.text })),
  );

  expect(sharedLocalizedPairs.length).toBeGreaterThan(0);
});

it("AC3 (#658): prefers explicit --url (subcommand and global) over backend boardUrl without fallback notice", async () => {
  const cases: ReadonlyArray<{ readonly argv: readonly string[]; readonly expectedOrigin: string }> = [
    {
      argv: ["open", "--url", "http://127.0.0.1:49100"],
      expectedOrigin: "http://127.0.0.1:49100",
    },
    {
      argv: ["--url", "https://custom.tailnet.example:9443", "open"],
      expectedOrigin: "https://custom.tailnet.example:9443",
    },
  ];

  for (const testCase of cases) {
    const expectedUrl = `${testCase.expectedOrigin}/#code=${ONE_TIME_CODE}`;
    const result = await runOpenCli({
      argv: testCase.argv,
      boardUrl: "https://m1.tailnet.example",
      env: { ORCA_LANG: "zh-CN" },
    });

    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(result.stderr).toBe("");
    expect(result.openedUrls).toEqual([expectedUrl]);
    expect(result.output.url).toBe(expectedUrl);
    expectNoFallbackNotice(result.output);
  }
});

it("AC3 (#658): prefers ORCA_URL over backend boardUrl and omits fallback notice for explicit URLs when boardUrl is null", async () => {
  const envWithBoardUrl = await runOpenCli({
    boardUrl: "https://m1.tailnet.example",
    env: { ORCA_URL: "http://127.0.0.1:49200", ORCA_LANG: "zh-CN" },
  });
  expect(envWithBoardUrl.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(envWithBoardUrl.stderr).toBe("");
  expect(envWithBoardUrl.openedUrls).toEqual([`http://127.0.0.1:49200/#code=${ONE_TIME_CODE}`]);
  expect(envWithBoardUrl.output.url).toBe(`http://127.0.0.1:49200/#code=${ONE_TIME_CODE}`);
  expectNoFallbackNotice(envWithBoardUrl.output);

  const envWithNullBoardUrl = await runOpenCli({
    boardUrl: null,
    env: { ORCA_URL: "http://127.0.0.1:49200", ORCA_LANG: "zh-CN" },
  });
  expect(envWithNullBoardUrl.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(envWithNullBoardUrl.stderr).toBe("");
  expect(envWithNullBoardUrl.openedUrls).toEqual([`http://127.0.0.1:49200/#code=${ONE_TIME_CODE}`]);
  expectNoFallbackNotice(envWithNullBoardUrl.output);

  const flagWithNullBoardUrl = await runOpenCli({
    argv: ["open", "--url", "http://127.0.0.1:49300"],
    boardUrl: null,
    env: { ORCA_LANG: "en" },
  });
  expect(flagWithNullBoardUrl.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(flagWithNullBoardUrl.stderr).toBe("");
  expect(flagWithNullBoardUrl.openedUrls).toEqual([`http://127.0.0.1:49300/#code=${ONE_TIME_CODE}`]);
  expectNoFallbackNotice(flagWithNullBoardUrl.output);
});

it("AC4 (#658): invokes injected openBrowser stub with resolved boardUrl without launching a real browser", async () => {
  const boardUrl = "https://m1.tailnet.example";
  const expectedUrl = `${boardUrl}/#code=${ONE_TIME_CODE}`;
  const result = await runOpenCli({
    boardUrl,
    openBrowser: () => Promise.resolve({ opened: false, reason: "stubbed_browser_unavailable" }),
  });

  expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(result.stderr).toBe("");
  expect(result.openedUrls).toEqual([expectedUrl]);
  expect(result.output.url).toBe(expectedUrl);
  expect(result.output.opened).toBe(false);
  expect(result.output.warningKey).toBe(CLI_DETAIL_I18N_KEYS.BROWSER_OPEN_FAILED);
  expectNoFallbackNotice(result.output);
});
