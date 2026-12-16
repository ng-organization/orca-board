// #624 验收测试共用夹具：带可选 cols/rows 查询参数的 SSE 画面流订阅端（支持正常关闭与 TCP 异常销毁）及 resizeScreen 请求工具。
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  ownerHeaders,
  screenStreamPath,
  waitUntil,
  type ScreenEvent,
} from "./terminal-screen-stream-test-fixture.ts";

const PayloadSchema = z.record(z.string(), z.unknown());

function resizeScreenPath(terminalId: string): string {
  return `/api/terminals/${encodeURIComponent(terminalId)}/screen/resize`;
}

export function buildStreamUrl(
  baseUrl: string,
  terminalId: string,
  dims?: { readonly cols?: number; readonly rows?: number },
): string {
  const query = new URLSearchParams();
  if (dims?.cols !== undefined) query.set("cols", String(dims.cols));
  if (dims?.rows !== undefined) query.set("rows", String(dims.rows));
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return `${baseUrl}${screenStreamPath(terminalId)}${suffix}`;
}

function decodeSseFrame(rawFrame: string, timestamp: number): ScreenEvent | null {
  const lines = rawFrame.split("\n");
  const eventLine = lines.find((line) => line.startsWith("event:"));
  const explicitEvent = eventLine !== undefined ? eventLine.slice("event:".length).trim() : null;
  const dataLines = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).replace(/^ /u, ""));
  if (dataLines.length === 0) {
    return explicitEvent !== null ? { name: explicitEvent, payload: {}, at: timestamp } : null;
  }
  const decoded = PayloadSchema.safeParse(parseJson(dataLines.join("\n"), z.unknown()));
  const payload = decoded.success ? decoded.data : {};
  const payloadKind = payload["kind"];
  const resolvedName =
    explicitEvent !== null && explicitEvent !== "message"
      ? explicitEvent
      : typeof payloadKind === "string"
        ? payloadKind
        : "message";
  return { name: resolvedName, payload, at: timestamp };
}

export class ResizableScreenClient {
  status = 0;
  ended = false;
  readonly events: ScreenEvent[] = [];
  private readonly req: ClientRequest;
  private pending = "";
  private readonly decoder = new TextDecoder();
  private readonly listeners = new Set<() => void>();

  constructor(
    baseUrl: string,
    token: string,
    terminalId: string,
    dims?: { readonly cols?: number; readonly rows?: number },
  ) {
    this.req = request(buildStreamUrl(baseUrl, terminalId, dims), {
      headers: { ...ownerHeaders(token), accept: "text/event-stream" },
    });
    this.req.on("response", (res: IncomingMessage) => {
      this.status = res.statusCode ?? 0;
      res.on("data", (chunk: Buffer) => { this.onChunk(chunk); });
      res.on("end", () => { this.markEnded(); });
      res.on("close", () => { this.markEnded(); });
      this.notify();
    });
    this.req.on("error", () => { this.markEnded(); });
    this.req.end();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  waitFor(pred: () => boolean, timeoutMs: number, label: string): Promise<number> {
    const ended = (): string | null =>
      this.ended ? `stream ended (HTTP ${String(this.status)})` : null;
    return waitUntil(this, pred, timeoutMs, `screen stream: ${label}`, ended);
  }

  async waitForInit(timeoutMs: number): Promise<ScreenEvent> {
    await this.waitFor(() => this.events.some((e) => e.name === "init"), timeoutMs, "init event");
    const init = this.events.find((e) => e.name === "init");
    if (init === undefined) throw new Error("Expected init event");
    return init;
  }

  close(): void {
    this.req.destroy();
  }

  destroyTcp(): void {
    const socket = this.req.socket;
    if (socket !== null) socket.destroy();
    this.req.destroy();
  }

  private onChunk(chunk: Buffer): void {
    if (this.status !== 200) return;
    this.pending = (this.pending + this.decoder.decode(chunk, { stream: true })).replace(/\r\n/gu, "\n");
    let cut = this.pending.indexOf("\n\n");
    while (cut >= 0) {
      const event = decodeSseFrame(this.pending.slice(0, cut), performance.now());
      this.pending = this.pending.slice(cut + 2);
      if (event !== null) this.events.push(event);
      cut = this.pending.indexOf("\n\n");
    }
    this.notify();
  }

  private markEnded(): void {
    this.ended = true;
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export async function postResizeScreen(
  baseUrl: string,
  token: string,
  terminalId: string,
  body: Readonly<Record<string, unknown>>,
): Promise<{ readonly status: number; readonly raw: unknown }> {
  const res = await fetch(`${baseUrl}${resizeScreenPath(terminalId)}`, {
    method: "POST",
    headers: { ...ownerHeaders(token), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const raw = text.length > 0 ? parseJson(text, z.unknown()) : null;
  return { status: res.status, raw };
}
