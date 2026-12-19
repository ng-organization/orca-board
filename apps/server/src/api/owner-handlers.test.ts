import { AgentIdSchema, MachineCodeSchema } from "@orca-board/contract";
import { ORPCError } from "@orpc/server";
import { expect, it } from "vitest";
import {
  dispatchAgentLaunch,
  dispatchListAgentFiles,
  dispatchListSlashCommands,
  dispatchOwnerSendMessage,
} from "./owner-handlers.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const MACHINE_CODE = MachineCodeSchema.parse("m2");

interface CapturedOrpcError {
  readonly code: string;
  readonly status: number;
  readonly data: unknown;
}

async function captureOrpcError(fn: () => Promise<unknown>): Promise<CapturedOrpcError> {
  try {
    await fn();
  } catch (err: unknown) {
    if (err instanceof ORPCError) {
      const code = String(Reflect.get(err, "code"));
      const status = err.status;
      const data: unknown = Reflect.get(err, "data");
      return { code, status, data };
    }
    throw err;
  }
  throw new Error("Expected ORPCError to be thrown");
}

it("maps all launch error codes to exact status, retryable, params, and aiHint", async () => {
  const baseInput = { provider: "claude_code" as const, args: [], isWorkerRole: false };
  expect(
    await captureOrpcError(() =>
      dispatchAgentLaunch(
        {
          launchAgent: () =>
            Promise.resolve({ ok: false, code: "LAUNCH_PROVIDER_UNSUPPORTED", provider: "codex" }),
          close: () => undefined,
        },
        baseInput,
      ),
    ),
  ).toEqual({
    code: "LAUNCH_PROVIDER_UNSUPPORTED",
    status: 400,
    data: { params: { provider: "codex" }, retryable: false, aiHint: "fix_input" },
  });

  expect(
    await captureOrpcError(() =>
      dispatchAgentLaunch(
        {
          launchAgent: () =>
            Promise.resolve({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: MACHINE_CODE }),
          close: () => undefined,
        },
        baseInput,
      ),
    ),
  ).toEqual({
    code: "MACHINE_UNREACHABLE",
    status: 503,
    data: { params: { machineCode: MACHINE_CODE }, retryable: true, aiHint: "retry_with_backoff" },
  });

  expect(
    await captureOrpcError(() =>
      dispatchAgentLaunch(
        {
          launchAgent: () =>
            Promise.resolve({ ok: false, code: "AGENT_LAUNCH_FAILED", reason: "spawn_failed" }),
          close: () => undefined,
        },
        baseInput,
      ),
    ),
  ).toEqual({
    code: "AGENT_LAUNCH_FAILED",
    status: 502,
    data: { params: { reason: "spawn_failed" }, retryable: true, aiHint: "retry_with_backoff" },
  });
});

it("maps slash-commands and missing-service error branches", async () => {
  expect(
    await captureOrpcError(() =>
      dispatchListSlashCommands(
        { listSlashCommands: () => Promise.resolve({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGENT_ID }) },
        { agentId: AGENT_ID },
      ),
    ),
  ).toEqual({
    code: "AGENT_NOT_FOUND",
    status: 404,
    data: { params: { agentId: AGENT_ID }, retryable: false, aiHint: "verify_agent_id" },
  });

  expect(
    await captureOrpcError(() =>
      dispatchListSlashCommands(
        {
          listSlashCommands: () =>
            Promise.resolve({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: MACHINE_CODE }),
        },
        { agentId: AGENT_ID },
      ),
    ),
  ).toEqual({
    code: "MACHINE_UNREACHABLE",
    status: 503,
    data: { params: { machineCode: MACHINE_CODE }, retryable: true, aiHint: "retry_with_backoff" },
  });

  expect(
    await captureOrpcError(() =>
      dispatchOwnerSendMessage(undefined, { agentId: AGENT_ID, expectedStatus: "idle", text: "ping" }),
    ),
  ).toEqual({
    code: "BACKEND_UNAVAILABLE",
    status: 503,
    data: { params: {}, retryable: true, aiHint: "retry_with_backoff" },
  });
});

it("maps agent-files error branches including retryable distinction", async () => {
  expect(
    await captureOrpcError(() =>
      dispatchListAgentFiles(
        { listFiles: () => Promise.resolve({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGENT_ID }) },
        { agentId: AGENT_ID },
      ),
    ),
  ).toEqual({
    code: "AGENT_NOT_FOUND",
    status: 404,
    data: { params: { agentId: AGENT_ID }, retryable: false, aiHint: "verify_agent_id" },
  });

  expect(
    await captureOrpcError(() =>
      dispatchListAgentFiles(
        { listFiles: () => Promise.resolve({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: MACHINE_CODE }) },
        { agentId: AGENT_ID },
      ),
    ),
  ).toEqual({
    code: "MACHINE_UNREACHABLE",
    status: 503,
    data: { params: { machineCode: MACHINE_CODE }, retryable: true, aiHint: "retry_with_backoff" },
  });

  expect(
    await captureOrpcError(() =>
      dispatchListAgentFiles(
        { listFiles: () => Promise.resolve({ ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_not_found" }) },
        { agentId: AGENT_ID },
      ),
    ),
  ).toEqual({
    code: "AGENT_FILES_UNAVAILABLE",
    status: 502,
    data: { params: { reason: "git_not_found" }, retryable: false, aiHint: "retry_with_backoff" },
  });

  expect(
    await captureOrpcError(() =>
      dispatchListAgentFiles(
        { listFiles: () => Promise.resolve({ ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_timed_out" }) },
        { agentId: AGENT_ID },
      ),
    ),
  ).toEqual({
    code: "AGENT_FILES_UNAVAILABLE",
    status: 502,
    data: { params: { reason: "git_timed_out" }, retryable: true, aiHint: "retry_with_backoff" },
  });
});
