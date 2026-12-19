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
  HerdrSendResultSchema,
  HerdrTerminalSchema,
  type HerdrRunParams,
  type HerdrSendParams,
  type HerdrSendResult,
  type HerdrTerminal,
} from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";

const SEND_CALL_TIMEOUT_MS = 70_000;
const RUN_CALL_TIMEOUT_MS = 30_000;
const CONTROL_CALL_TIMEOUT_MS = 30_000;

export interface HerdrDispatchPort {
  sendToTerminal(params: HerdrSendParams): Promise<HerdrSendResult>;
  runTerminal(params: HerdrRunParams): Promise<HerdrTerminal>;
  killTerminal?(params: HerdrKillParams): Promise<HerdrTerminal>;
  removeTerminal?(params: HerdrRemoveParams): Promise<HerdrRemoveResult>;
  setDoc?(params: HerdrDocSetParams): Promise<HerdrDocSetResult>;
  writeFile?(params: HerdrFileWriteParams): Promise<HerdrFileWriteResult>;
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
        text: params.text,
        ...(params.ifStatus !== undefined ? { if: params.ifStatus } : {}),
      },
      HerdrSendResultSchema,
      SEND_CALL_TIMEOUT_MS,
    );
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
  };
}
