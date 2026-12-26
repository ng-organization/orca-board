import { z } from "zod";
import type {
  HerdrDocGetParams,
  HerdrDocGetResult,
  HerdrFileReadParams,
  HerdrFileReadResult,
  HerdrWaitParams,
  HerdrWaitResult,
} from "./herdr-cross-machine-types.ts";

const HerdrStatusSchema = z.object({
  state: z.enum(["idle", "working", "done", "blocked", "error"]),
  app: z.string().optional(),
  kind: z.string().nullable().optional(),
  msg: z.string().optional(),
  title: z.string().optional(),
  progress: z.number().int().min(0).max(100).nullable().optional(),
});
export type HerdrStatus = z.infer<typeof HerdrStatusSchema>;

export const HerdrForegroundSchema = z.object({
  pid: z.number().int(),
  name: z.string(),
  argv: z.array(z.string()),
  cwd: z.string(),
});

const HerdrCoreInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
});
export type HerdrCoreInfo = z.infer<typeof HerdrCoreInfoSchema>;

export const HerdrHelloResultSchema = z.object({
  core: HerdrCoreInfoSchema,
});

export const HerdrTerminalSchema = z.object({
  address: z.string().min(1),
  name: z.string().nullable().optional(),
  parent: z.string().nullable().default(null),
  labels: z.record(z.string(), z.string()).default({}),
  argv: z.array(z.string()).default([]),
  cwd: z.string(),
  state: z.enum(["live", "finished"]),
  created_ms: z.number().int().nonnegative(),
  finished_ms: z.number().int().nonnegative().nullable().optional(),
  exit_code: z.number().int().nullable().optional(),
  signal: z.number().int().nullable().optional(),
  reason: z.string().nullable().optional(),
  pid: z.number().int().nullable().optional(),
  template: z.string().nullable().optional(),
  title: z.string().default(""),
  cols: z.number().int().min(1).max(65535).optional(),
  rows: z.number().int().min(1).max(65535).optional(),
  turn: z.number().int().nonnegative().default(0),
  reported: z.boolean().default(false),
  status: HerdrStatusSchema.nullable().optional(),
  status_ms: z.number().int().nonnegative().nullable().optional(),
  records: z.record(z.string(), HerdrStatusSchema).optional(),
  foreground: HerdrForegroundSchema.nullable().optional(),
});
export type HerdrTerminal = z.infer<typeof HerdrTerminalSchema>;

const HerdrMachineStateSchema = z.enum([
  "connecting",
  "connected",
  "needs_login",
  "unreachable",
]);
export type HerdrMachineState = z.infer<typeof HerdrMachineStateSchema>;

const HerdrMachineViewSchema = z.object({
  name: z.string().min(1),
  target: z.string(),
  id: z.string().min(1),
  host: z.string(),
  session: z.string().nullable().optional(),
  version: z.string(),
  state: HerdrMachineStateSchema,
  since_ms: z.number().int().nonnegative().nullable().optional(),
  why: z.string().nullable().optional(),
});
export type HerdrMachineView = z.infer<typeof HerdrMachineViewSchema>;

export const HerdrListResultSchema = z.object({
  terminals: z.array(HerdrTerminalSchema),
  hidden_finished: z.number().int().nonnegative(),
  machines: z.array(HerdrMachineViewSchema),
});
export type HerdrListResult = z.infer<typeof HerdrListResultSchema>;

export const HerdrMachineListResultSchema = z.object({
  machines: z.array(HerdrMachineViewSchema),
});

export const HerdrSubscribeResultSchema = z.object({
  seq: z.number().int().nonnegative(),
  terminals: z.array(HerdrTerminalSchema),
  channel: z.number().int().nonnegative().nullable().optional(),
});

export interface HerdrExecResult {
  readonly code?: number | null | undefined;
  readonly signal?: number | null | undefined;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly truncated: boolean;
  readonly timed_out: boolean;
  readonly ms: number;
}

