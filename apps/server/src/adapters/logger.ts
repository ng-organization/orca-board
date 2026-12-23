import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  createDefaultSanitizerContext,
  sanitizeLogFields,
  sanitizeLogString,
  type RemoteMachineSanitizerEntry,
  type SanitizerContext,
} from "./log-sanitizer.ts";

type LogCategory = "operation" | "usage" | "diagnostic";

export interface ServerLogger {
  operation(action: string, fields?: Readonly<Record<string, unknown>>): void;
  usage(metric: string, counts: Readonly<Record<string, number>>): void;
  debug(event: string, fields?: Readonly<Record<string, unknown>>): void;
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
  registerRemoteMachines(entries: readonly RemoteMachineSanitizerEntry[]): void;
  sanitizeText?(raw: string): string;
  getSanitizerContext?(): SanitizerContext;
  getDroppedCount(): number;
}

type RotatingLineWriter = (
  filePath: string,
  line: string,
  maxFileBytes: number,
  maxFiles: number,
) => void;

export interface FileLoggerOptions {
  readonly logDir: string;
  readonly maxDiagnosticFileBytes: number;
  readonly maxDiagnosticFiles: number;
  readonly maxOperationFileBytes: number;
  readonly maxOperationFiles: number;
  readonly maxUsageFileBytes: number;
  readonly maxUsageFiles: number;
  readonly ringBufferSize: number;
  readonly sanitizerContext?: SanitizerContext;
  readonly now?: () => Date;
  readonly writeLine?: RotatingLineWriter;
}

interface WriteOutcome {
  readonly ok: boolean;
  readonly errorCode: string | null;
}

function rotateFilesIfNeeded(
  filePath: string,
  incomingBytes: number,
  maxFileBytes: number,
  maxFiles: number,
): void {
  if (!existsSync(filePath)) {
    return;
  }
  if (statSync(filePath).size + incomingBytes <= maxFileBytes) {
    return;
  }
  if (maxFiles <= 1) {
    unlinkSync(filePath);
    return;
  }
  const oldestPath = `${filePath}.${String(maxFiles - 1)}`;
  if (existsSync(oldestPath)) {
    unlinkSync(oldestPath);
  }
  for (let idx = maxFiles - 2; idx >= 1; idx -= 1) {
    const src = `${filePath}.${String(idx)}`;
    const dst = `${filePath}.${String(idx + 1)}`;
    if (existsSync(src)) {
      renameSync(src, dst);
    }
  }
  renameSync(filePath, `${filePath}.1`);
}

function defaultWriteRotatingLine(
  filePath: string,
  line: string,
  maxFileBytes: number,
  maxFiles: number,
): void {
  rotateFilesIfNeeded(filePath, Buffer.byteLength(line, "utf8"), maxFileBytes, maxFiles);
  appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
  chmodSync(filePath, 0o600);
}

