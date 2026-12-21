import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { provisionOptionalWorktree } from "./work-group-spawn-helpers.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true, enumerable: true, writable: false });
});
afterEach(() => {
  if (realPlatform !== undefined) Object.defineProperty(process, "platform", realPlatform);
});

describe("provisionOptionalWorktree logger forwarding (#1145 review)", () => {
  it("logs a warning when tmutil addexclusion fails on macOS", async () => {
    const core = new FakeWorkGroupCore("/srv/work");
    const warn = vi.fn();
    const logger: ServerLogger = { ...createNoopLogger(), warn };
    const execOnMachine = (params: RemoteExecParams): Promise<HerdrExecResult> => {
      const [bin = "", ...args] = params.argv;
      if (bin === "tmutil") return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "Full Disk Access required" }));
      if (bin === "git" && args.includes("get-url")) return Promise.resolve(fakeHcExecResult({ stdout: "https://github.com/acme/widgets.git\n" }));
      return Promise.resolve(fakeHcExecResult());
    };
    const res = await provisionOptionalWorktree(
      { herdrClient: { ...core.client, execOnMachine }, herdrDispatch: core.dispatch, logger },
      "m1",
      {
        originUrl: "https://github.com/acme/widgets.git",
        repoPath: "/srv/repos/widgets",
        worktreePath: "/srv/wt/wg-1/worker",
        branch: "feat/1-worker",
        baseRef: "origin/main",
      },
    );
    expect(res).toEqual({ ok: true, created: true });
    expect(warn).toHaveBeenCalledWith(
      "work_group_time_machine_exclusion_failed",
      expect.objectContaining({ machine: "m1", parentDir: "/srv/wt/wg-1" }),
    );
  });
});
