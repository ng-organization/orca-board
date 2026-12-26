import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";

export interface DetachedNodeOptions {
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface DetachedNodeResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export async function runDetachedNode(
  options: DetachedNodeOptions,
): Promise<DetachedNodeResult> {
  const child = spawn(process.execPath, [...options.args], {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const [stdout, stderr, closeArgs] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);
  const rawCode: unknown = closeArgs[0];
  return {
    code: typeof rawCode === "number" ? rawCode : null,
    stdout,
    stderr,
  };
}
