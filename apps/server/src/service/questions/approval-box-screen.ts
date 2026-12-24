export interface ApprovalTerminal {
  readonly state: string;
  readonly kind: string | null;
  readonly message: string | null;
  readonly cwd: string;
  readonly homeDir: string | undefined;
}

export type ApprovalBoxRefusal =
  | "status"
  | "unreadable"
  | "mismatch"
  | "subagent"
  | "pending"
  | "home-path"
  | "too-long";

export interface ApprovalBox {
  readonly tool: "Bash" | "Update" | "Write";
  readonly original: string;
  readonly shown: string;
  readonly allowOption: number;
  readonly denyOption: number;
}

export type ApprovalBoxReading =
  | { readonly ok: true; readonly box: ApprovalBox }
  | { readonly ok: false; readonly reason: ApprovalBoxRefusal };

export function readApprovalBox(screen: string, terminal: ApprovalTerminal): ApprovalBoxReading {
  throw new Error("not implemented", { cause: [screen, terminal] });
}

export function isSameApprovalBox(card: ApprovalBox, now: ApprovalBox): boolean {
  throw new Error("not implemented", { cause: [card, now] });
}
