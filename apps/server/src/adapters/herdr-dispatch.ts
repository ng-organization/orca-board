import { SLASH_COMMAND_NAME_MAX_LENGTH } from "@orca-board/contract";
import { callOnDedicatedConnection } from "./herdr-actions.ts";
import {
  HerdrDispatchDeniedError,
  openHerdrDispatchConnection,
  type HerdrConnection,
  type HerdrConnectionOptions,
} from "./herdr-connection.ts";
import {
  HerdrDocSetResultSchema,
  HerdrFileWriteResultSchema,
  HerdrRemoveResultSchema,
  type HerdrDocSetParams,
  type HerdrDocSetResult,
  type HerdrFileWriteParams,
  type HerdrFileWriteResult,
  type HerdrKillParams,
  type HerdrRemoveParams,
  type HerdrRemoveResult,
} from "./herdr-cross-machine-types.ts";
import {
  HerdrKeysResultSchema,
  HerdrSendResultSchema,
  HerdrTerminalSchema,
  type HerdrKeysParams,
  type HerdrKeysResult,
  type HerdrRunParams,
  type HerdrSendParams,
  type HerdrSendResult,
  type HerdrTerminal,
} from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";

export const SEND_CALL_TIMEOUT_MS = 70_000;
const RUN_CALL_TIMEOUT_MS = 30_000;
const CONTROL_CALL_TIMEOUT_MS = 30_000;
const KEYS_CALL_TIMEOUT_MS = 15_000;

const SAFE_TERMINAL_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  "up",
  "down",
  "enter",
  "space",
]);

export const SLASH_COMMAND_TOKEN_PATTERN = "[A-Za-z0-9_][A-Za-z0-9_.:-]*";
const SLASH_COMMAND_TOKEN_RE = new RegExp(`^${SLASH_COMMAND_TOKEN_PATTERN}$`, "u");
const MAX_SLASH_COMMAND_CLEAR_CHARS = SLASH_COMMAND_NAME_MAX_LENGTH + 2;

export class HerdrUnsafeKeyError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`Unsafe terminal key "${key}" rejected by HerdrDispatchPort allowlist`);
    this.name = "HerdrUnsafeKeyError";
    this.key = key;
  }
}

function normalizeSafeTerminalKeys(keys: readonly string[]): string[] {
  if (keys.length === 0) {
    throw new HerdrUnsafeKeyError("");
  }
  return keys.map((raw) => {
    const trimmed = raw.trim();
    if (trimmed !== raw || trimmed.length === 0) {
      throw new HerdrUnsafeKeyError(raw);
    }
    const normalized = trimmed.toLowerCase();
    if (!SAFE_TERMINAL_KEY_ALLOWLIST.has(normalized)) {
      throw new HerdrUnsafeKeyError(raw);
    }
    return normalized;
  });
}

interface HerdrSlashCommandKeysParams {
  readonly terminal: string;
  readonly command: string;
  readonly trailingSpace?: boolean;
  readonly submit?: boolean;
}

function buildSlashCommandKeys(params: HerdrSlashCommandKeysParams): string[] {
  if (
    params.command.length === 0 ||
    params.command.length > SLASH_COMMAND_NAME_MAX_LENGTH ||
    !SLASH_COMMAND_TOKEN_RE.test(params.command)
  ) {
    throw new HerdrUnsafeKeyError(params.command);
  }
  const keys = ["/"];
  for (let i = 0; i < params.command.length; i += 1) {
    keys.push(params.command.charAt(i));
  }
  if (params.trailingSpace === true) keys.push("space");
  if (params.submit === true) keys.push("enter");
  return keys;
}

function buildBackspaceKeys(count: number): string[] {
  if (!Number.isInteger(count) || count < 1 || count > MAX_SLASH_COMMAND_CLEAR_CHARS) {
    throw new HerdrUnsafeKeyError(`backspace x${String(count)}`);
  }
  return Array.from({ length: count }, () => "backspace");
}

const ENVELOPE_TAG_START_RE = /<(?=\/?hc(?:[\s>]|$))/giu;

/**
 * Wraps product-authored text the way `hc send` marks relayed messages, so the owner-quote check never collects it.
 * Envelope tags inside the text get their `<` escaped; otherwise they would pair with, or swallow, the closing tag.
 */
