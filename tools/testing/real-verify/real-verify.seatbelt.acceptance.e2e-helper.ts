export interface SeatbeltConfig {
  readonly record: string;
  readonly ports: readonly number[];
  readonly trees: readonly string[];
  readonly prefixes: readonly string[];
}

function fsPart(): string {
  return `
const asPath = (v) => typeof v === "string" ? v : v instanceof URL ? fileURLToPath(v) : Buffer.isBuffer(v) ? v.toString("utf8") : null;
const guarded = (v) => {
  const p = asPath(v);
  if (p === null || p === "") return false;
  const abs = resolve(p);
  return CFG.trees.some((t) => abs === t || abs.startsWith(t + sep)) || CFG.prefixes.some((f) => abs.startsWith(f));
};
const METADATA = /^(?:l?stat|statfs|realpath|access|exists|readlink)(?:Sync)?$/;
const TWO_PATHS = /^(?:rename|copyFile|link|symlink|cp)(?:Sync)?$/;
const refuse = (what, v) => { rec("fs " + what + " " + asPath(v)); return Object.assign(new Error("seatbelt refused " + what), { code: "EACCES" }); };
const wrapAll = (target, promised) => {
  for (const name of Object.keys(target)) {
    const orig = target[name];
    if (typeof orig !== "function" || /^[A-Z_]/.test(name) || METADATA.test(name)) continue;
    const mode = promised ? "promise" : name.endsWith("Sync") || name.startsWith("create") ? "sync" : "callback";
    const checked = TWO_PATHS.test(name) ? 2 : 1;
    target[name] = function (...args) {
      const hit = args.slice(0, checked).find(guarded);
      if (hit === undefined) return orig.apply(this, args);
      const err = refuse(name, hit);
      if (mode === "promise") return Promise.reject(err);
      const cb = mode === "callback" ? args.findLast((a) => typeof a === "function") : undefined;
      if (cb === undefined) throw err;
      process.nextTick(cb, err);
    };
  }
};
wrapAll(fs.promises, true);
wrapAll(fs, false);
const sqlite = createRequire(import.meta.url)("node:sqlite");
const OrigDb = sqlite.DatabaseSync;
sqlite.DatabaseSync = class extends OrigDb {
  constructor(path, ...rest) { if (guarded(path)) throw refuse("sqlite", path); super(path, ...rest); }
};
`;
}

function netPart(): string {
  return `
const portOf = (args) => { let a = args[0]; if (Array.isArray(a)) a = a[0]; return Number(a !== null && typeof a === "object" ? a.port : a); };
const block = (proto, method, code, fail) => {
  const orig = proto[method];
  proto[method] = function (...args) {
    const port = portOf(args);
    if (!CFG.ports.includes(port)) return orig.apply(this, args);
    rec(method + " " + port);
    const err = Object.assign(new Error("seatbelt refused " + method + " " + port), { code });
    process.nextTick(() => { fail(this, err); });
    return this;
  };
};
block(net.Server.prototype, "listen", "EACCES", (s, e) => s.emit("error", e));
block(net.Socket.prototype, "connect", "ECONNREFUSED", (s, e) => s.destroy(e));
`;
}

export function seatbeltPreload(config: SeatbeltConfig): string {
  return [
    'import fs from "node:fs";',
    'import net from "node:net";',
    'import { createRequire, syncBuiltinESMExports } from "node:module";',
    'import { resolve, sep } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    `const CFG = ${JSON.stringify(config)};`,
    "const appendLine = fs.appendFileSync;",
    'const rec = (line) => { appendLine(CFG.record, line + "\\n"); };',
    'const flag = (k) => k + "=" + (process.env[k] ?? "-");',
    'rec(["load", process.pid, process.argv[1] ?? "-", flag("CI"), flag("GITHUB_ACTIONS")].join(" "));',
    fsPart(),
    netPart(),
    "syncBuiltinESMExports();",
    "",
  ].join("\n");
}

export function seatbeltSelfTest(canaryDir: string, canaryPort: number): string {
  return `import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
const out = [];
try { writeFileSync(${JSON.stringify(`${canaryDir}/probe`)}, "x"); out.push("write:ok"); } catch (e) { out.push("write:" + e.code); }
await new Promise((r) => {
  const s = createServer();
  s.once("error", (e) => { out.push("listen:" + e.code); r(); });
  s.listen(${String(canaryPort)}, "127.0.0.1", () => { out.push("listen:ok"); s.close(() => r()); });
});
try { await fetch("http://127.0.0.1:${String(canaryPort)}/"); out.push("fetch:ok"); } catch (e) { out.push("fetch:" + (e.cause?.code ?? "error")); }
process.stdout.write(out.join(","));
`;
}
