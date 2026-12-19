import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BoardApp, type BoardAppProps } from "./BoardApp.tsx";
import { BoardErrorBoundary } from "./pairing/shell/BoardErrorBoundary.tsx";
import { startBoardServiceWorkerRegistration } from "./pairing/shell/register-service-worker.ts";

export const BOARD_ROOT_ELEMENT_ID = "orca-board-root";

function syncDocumentThemeColor(): void {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return;
  }
  const pageBg = getComputedStyle(document.documentElement)
    .getPropertyValue("--color-bg-page")
    .trim();
  if (pageBg.length === 0) {
    return;
  }
  let meta = document.head.querySelector('meta[name="theme-color"]');
  if (meta === null) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    document.head.appendChild(meta);
  }
  meta.setAttribute("content", pageBg);
}

export function mountBoardApp(
  container: HTMLElement,
  props: BoardAppProps = {},
): Root {
  syncDocumentThemeColor();
  startBoardServiceWorkerRegistration();
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <BoardErrorBoundary>
        <BoardApp {...props} />
      </BoardErrorBoundary>
    </StrictMode>,
  );
  return root;
}