export const HerdrReadResultSchema = z.object({
  text: z.string(),
  complete: z.boolean(),
  how: z.string(),
  why: z.string().nullable().optional(),
});
export type HerdrReadResult = z.infer<typeof HerdrReadResultSchema>;

export const HerdrSendResultSchema = z.object({
  started: z.boolean().nullable().optional(),
  status: z.string().nullable().optional(),
  turn: z.number().int().nonnegative(),
});
export type HerdrSendResult = z.infer<typeof HerdrSendResultSchema>;

export const HerdrKeysResultSchema = z.object({
  status: z.string().nullable().optional(),
  turn: z.number().int().nonnegative().nullable().optional(),
});
export type HerdrKeysResult = z.infer<typeof HerdrKeysResultSchema>;

export const HerdrPutResultSchema = z.object({
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
});
export type HerdrPutResult = z.infer<typeof HerdrPutResultSchema>;

export const HerdrInterruptResultSchema = z.object({
  outcome: z.string().min(1),
  key: z.string().min(1),
});
export type HerdrInterruptResult = z.infer<typeof HerdrInterruptResultSchema>;

export const HerdrEventNotificationParamsSchema = z.object({
  seq: z.number().int().nonnegative(),
  type: z.string().min(1),
  terminal: z.string().min(1).nullable().optional(),
  machine: z.string().min(1).nullable().optional(),
  data: z.unknown(),
});

export const HerdrHeartbeatNotificationParamsSchema = z.object({
  seq: z.number().int().nonnegative(),
});

export const HerdrMissedNotificationParamsSchema = z.object({
  seq: z.number().int().nonnegative(),
  terminals: z.array(HerdrTerminalSchema),
});

export const HerdrStatusEventDataSchema = z.object({
  status: HerdrStatusSchema.nullable().optional(),
  records: z.record(z.string(), HerdrStatusSchema).optional(),
  reported: z.boolean().optional(),
  status_ms: z.number().int().nonnegative().nullable().optional(),
});

export const HerdrTurnEventDataSchema = z.object({
  turn: z.number().int().nonnegative(),
  state: z.string().nullable().optional(),
});

export const HerdrTitleEventDataSchema = z.object({
  title: z.string(),
});

export const HerdrLabelsEventDataSchema = z.object({
  labels: z.record(z.string(), z.string()),
  record: HerdrTerminalSchema.optional(),
});

export const HerdrSizeEventDataSchema = z.object({
  cols: z.number().int().min(1).max(65535),
  rows: z.number().int().min(1).max(65535),
});

export const HerdrFinishedEventDataSchema = z.object({
  reason: z.string().nullable().optional(),
  exit_code: z.number().int().nullable().optional(),
  signal: z.number().int().nullable().optional(),
  finished_ms: z.number().int().nonnegative().nullable().optional(),
});

type HerdrSnapshotSource = "initial" | "reconnect" | "missed";

export interface HerdrSnapshotPayload {
  readonly source: HerdrSnapshotSource;
  readonly seq: number;
  readonly terminals: readonly HerdrTerminal[];
  readonly machines: readonly HerdrMachineView[];
  readonly localCore?: HerdrCoreInfo;
  readonly listDurationMs?: number;
}

export interface HerdrFactEvent {
  readonly seq: number;
  readonly type: string;
  readonly terminal: string | null;
  readonly machine?: string;
  readonly data: unknown;
}

export interface HerdrClientHandlers {
  readonly onSnapshot: (snapshot: HerdrSnapshotPayload) => void | Promise<void>;
  readonly onEvent: (event: HerdrFactEvent) => void | Promise<void>;
  readonly onConnectionState?: (connected: boolean) => void;
}

export interface RemoteExecParams {
  readonly machineName: string;
  readonly onLocalCore?: boolean;
  readonly dedicated?: boolean;
  readonly channel?: "conversation";
  readonly machineCode?: string;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly inputBase64?: string;
  readonly timeoutSeconds: number;
}

