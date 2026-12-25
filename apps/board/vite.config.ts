import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin, type ResolvedConfig } from "vite";

const BOARD_DIR = import.meta.dirname;
const SW_ENTRY = resolve(BOARD_DIR, "src/pairing/shell/service-worker.ts");
const BOOT_FALLBACK_ENTRY = resolve(BOARD_DIR, "src/pairing/shell/boot-fallback.ts");
const TOKENS_CSS_PATH = resolve(BOARD_DIR, "src/shared/tokens.css");
const I18N_ZH_SHELL_RECOVERY = resolve(BOARD_DIR, "../../packages/i18n/zh-CN/shell_recovery.ts");
const I18N_EN_SHELL_RECOVERY = resolve(BOARD_DIR, "../../packages/i18n/en/shell_recovery.ts");
const VIRTUAL_SHELL_I18N = "\0virtual:shell-recovery-i18n";

function shellRecoveryOnlyI18nPlugin(): Plugin {
  return {
    name: "orca-board-shell-recovery-i18n-only",
    enforce: "pre",
    resolveId(id) {
      return id === "@orca-board/i18n" ? VIRTUAL_SHELL_I18N : null;
    },
    load(id) {
      if (id !== VIRTUAL_SHELL_I18N) return null;
      return [
        `export { zhCnShellRecovery } from ${JSON.stringify(I18N_ZH_SHELL_RECOVERY)};`,
        `export { enShellRecovery } from ${JSON.stringify(I18N_EN_SHELL_RECOVERY)};`,
      ].join("\n");
    },
  };
}

function readTokenValues(): ReadonlyMap<string, string> {
  const source = readFileSync(TOKENS_CSS_PATH, "utf8");
  const map = new Map<string, string>();
  for (const match of source.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/giu)) {
    const key = match[1]?.trim();
    const val = match[2]?.trim();
    if (key !== undefined && val !== undefined) {
      map.set(key, val);
    }
  }
  return map;
}

function token(tokens: ReadonlyMap<string, string>, name: string): string {
  const value = tokens.get(name);
  if (value === undefined) {
    throw new Error(`Missing token ${name} in tokens.css`);
  }
  return value;
}

function renderBootFallbackCss(): string {
  const tokens = readTokenValues();
  const bgPage = token(tokens, "--color-bg-page");
  const bgSurface = token(tokens, "--color-bg-surface");
  const borderSubtle = token(tokens, "--color-border-subtle");
  const textPrimary = token(tokens, "--color-text-primary");
  const textSecondary = token(tokens, "--color-text-secondary");
  const textOnAccent = token(tokens, "--color-text-on-accent");
  const accent = token(tokens, "--color-accent");
  const fontSans = token(tokens, "--font-sans");
  const textProject = token(tokens, "--text-project");
  const textBody = token(tokens, "--text-body");
  const radiusLg = token(tokens, "--radius-lg");
  const radiusXl = token(tokens, "--radius-xl");
  const spacing = token(tokens, "--spacing");
  const safeTop = token(tokens, "--space-safe-top");
  const safeBottom = token(tokens, "--space-safe-bottom");

  return [
    `*{box-sizing:border-box}`,
    `html,body{margin:0;padding:0;background:${bgPage};color:${textPrimary};font-family:${fontSans}}`,
    `.boot-fallback[hidden]{display:none}`,
    `.boot-fallback{position:fixed;inset:0;z-index:9999;min-height:100vh;min-height:100dvh;min-height:100%;display:flex;align-items:center;justify-content:center;background:${bgPage};color:${textPrimary};padding:calc(${spacing} * 6 + ${safeTop}) calc(${spacing} * 5 + env(safe-area-inset-right,0px)) calc(${spacing} * 6 + ${safeBottom}) calc(${spacing} * 5 + env(safe-area-inset-left,0px))}`,
    `.boot-fallback-card{width:100%;max-width:420px;background:${bgSurface};border:1px solid ${borderSubtle};border-radius:${radiusXl};padding:calc(${spacing} * 6);display:flex;flex-direction:column;gap:calc(${spacing} * 3)}`,
    `.boot-fallback-title{margin:0;font-size:${textProject};line-height:1.35;font-weight:650;color:${textPrimary}}`,
    `.boot-fallback-body{margin:0;font-size:${textBody};line-height:1.6;color:${textSecondary}}`,
    `.boot-fallback-actions{padding-top:calc(${spacing} * 2)}`,
    `.boot-fallback-btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:120px;padding:calc(${spacing} * 2.5) calc(${spacing} * 5);border:0;border-radius:${radiusLg};background:${accent};color:${textOnAccent};font-family:inherit;font-size:${textBody};font-weight:600;cursor:pointer}`,
    `.boot-fallback-btn:disabled{opacity:0.6;cursor:default}`,
  ].join("\n");
}

async function buildStandaloneScript(outDir: string, entry: string, globalName: string, fileName: string): Promise<void> {
  await build({
    configFile: false,
    root: BOARD_DIR,
    logLevel: "silent",
    plugins: [shellRecoveryOnlyI18nPlugin()],
    build: {
      outDir,
      emptyOutDir: false,
      copyPublicDir: false,
      lib: {
        entry,
        formats: ["iife"],
        name: globalName,
        fileName: () => fileName,
      },
    },
  });
}

function orcaBoardShellPlugin(): Plugin {
  let resolvedOutDir = resolve(BOARD_DIR, "dist");
  let shouldWrite = true;
  return {
    name: "orca-board-shell-assets",
    configResolved(config: ResolvedConfig) {
      resolvedOutDir = resolve(config.root, config.build.outDir);
      shouldWrite = config.build.write;
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        return {
          html,
          tags: [
            { tag: "link", attrs: { rel: "stylesheet", href: "/boot-fallback.css" }, injectTo: "head-prepend" },
            { tag: "script", attrs: { src: "/boot-fallback.js" }, injectTo: "head-prepend" },
          ],
        };
      },
    },
    configureServer(server) {
      server.middlewares.use("/boot-fallback.css", (...[, res]) => {
        res.setHeader("content-type", "text/css; charset=utf-8");
        res.setHeader("cache-control", "no-cache");
        res.end(renderBootFallbackCss());
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "boot-fallback.css",
        source: renderBootFallbackCss(),
      });
    },
    async closeBundle() {
      if (!shouldWrite) return;
      await buildStandaloneScript(resolvedOutDir, SW_ENTRY, "OrcaBoardServiceWorker", "service-worker.js");
      await buildStandaloneScript(resolvedOutDir, BOOT_FALLBACK_ENTRY, "OrcaBoardBootFallback", "boot-fallback.js");
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), orcaBoardShellPlugin()],
});
