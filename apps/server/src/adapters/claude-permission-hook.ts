import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface HookCredentialConfig {
  readonly token: string;
  readonly backendUrl: string;
  readonly contractVersion: string;
  readonly isWorkerRole: boolean;
  readonly waitWindowSeconds?: number;
  readonly disconnectGraceMs?: number;
  readonly retryDelayMs?: number;
}

export interface HookRuntimeDeps {
  readonly readStdin: () => Promise<string>;
  readonly readConfig: () => Promise<HookCredentialConfig | null>;
  readonly writeStdout: (text: string) => void;
  readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now: () => number;
  readonly makeRequestId: () => string;
  readonly signal: AbortSignal;
}

type JsonObject = Readonly<Record<string, unknown>>;
const DEFAULT_WAIT_SECONDS = 25;
const DEFAULT_DISCONNECT_GRACE_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_REREGISTER_ATTEMPTS = 8;
const CANCEL_TIMEOUT_MS = 1_500;
const TERMINAL_HTTP_ERRORS = new Set([400, 401, 403, 426]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readStr(obj: JsonObject, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}
function readNum(obj: JsonObject, key: string): number | undefined {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}
async function decodeJson(raw: string): Promise<unknown> {
  if (raw.trim().length === 0) return null;
  try {
    const parsed: unknown = await new Response(raw).json();
    return parsed;
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function normalizeRulesSuggestion(raw: JsonObject, type: string, dest: string | null, index: number): JsonObject | null {
  const rawRules = Array.isArray(raw["rules"]) ? raw["rules"].filter(isRecord) : [];
  const rules = rawRules.flatMap((r) => {
    const toolName = readStr(r, "toolName");
    if (toolName === null) return [];
    const ruleContent = readStr(r, "ruleContent");
    return [{ toolName, ...(ruleContent !== null ? { ruleContent } : {}) }];
  });
  if (rules.length === 0) return null;
  const behavior = readStr(raw, "behavior");
  const first = rules[0];
  const suffix = dest !== null ? ` (${dest})` : "";
  const label = `Always allow ${first?.toolName ?? "tool"}${first?.ruleContent !== undefined ? `: ${first.ruleContent}` : ""}${suffix}`.slice(0, 300);
  const payload = { type, rules, ...(behavior !== null ? { behavior } : {}), ...(dest !== null ? { destination: dest } : {}) };
  return { index, label, destination: dest, payload };
}

function normalizeSuggestion(raw: unknown, index: number): JsonObject | null {
  if (!isRecord(raw)) return null;
  const type = readStr(raw, "type");
  const dest = readStr(raw, "destination");
  const suffix = dest !== null ? ` (${dest})` : "";
  if (type === "setMode") {
    const mode = readStr(raw, "mode");
    if (mode === null) return null;
    return { index, label: `Set mode: ${mode}${suffix}`, destination: dest, payload: { type, mode, ...(dest !== null ? { destination: dest } : {}) } };
  }
  if (type === "addDirectories" || type === "removeDirectories") {
    const dirs = Array.isArray(raw["directories"]) ? raw["directories"].filter((d): d is string => typeof d === "string" && d.length > 0) : [];
    if (dirs.length === 0) return null;
    return { index, label: `${type}: ${dirs.join(", ")}${suffix}`.slice(0, 300), destination: dest, payload: { type, directories: dirs, ...(dest !== null ? { destination: dest } : {}) } };
  }
  if (type === "addRules" || type === "replaceRules" || type === "removeRules") {
    return normalizeRulesSuggestion(raw, type, dest, index);
  }
  return null;
}

function buildAskUserPayload(questionsRaw: readonly unknown[], isWorkerRole: boolean): JsonObject | null {
  const rawClaudeQuestions: JsonObject[] = [];
  const items: JsonObject[] = [];
  for (const entry of questionsRaw.slice(0, 10)) {
    if (!isRecord(entry)) continue;
    const question = readStr(entry, "question");
    if (question === null) continue;
    rawClaudeQuestions.push(entry);
    const header = readStr(entry, "header");
    const optsRaw = Array.isArray(entry["options"]) ? entry["options"].filter(isRecord) : [];
    const options = optsRaw.flatMap((opt) => {
      const label = readStr(opt, "label");
      if (label === null) return [];
      const description = readStr(opt, "description");
      return [{ label, ...(description !== null ? { description } : {}) }];
    });
    items.push({ question, ...(header !== null ? { header } : {}), multiSelect: entry["multiSelect"] === true, allowFreeText: true, options });
  }
  return items.length > 0 ? { source: "hook", kind: "ask_user", isWorkerRole, askUser: { items }, rawClaudeQuestions } : null;
}

export function buildRegisterPayloadFromHookInput(rawInput: unknown, isWorkerRole: boolean): JsonObject | null {
  if (!isRecord(rawInput)) return null;
  const toolName = readStr(rawInput, "tool_name");
  if (toolName === null) return null;
  const toolInput = isRecord(rawInput["tool_input"]) ? rawInput["tool_input"] : {};
  if (toolName === "AskUserQuestion" && Array.isArray(toolInput["questions"])) {
    return buildAskUserPayload(toolInput["questions"], isWorkerRole);
  }
  const command = readStr(toolInput, "command");
  const summary = readStr(toolInput, "description") ?? readStr(toolInput, "file_path") ?? readStr(toolInput, "url") ?? command;
  const previewRaw = Object.keys(toolInput).length > 0 ? JSON.stringify(toolInput) : "";
  const suggestionsRaw = Array.isArray(rawInput["permission_suggestions"]) ? rawInput["permission_suggestions"] : [];
  const suggestions = suggestionsRaw.flatMap((s, idx) => { const n = normalizeSuggestion(s, idx); return n !== null ? [n] : []; });
  return {
    source: "hook",
    kind: "approval",
    isWorkerRole,
    approval: {
      toolName: toolName.slice(0, 120),
      summary: summary !== null ? summary.slice(0, 1000) : null,
      command: command !== null ? command.slice(0, 8000) : null,
      inputPreview: previewRaw.length > 0 ? previewRaw.slice(0, 8000) : null,
      suggestions,
    },
  };
}

async function postJson(
  deps: HookRuntimeDeps,
  config: HookCredentialConfig,
  path: string,
  body: JsonObject,
  signal: AbortSignal,
): Promise<{ readonly status: number; readonly data: unknown } | { readonly status: 0 }> {
  try {
    const base = config.backendUrl.replace(/\/+$/u, "");
    const res = await deps.fetchImpl(`${base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.token}`,
        "x-orca-contract-version": config.contractVersion,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
    return { status: res.status, data: await decodeJson(await res.text()) };
  } catch (err: unknown) {
    if (err instanceof Error) return { status: 0 };
    throw err;
  }
}

interface LoopState {
  questionId: string | null;
  clientRequestId: string;
  disconnectedSinceMs: number | null;
  reregisterCount: number;
  resolved: boolean;
}

async function handleRetryOrGiveUp(deps: HookRuntimeDeps, state: LoopState, config: HookCredentialConfig): Promise<"continue" | "done"> {
  const nowMs = deps.now();
  state.disconnectedSinceMs ??= nowMs;
  if (nowMs - state.disconnectedSinceMs >= (config.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS)) return "done";
  await deps.sleep(config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS, deps.signal);
  return deps.signal.aborted ? "done" : "continue";
}

async function performRegisterStep(deps: HookRuntimeDeps, config: HookCredentialConfig, payload: JsonObject, state: LoopState): Promise<"continue" | "done"> {
  const reg = await postJson(deps, config, "/questions", { ...payload, clientRequestId: state.clientRequestId }, deps.signal);
  if (reg.status === 200 && isRecord(reg.data) && isRecord(reg.data["question"])) {
    const id = readStr(reg.data["question"], "id");
    if (id !== null) { state.questionId = id; state.disconnectedSinceMs = null; return "continue"; }
  }
  if (TERMINAL_HTTP_ERRORS.has(reg.status)) return "done";
  return handleRetryOrGiveUp(deps, state, config);
}

async function performWaitStep(deps: HookRuntimeDeps, config: HookCredentialConfig, questionId: string, state: LoopState): Promise<"continue" | "done"> {
  const waited = await postJson(
    deps,
    config,
    `/questions/${encodeURIComponent(questionId)}/wait`,
    { timeoutSeconds: config.waitWindowSeconds ?? DEFAULT_WAIT_SECONDS },
    deps.signal,
  );
  if (waited.status === 200 && isRecord(waited.data)) {
    state.disconnectedSinceMs = null;
    const status = readStr(waited.data, "status");
    if (status === "pending") return "continue";
    if (status === "answered" && isRecord(waited.data["claudeHookOutput"])) {
      deps.writeStdout(`${JSON.stringify(waited.data["claudeHookOutput"])}\n`);
    }
    state.resolved = true;
    return "done";
  }
  if (waited.status === 404) {
    state.reregisterCount += 1;
    if (state.reregisterCount > MAX_REREGISTER_ATTEMPTS) return "done";
    state.questionId = null;
    state.clientRequestId = deps.makeRequestId();
    return "continue";
  }
  if (TERMINAL_HTTP_ERRORS.has(waited.status)) return "done";
  return handleRetryOrGiveUp(deps, state, config);
}

const SESSION_END_REASONS = new Set(["prompt_input_exit", "logout", "clear", "resume", "other"]);
const SESSION_END_TIMEOUT_MS = 4_000;

async function reportSessionEndIfMatched(
  deps: HookRuntimeDeps,
  config: HookCredentialConfig,
  rawInput: unknown,
): Promise<boolean> {
  if (!isRecord(rawInput) || rawInput["hook_event_name"] !== "SessionEnd") return false;
  const rawReason = readStr(rawInput, "reason");
  const reason = rawReason !== null && SESSION_END_REASONS.has(rawReason) ? rawReason : "other";
  const ac = new AbortController();
  const timer = setTimeout(() => { ac.abort(); }, SESSION_END_TIMEOUT_MS);
  try {
    await postJson(deps, config, "/watchdog/session-end", { reason }, ac.signal);
  } finally {
    clearTimeout(timer);
  }
  return true;
}

export async function runPermissionHook(deps: HookRuntimeDeps): Promise<void> {
  const config = await deps.readConfig();
  if (config === null) return;
  const rawInput = await decodeJson(await deps.readStdin());
  if (await reportSessionEndIfMatched(deps, config, rawInput)) return;
  const payload = buildRegisterPayloadFromHookInput(rawInput, config.isWorkerRole);
  if (payload === null) return;

  const state: LoopState = { questionId: null, clientRequestId: deps.makeRequestId(), disconnectedSinceMs: null, reregisterCount: 0, resolved: false };
  while (!deps.signal.aborted) {
    const step = state.questionId === null
      ? await performRegisterStep(deps, config, payload, state)
      : await performWaitStep(deps, config, state.questionId, state);
    if (step === "done") break;
  }
  if (!state.resolved && state.questionId !== null) {
    const reason = deps.signal.aborted ? "hook_terminated" : "hook_disconnected";
    const ac = new AbortController();
    const timer = setTimeout(() => { ac.abort(); }, CANCEL_TIMEOUT_MS);
    try {
      await postJson(deps, config, `/questions/${encodeURIComponent(state.questionId)}/cancel`, { reason }, ac.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function readDefaultConfigFromEnv(): Promise<HookCredentialConfig | null> {
  const filePath = process.env["ORCA_HOOK_CREDENTIAL_FILE"];
  if (filePath === undefined || filePath.trim().length === 0) return null;
  let text: string;
  try { text = readFileSync(filePath, "utf8"); } catch (err: unknown) { if (err instanceof Error) return null; throw err; }
  const parsed = await decodeJson(text);
  if (!isRecord(parsed)) return null;
  const token = readStr(parsed, "token");
  const backendUrl = readStr(parsed, "backendUrl");
  const contractVersion = readStr(parsed, "contractVersion");
  if (token === null || backendUrl === null || contractVersion === null) return null;
  const waitWindowSeconds = readNum(parsed, "waitWindowSeconds");
  const disconnectGraceMs = readNum(parsed, "disconnectGraceMs");
  const retryDelayMs = readNum(parsed, "retryDelayMs");
  return {
    token, backendUrl, contractVersion, isWorkerRole: parsed["isWorkerRole"] === true,
    ...(waitWindowSeconds !== undefined ? { waitWindowSeconds } : {}),
    ...(disconnectGraceMs !== undefined ? { disconnectGraceMs } : {}),
    ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
  };
}

function readProcessStdin(): Promise<string> {
  return new Promise((resolveStdin, rejectStdin) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c: Buffer) => { chunks.push(c); });
    process.stdin.once("end", () => { resolveStdin(Buffer.concat(chunks).toString("utf8")); });
    process.stdin.once("error", rejectStdin);
  });
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const onAbort = (): void => { clearTimeout(timer); resolveSleep(); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolveSleep(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isExecutedAsEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined || argv1.length === 0) return false;
  try { return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url)); }
  catch (err: unknown) { if (err instanceof Error) return false; throw err; }
}

if (isExecutedAsEntrypoint()) {
  const ac = new AbortController();
  const onTerm = (): void => { ac.abort(); };
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onTerm);
  process.on("SIGHUP", onTerm);
  runPermissionHook({
    readStdin: readProcessStdin,
    readConfig: readDefaultConfigFromEnv,
    writeStdout: (t) => { process.stdout.write(t); },
    fetchImpl: (u, i) => fetch(u, i),
    sleep: abortableSleep,
    now: () => Date.now(),
    makeRequestId: () => `req:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    signal: ac.signal,
  }).then(
    () => {
      process.exitCode = 0;
    },
    (err: unknown) => {
      process.stderr.write(`orca_permission_hook_error:${err instanceof Error ? err.name : typeof err}\n`);
      process.exitCode = 0;
    },
  );
}