export interface HerdrRunParams {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly on?: string;
  readonly name?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly caller?: string;
  readonly parent?: string;
  readonly keep?: boolean;
  readonly noParent?: boolean;
  readonly outliveParent?: boolean;
  readonly noNotify?: boolean;
}

export interface HerdrSendParams {
  readonly terminal: string;
  readonly text: string;
  readonly ifStatus?: "idle" | "working";
  /**
   * Who wrote `text`. Omitted means the product did, and the text is sent inside an `<hc from="orca-board">` envelope.
   * `"owner"` sends it byte for byte, so the owner-quote check treats it as typed by the owner; only `OwnerSendService` may set it.
   */
  readonly source?: "owner";
}

export interface HerdrKeysParams {
  readonly terminal: string;
  readonly keys: readonly string[];
}

/**
 * Who reads a terminal screen: a person looking at it, the board pulling questions, a push finding
 * a question number, the rereads of a half-painted approval box, the last look at a card before its
 * keys, and the key presses themselves. Each queues on its own, so a read that gets no answer holds
 * back nobody else.
 */
export type ScreenReadLane = "view" | "pull" | "lookup" | "reread" | "recheck" | "press";

export interface HerdrReadParams {
  readonly terminal: string;
  readonly lines?: number;
  /** What the screen is read for; left out by the server's own patrols. */
  readonly lane?: ScreenReadLane;
}

export interface HerdrPutParams {
  readonly terminal: string;
  readonly name: string;
  readonly dataBase64: string;
}

export interface HerdrInterruptParams {
  readonly terminal: string;
  readonly timeoutSeconds?: number;
}

export interface HerdrAttachObserveParams {
  readonly terminal: string;
  readonly history?: number;
  readonly cols?: number;
  readonly rows?: number;
}
export type HerdrAttachParams = HerdrAttachObserveParams;

export interface HerdrSetTerminalLabelsParams {
  readonly terminal: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface HerdrAttachStreamHandlers {
  readonly onData: (payload: Buffer) => void;
  readonly onResize: (cols: number, rows: number) => void;
  readonly onClose: (reason: string) => void;
}

export interface HerdrAttachSession {
  readonly cols: number | undefined;
  readonly rows: number | undefined;
  readonly state: "live" | "finished" | undefined;
  bind(handlers: HerdrAttachStreamHandlers): void;
  sendCredit(bytes: number): void;
  sendResize?(cols: number, rows: number): void;
  sendInput?(data: Buffer): void;
  close(): void;
}

export interface HerdrFramedTerminalSyncResult {
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
  readonly state?: "live" | "finished" | undefined;
}

export interface HerdrClientPort {
  start(handlers: HerdrClientHandlers): Promise<void>;
  listTerminals(all?: boolean): Promise<HerdrListResult>;
  listMachines(): Promise<readonly HerdrMachineView[]>;
  execOnMachine(params: RemoteExecParams): Promise<HerdrExecResult>;
  readTerminalScreen?(params: HerdrReadParams): Promise<HerdrReadResult>;
  putTerminalFile?(params: HerdrPutParams): Promise<HerdrPutResult>;
  interruptTerminal?(params: HerdrInterruptParams): Promise<HerdrInterruptResult>;
  attachTerminal?(params: HerdrAttachParams): Promise<HerdrAttachSession>;
  attachTerminalObserve?(params: HerdrAttachObserveParams): Promise<HerdrAttachSession>;
  syncFramedTerminal?(terminal: string, session?: HerdrAttachSession): Promise<HerdrFramedTerminalSyncResult>;
  setTerminalLabels?(params: HerdrSetTerminalLabelsParams): Promise<HerdrTerminal>;
  getDoc?(params: HerdrDocGetParams): Promise<HerdrDocGetResult>;
  readFile?(params: HerdrFileReadParams): Promise<HerdrFileReadResult>;
  waitTerminal?(params: HerdrWaitParams): Promise<HerdrWaitResult>;
  isConnected(): boolean;
  close(): Promise<void>;
}