function wrapProductText(text: string): string {
  return `<hc from="orca-board">${text.replace(ENVELOPE_TAG_START_RE, "&lt;")}</hc>`;
}

export interface HerdrDispatchPort {
  sendToTerminal(params: HerdrSendParams): Promise<HerdrSendResult>;
  runTerminal(params: HerdrRunParams): Promise<HerdrTerminal>;
  getTerminal?(params: { readonly terminal: string }): Promise<HerdrTerminal>;
  killTerminal?(params: HerdrKillParams): Promise<HerdrTerminal>;
  removeTerminal?(params: HerdrRemoveParams): Promise<HerdrRemoveResult>;
  setDoc?(params: HerdrDocSetParams): Promise<HerdrDocSetResult>;
  writeFile?(params: HerdrFileWriteParams): Promise<HerdrFileWriteResult>;
  sendTerminalKeys?(params: HerdrKeysParams): Promise<HerdrKeysResult>;
  typeSlashCommand?(params: HerdrSlashCommandKeysParams): Promise<HerdrKeysResult>;
  clearTypedSlashCommand?(params: { readonly terminal: string; readonly count: number }): Promise<HerdrKeysResult>;
}

export interface HerdrDispatchOptions {
  readonly bin: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger: ServerLogger;
  readonly openConnection?: (opts: HerdrConnectionOptions) => HerdrConnection;
}

class HerdrDispatchImpl implements HerdrDispatchPort {
  private readonly options: HerdrDispatchOptions;
  private readonly openConn: (opts: HerdrConnectionOptions) => HerdrConnection;

  constructor(options: HerdrDispatchOptions) {
    this.options = options;
    this.openConn = options.openConnection ?? openHerdrDispatchConnection;
  }

  private openLabeledConnection(label: string): HerdrConnection {
    return this.openConn({
      bin: this.options.bin,
      label,
      ...(this.options.env !== undefined ? { env: this.options.env } : {}),
      logger: this.options.logger,
    });
  }

  sendToTerminal(params: HerdrSendParams): Promise<HerdrSendResult> {
    return callOnDedicatedConnection(
      (label) => this.openLabeledConnection(label),
      "send",
      "terminal.send",
      {
        terminal: params.terminal,
        text: params.source === "owner" ? params.text : wrapProductText(params.text),
        ...(params.ifStatus !== undefined ? { if: params.ifStatus } : {}),
      },
      HerdrSendResultSchema,
      SEND_CALL_TIMEOUT_MS,
    );
  }

  private callValidatedKeys(terminal: string, build: () => readonly string[]): Promise<HerdrKeysResult> {
    let keys: readonly string[];
    try {
      keys = build();
    } catch (err: unknown) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return callOnDedicatedConnection(
      (label) => this.openLabeledConnection(label),
      "keys",
      "terminal.keys",
      { terminal, keys },
      HerdrKeysResultSchema,
      KEYS_CALL_TIMEOUT_MS,
    );
  }

  sendTerminalKeys(params: HerdrKeysParams): Promise<HerdrKeysResult> {
    return this.callValidatedKeys(params.terminal, () => normalizeSafeTerminalKeys(params.keys));
  }

  typeSlashCommand(params: HerdrSlashCommandKeysParams): Promise<HerdrKeysResult> {
    return this.callValidatedKeys(params.terminal, () => buildSlashCommandKeys(params));
  }

  clearTypedSlashCommand(params: { readonly terminal: string; readonly count: number }): Promise<HerdrKeysResult> {
    return this.callValidatedKeys(params.terminal, () => buildBackspaceKeys(params.count));
  }

