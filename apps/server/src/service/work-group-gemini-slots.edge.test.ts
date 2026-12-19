import { describe, expect, it } from "vitest";
import { acquireGeminiAppSlots, releaseGeminiAppSlots } from "./work-group-gemini-adapter.ts";

const PROJECT_ID = "repo:0123456789abcdef";
const PROJECT_SCOPE = `project:${PROJECT_ID}`;
const RESOURCE_SCOPE = "resource:mac-1:gemini_app";

describe("gemini app slot atomicity", () => {
  it("does not acquire resource slot when project layer queues", async () => {
    const acquiredScopes: string[] = [];
    const ports = {
      acquire: (input: { readonly scope: string; readonly holder: string }) => {
        acquiredScopes.push(input.scope);
        return Promise.resolve({
          scope: input.scope,
          holder: input.holder,
          status: input.scope.startsWith("project:") ? ("queued" as const) : ("acquired" as const),
          position: input.scope.startsWith("project:") ? 1 : 0,
        });
      },
      release: () => Promise.resolve(),
    };
    const acquired = await acquireGeminiAppSlots(ports, { projectId: PROJECT_ID, machineId: "mac-1", holder: "m1:t1", projectLimit: 1 });
    expect(acquired).toEqual({ status: "queued" });
    expect(acquiredScopes).toEqual([PROJECT_SCOPE]);
  });

  it("rolls back project slot when acquiring resource slot throws", async () => {
    const released: string[] = [];
    const ports = {
      acquire: (input: { readonly scope: string; readonly holder: string }) =>
        input.scope.startsWith("resource:")
          ? Promise.reject(new Error("resource store unavailable"))
          : Promise.resolve({ scope: input.scope, holder: input.holder, status: "acquired" as const, position: 0 }),
      release: (input: { readonly scope: string }) => {
        released.push(input.scope);
        return Promise.resolve();
      },
    };
    await expect(acquireGeminiAppSlots(ports, { projectId: PROJECT_ID, machineId: "mac-1", holder: "m1:t2" })).rejects.toThrow("resource store unavailable");
    expect(released).toEqual([PROJECT_SCOPE]);
  });

  it("surfaces both errors when resource acquire and project rollback both fail", async () => {
    const ports = {
      acquire: (input: { readonly scope: string; readonly holder: string }) =>
        input.scope.startsWith("resource:")
          ? Promise.reject(new Error("resource boom"))
          : Promise.resolve({ scope: input.scope, holder: input.holder, status: "acquired" as const, position: 0 }),
      release: () => Promise.reject(new Error("rollback boom")),
    };
    await expect(acquireGeminiAppSlots(ports, { projectId: PROJECT_ID, machineId: "mac-1", holder: "m1:t3" })).rejects.toThrow(/resource boom.*rollback boom/u);
  });
});

describe("gemini app slot best-effort release", () => {
  it("attempts to release both slots even if the first release throws", async () => {
    const released: string[] = [];
    const ports = {
      acquire: (input: { readonly scope: string; readonly holder: string }) =>
        Promise.resolve({ scope: input.scope, holder: input.holder, status: "acquired" as const, position: 0 }),
      release: (input: { readonly scope: string }) => {
        released.push(input.scope);
        return input.scope.startsWith("resource:") ? Promise.reject(new Error("resource release failed")) : Promise.resolve();
      },
    };
    await expect(releaseGeminiAppSlots(ports, { projectId: PROJECT_ID, machineId: "mac-1", holder: "m1:t4" })).rejects.toThrow("resource release failed");
    expect(released).toEqual([RESOURCE_SCOPE, PROJECT_SCOPE]);
  });

  it("reports AggregateError when releasing both slots fails", async () => {
    const released: string[] = [];
    const ports = {
      acquire: (input: { readonly scope: string; readonly holder: string }) =>
        Promise.resolve({ scope: input.scope, holder: input.holder, status: "acquired" as const, position: 0 }),
      release: (input: { readonly scope: string }) => {
        released.push(input.scope);
        return Promise.reject(new Error(`failed ${input.scope}`));
      },
    };
    await expect(releaseGeminiAppSlots(ports, { projectId: PROJECT_ID, machineId: "mac-1", holder: "m1:t5" })).rejects.toThrow(/failed resource:mac-1:gemini_app.*failed project:repo:0123456789abcdef/u);
    expect(released).toEqual([RESOURCE_SCOPE, PROJECT_SCOPE]);
  });
});