function extractErrorCode(err: unknown): string {
  if (err instanceof Error && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "WRITE_FAILED";
}

function tryWriteLine(
  writer: RotatingLineWriter,
  filePath: string,
  line: string,
  maxFileBytes: number,
  maxFiles: number,
): WriteOutcome {
  try {
    writer(filePath, line, maxFileBytes, maxFiles);
    return { ok: true, errorCode: null };
  } catch (err: unknown) {
    return { ok: false, errorCode: extractErrorCode(err) };
  }
}

function tryEnsureLogDir(logDir: string): WriteOutcome {
  try {
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    chmodSync(logDir, 0o700);
    return { ok: true, errorCode: null };
  } catch (err: unknown) {
    return { ok: false, errorCode: extractErrorCode(err) };
  }
}

class FileServerLogger implements ServerLogger {
  private sanitizer: SanitizerContext;
  private readonly now: () => Date;
  private readonly writer: RotatingLineWriter;
  private readonly options: FileLoggerOptions;
  private readonly diagnosticPath: string;
  private readonly operationPath: string;
  private readonly usagePath: string;
  private readonly ringBuffer: string[] = [];
  private droppedCount = 0;

  constructor(options: FileLoggerOptions) {
    this.options = options;
    this.sanitizer = options.sanitizerContext ?? createDefaultSanitizerContext();
    this.now = options.now ?? (() => new Date());
    this.writer = options.writeLine ?? defaultWriteRotatingLine;
    this.diagnosticPath = join(options.logDir, "diagnostic.jsonl");
    this.operationPath = join(options.logDir, "operation.jsonl");
    this.usagePath = join(options.logDir, "usage.jsonl");
    const dirOutcome = tryEnsureLogDir(options.logDir);
    if (!dirOutcome.ok) {
      this.droppedCount += 1;
    }
  }

  private serializeEntry(
    category: LogCategory,
    level: string,
    event: string,
    fields?: Readonly<Record<string, unknown>>,
  ): string {
    const cleanEvent = sanitizeLogString(event, this.sanitizer);
    const cleanFields =
      fields !== undefined ? sanitizeLogFields(fields, this.sanitizer) : undefined;
    const record: Record<string, unknown> = {
      ts: this.now().toISOString(),
      category,
      level,
      event: cleanEvent,
      ...(cleanFields !== undefined && Object.keys(cleanFields).length > 0
        ? { fields: cleanFields }
        : {}),
    };
    return `${JSON.stringify(record)}\n`;
  }

  private persistLine(
    filePath: string,
    line: string,
    maxFileBytes: number,
    maxFiles: number,
  ): void {
    const outcome = tryWriteLine(this.writer, filePath, line, maxFileBytes, maxFiles);
    if (!outcome.ok) {
      this.droppedCount += 1;
    }
  }

  private flushRing(): void {
    while (this.ringBuffer.length > 0) {
      const buffered = this.ringBuffer.shift();
      if (buffered !== undefined) {
        this.persistLine(
          this.diagnosticPath,
          buffered,
          this.options.maxDiagnosticFileBytes,
          this.options.maxDiagnosticFiles,
        );
      }
    }
  }

  operation(action: string, fields?: Readonly<Record<string, unknown>>): void {
    const line = this.serializeEntry("operation", "info", action, fields);
    this.persistLine(
      this.operationPath,
      line,
      this.options.maxOperationFileBytes,
      this.options.maxOperationFiles,
    );
  }

  usage(metric: string, counts: Readonly<Record<string, number>>): void {
    const line = this.serializeEntry("usage", "info", metric, counts);
    this.persistLine(
      this.usagePath,
      line,
      this.options.maxUsageFileBytes,
      this.options.maxUsageFiles,
    );
  }

  debug(event: string, fields?: Readonly<Record<string, unknown>>): void {
    const line = this.serializeEntry("diagnostic", "debug", event, fields);
    this.ringBuffer.push(line);
    if (this.ringBuffer.length > this.options.ringBufferSize) {
      this.ringBuffer.shift();
    }
  }

  info(event: string, fields?: Readonly<Record<string, unknown>>): void {
    const line = this.serializeEntry("diagnostic", "info", event, fields);
    this.persistLine(
      this.diagnosticPath,
      line,
      this.options.maxDiagnosticFileBytes,
      this.options.maxDiagnosticFiles,
    );
  }

  warn(event: string, fields?: Readonly<Record<string, unknown>>): void {
    this.flushRing();
    const line = this.serializeEntry("diagnostic", "warn", event, fields);
    this.persistLine(
      this.diagnosticPath,
      line,
      this.options.maxDiagnosticFileBytes,
      this.options.maxDiagnosticFiles,
    );
  }

  error(event: string, fields?: Readonly<Record<string, unknown>>): void {
    this.flushRing();
    const line = this.serializeEntry("diagnostic", "error", event, fields);
    this.persistLine(
      this.diagnosticPath,
      line,
      this.options.maxDiagnosticFileBytes,
      this.options.maxDiagnosticFiles,
    );
  }

  registerRemoteMachines(entries: readonly RemoteMachineSanitizerEntry[]): void {
    this.sanitizer = {
      ...this.sanitizer,
      remoteMachines: [...entries],
    };
  }

  getSanitizerContext(): SanitizerContext {
    return this.sanitizer;
  }

  sanitizeText(raw: string): string {
    return sanitizeLogString(raw, this.sanitizer);
  }

  getDroppedCount(): number {
    return this.droppedCount;
  }
}

export function createFileLogger(options: FileLoggerOptions): ServerLogger {
  return new FileServerLogger(options);
}

export function createNoopLogger(): ServerLogger {
  return {
    operation(): void {
      // No-op logger for unit tests that do not inspect log files.
    },
    usage(): void {
      // No-op logger for unit tests that do not inspect log files.
    },
    debug(): void {
      // No-op logger for unit tests that do not inspect log files.
    },
    info(): void {
      // No-op logger for unit tests that do not inspect log files.
    },
    warn(): void {
      // No-op logger for unit tests that do not inspect log files.
    },
    error(): void {
      // No-op logger for unit tests that do not inspect log files.
    },
    registerRemoteMachines(): void {
      // No-op logger for unit tests that do not inspect log files.
    },
    getDroppedCount(): number {
      return 0;
    },
  };
}