  runTerminal(params: HerdrRunParams): Promise<HerdrTerminal> {
    if (params.on !== undefined && params.caller !== undefined && params.parent !== undefined) {
      return Promise.reject(
        new Error(
          "herdr terminal.run cannot pass both caller and parent when running remotely (on is set)",
        ),
      );
    }
    return callOnDedicatedConnection(
      (label) => this.openLabeledConnection(label),
      "run",
      "terminal.run",
      {
        argv: [...params.argv],
        ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
        ...(params.on !== undefined ? { on: params.on } : {}),
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.labels !== undefined ? { labels: { ...params.labels } } : {}),
        ...(params.env !== undefined ? { env: { ...params.env } } : {}),
        ...(params.caller !== undefined ? { caller: params.caller } : {}),
        ...(params.parent !== undefined ? { parent: params.parent } : {}),
        ...(params.keep !== undefined ? { keep: params.keep } : {}),
        ...(params.noParent !== undefined ? { no_parent: params.noParent } : {}),
        ...(params.outliveParent !== undefined
          ? { outlive_parent: params.outliveParent }
          : {}),
        ...(params.noNotify !== undefined ? { no_notify: params.noNotify } : {}),
      },
      HerdrTerminalSchema,
      RUN_CALL_TIMEOUT_MS,
    );
  }

  getTerminal(): Promise<HerdrTerminal> {
    throw new Error("not implemented");
  }

  killTerminal(params: HerdrKillParams): Promise<HerdrTerminal> {
    return callOnDedicatedConnection(
      (label) => this.openLabeledConnection(label),
      "kill",
      "terminal.kill",
      { terminal: params.terminal },
      HerdrTerminalSchema,
      CONTROL_CALL_TIMEOUT_MS,
    );
  }

  removeTerminal(params: HerdrRemoveParams): Promise<HerdrRemoveResult> {
    return callOnDedicatedConnection(
      (label) => this.openLabeledConnection(label),
      "rm",
      "terminal.rm",
      { terminal: params.terminal },
      HerdrRemoveResultSchema,
      CONTROL_CALL_TIMEOUT_MS,
    );
  }

  setDoc(params: HerdrDocSetParams): Promise<HerdrDocSetResult> {
    return callOnDedicatedConnection(
      (label) => this.openLabeledConnection(label),
      "doc-set",
      "doc.set",
      {
        name: params.name,
        value: params.value,
        version: params.version,
        ...(params.on !== undefined ? { on: params.on } : {}),
      },
      HerdrDocSetResultSchema,
      CONTROL_CALL_TIMEOUT_MS,
    );
  }

  writeFile(params: HerdrFileWriteParams): Promise<HerdrFileWriteResult> {
    return callOnDedicatedConnection(
      (label) => this.openLabeledConnection(label),
      "file-write",
      "file.write",
      {
        path: params.path,
        data: params.dataBase64,
        ...(params.on !== undefined ? { on: params.on } : {}),
        ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
      },
      HerdrFileWriteResultSchema,
      CONTROL_CALL_TIMEOUT_MS,
    );
  }
}

export function createHerdrDispatch(
  options: HerdrDispatchOptions,
): HerdrDispatchPort {
  return new HerdrDispatchImpl(options);
}

export function createDeniedHerdrDispatch(
  reason = "herdr dispatch port is disabled",
): HerdrDispatchPort {
  return {
    sendToTerminal(): Promise<HerdrSendResult> {
      return Promise.reject(new HerdrDispatchDeniedError("terminal.send", reason));
    },
    runTerminal(): Promise<HerdrTerminal> {
      return Promise.reject(new HerdrDispatchDeniedError("terminal.run", reason));
    },
    killTerminal(): Promise<HerdrTerminal> {
      return Promise.reject(new HerdrDispatchDeniedError("terminal.kill", reason));
    },
    removeTerminal(): Promise<HerdrRemoveResult> {
      return Promise.reject(new HerdrDispatchDeniedError("terminal.rm", reason));
    },
    setDoc(): Promise<HerdrDocSetResult> {
      return Promise.reject(new HerdrDispatchDeniedError("doc.set", reason));
    },
    writeFile(): Promise<HerdrFileWriteResult> {
      return Promise.reject(new HerdrDispatchDeniedError("file.write", reason));
    },
    sendTerminalKeys(): Promise<HerdrKeysResult> {
      return Promise.reject(new HerdrDispatchDeniedError("terminal.keys", reason));
    },
    typeSlashCommand(): Promise<HerdrKeysResult> {
      return Promise.reject(new HerdrDispatchDeniedError("terminal.keys", reason));
    },
    clearTypedSlashCommand(): Promise<HerdrKeysResult> {
      return Promise.reject(new HerdrDispatchDeniedError("terminal.keys", reason));
    },
  };
}
