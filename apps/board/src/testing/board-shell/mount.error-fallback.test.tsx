// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mountBoardApp } from "../../mount.tsx";

const mountedRoots: Array<{ unmount(): void }> = [];

afterEach(() => {
  while (mountedRoots.length > 0) {
    const root = mountedRoots.pop();
    if (root !== undefined) {
      act(() => { root.unmount(); });
    }
  }
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "__ORCA_BOOT_FALLBACK_DISMISS__");
});

it("r1 回归：mountBoardApp 不在首次异步渲染前提前撤掉兜底，且首次渲染抛错时显示可重试兜底界面", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const dismissSpy = vi.fn();
  Reflect.set(window, "__ORCA_BOOT_FALLBACK_DISMISS__", dismissSpy);
  document.documentElement.lang = "zh-CN";
  const root = document.createElement("div");
  root.id = "orca-board-root";
  document.body.appendChild(root);

  const throwingStore = {
    read: (): never => {
      throw new Error("boom on first render");
    },
    write: () => undefined,
    clear: () => undefined,
  };

  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await act(async () => {
      mountedRoots.push(mountBoardApp(root, { credentialStore: throwingStore, serviceWorkerContainer: null }));
      await Promise.resolve();
    });
  } finally {
    errorSpy.mockRestore();
  }

  expect(dismissSpy).not.toHaveBeenCalled();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("看板未完成加载");
  expect(root.querySelector("button")?.textContent).toContain("重新载入");
});
