import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const INSTALL_SCRIPT = resolve(import.meta.dirname, "../../install-gitleaks.sh");

export type HashTool = "sha256sum" | "shasum";

export interface Platform {
  readonly label: string;
  readonly kernel: string;
  readonly machine: string;
}

interface InstallScenario {
  readonly platform: Platform;
  readonly hashTools: readonly HashTool[];
  readonly payload: "official-stand-in" | "tampered";
  readonly officialSha256: string;
}

export interface InstallRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly dest: string;
  readonly downloads: readonly string[];
  readonly calls: readonly string[];
}

const BLOCKED_COMMAND = /^(?:uname|curl|wget|gitleaks|openssl|cksum|b2sum|md5|md5sum|sha\d*|sha\d*sum|shasum.*)$/u;

const FAKE_TOOLS_SOURCE = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";
const [configPath, tool, ...args] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configPath, "utf8"));
const log = (line) => appendFileSync(config.log, line + "\n");
const readInput = (name) => (name === "-" ? readFileSync(0) : readFileSync(name));
const say = (text) => process.stdout.write(text);
function digest(alg, buf) {
  const hex = createHash(alg).update(buf).digest("hex");
  return alg === "sha256" && hex === config.oracleFrom ? config.oracleTo : hex;
}
function runUname() {
  const parts = { s: config.kernel, n: "fake-host", r: "0.0.0", v: "fake-build", m: config.machine, p: config.machine };
  const long = { "--kernel-name": "s", "--machine": "m", "--processor": "p", "--nodename": "n" };
  const want = new Set();
  for (const a of args) {
    if (a === "-a" || a === "--all") Object.keys(parts).forEach((k) => want.add(k));
    else if (long[a] !== undefined) want.add(long[a]);
    else if (/^-[a-z]+$/.test(a)) for (const ch of a.slice(1)) want.add(ch);
  }
  if (want.size === 0) want.add("s");
  log("uname " + args.join(" "));
  say(Object.keys(parts).filter((k) => want.has(k)).map((k) => parts[k]).join(" ") + "\n");
}
function runCurl() {
  const valueShort = "ACDEFHKQTUXYbcdemruwxyz";
  let out = null, remoteName = false, url = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-o" || a === "--output") { out = args[++i]; continue; }
    if (a.startsWith("--output=")) { out = a.slice(9); continue; }
    if (a === "--remote-name") { remoteName = true; continue; }
    if (/^https?:\/\//.test(a)) { url = a; continue; }
    if (a.startsWith("--") || !a.startsWith("-") || a === "-") continue;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j], rest = a.slice(j + 1);
      if (ch === "O") { remoteName = true; continue; }
      if (ch === "o") { out = rest.length > 0 ? rest : args[++i]; break; }
      if (valueShort.includes(ch)) { if (rest.length === 0) i++; break; }
    }
  }
  log("curl " + (url ?? ""));
  if (url === null) { process.stderr.write("fake curl: no URL\n"); process.exit(2); }
  const payload = readFileSync(config.payload);
  if (out === null && remoteName) out = basename(new URL(url).pathname);
  if (out === null || out === "-") process.stdout.write(payload); else writeFileSync(out, payload);
}
function runHash() {
  let alg = tool === "sha256sum" ? "sha256" : null, check = false, quiet = false, status = false, tag = false, done = false;
  const files = [];
  const setAlg = (v) => { alg = v === "1" ? "sha1" : "sha" + v; };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (done || a === "-" || !a.startsWith("-")) { files.push(a); continue; }
    if (a === "--") { done = true; continue; }
    if (a === "--check") check = true;
    else if (a === "--quiet") quiet = true;
    else if (a === "--status") status = true;
    else if (a === "--tag") tag = true;
    else if (tool === "shasum" && a === "--algorithm") setAlg(args[++i]);
    else if (tool === "shasum" && a.startsWith("--algorithm=")) setAlg(a.slice(12));
    else if (!a.startsWith("--")) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j], rest = a.slice(j + 1);
        if (ch === "c") check = true;
        else if (ch === "q") quiet = true;
        else if (ch === "s") status = true;
        else if (tool === "shasum" && ch === "a") { setAlg(rest.length > 0 ? rest : args[++i]); break; }
      }
    }
  }
  log(tool + " " + (alg ?? "auto") + " " + (check ? "check" : "compute"));
  const sources = files.length === 0 ? ["-"] : files;
  if (!check) {
    let rc = 0;
    for (const src of sources) {
      let buf;
      try { buf = readInput(src); } catch { process.stderr.write(tool + ": " + src + ": No such file\n"); rc = 1; continue; }
      const used = alg ?? "sha1", hex = digest(used, buf);
      say(tag ? used.toUpperCase() + " (" + src + ") = " + hex + "\n" : hex + "  " + src + "\n");
    }
    process.exit(rc);
  }
  const byLength = { 40: "sha1", 56: "sha224", 64: "sha256", 96: "sha384", 128: "sha512" };
  let formatted = 0, bad = 0;
  for (const src of sources) {
    for (const line of readInput(src).toString("utf8").split(/\r?\n/)) {
      let m = /^\\?([0-9a-fA-F]+) [ *](.+)$/.exec(line), expected, file;
      if (m !== null) { expected = m[1]; file = m[2]; }
      else if ((m = /^\\?[A-Za-z0-9/-]+ ?\((.+)\) ?= ?([0-9a-fA-F]+)$/.exec(line)) !== null) { file = m[1]; expected = m[2]; }
      else continue;
      formatted++;
      let buf;
      try { buf = readFileSync(file); } catch { bad++; if (!status) say(file + ": FAILED open or read\n"); continue; }
      if (digest(alg ?? byLength[expected.length] ?? "sha1", buf) === expected.toLowerCase()) {
        if (!quiet && !status) say(file + ": OK\n");
      } else { bad++; if (!status) say(file + ": FAILED\n"); }
    }
  }
  if (formatted === 0) { process.stderr.write(tool + ": no properly formatted checksum lines found\n"); process.exit(1); }
  if (bad > 0 && !status) process.stderr.write(tool + ": WARNING: " + bad + " computed checksum did NOT match\n");
  process.exit(bad > 0 ? 1 : 0);
}
if (tool === "uname") runUname(); else if (tool === "curl") runCurl(); else runHash();
`;

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return false;
    throw err;
  }
}

function listDirNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return [];
    throw err;
  }
}

function buildBaseBin(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const seen = new Set<string>();
  for (const pathDir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (pathDir.length === 0) continue;
    for (const name of listDirNames(pathDir)) {
      if (seen.has(name) || BLOCKED_COMMAND.test(name)) continue;
      const full = join(pathDir, name);
      if (!isExecutableFile(full)) continue;
      seen.add(name);
      symlinkSync(full, join(dir, name));
    }
  }
}

function spawnCollect(
  bin: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(bin, [...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

async function buildPayload(root: string, name: string, version: string): Promise<string> {
  const dir = join(root, `${name}-src`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "LICENSE"), "stand-in license\n");
  writeFileSync(join(dir, "README.md"), `stand-in readme (${name})\n`);
  const fakeBin = `#!/bin/sh\n# ${name}\ncase "$1" in\n  version|--version|-v) echo ${version} ;;\n  *) echo stand-in ;;\nesac\n`;
  writeFileSync(join(dir, "gitleaks"), fakeBin);
  chmodSync(join(dir, "gitleaks"), 0o755);
  const out = join(root, `${name}.tar.gz`);
  const env = { ...process.env, COPYFILE_DISABLE: "1" };
  const res = await spawnCollect("tar", ["-czf", out, "-C", dir, "LICENSE", "README.md", "gitleaks"], env, root);
  if (res.code !== 0) throw new Error(`做替身包失败（${String(res.code)}）：${res.stderr}`);
  return out;
}

export function describeRun(run: InstallRun): string {
  return [`退出码：${String(run.code)}`, `stdout：${run.stdout}`, `stderr：${run.stderr}`, `假命令调用：${run.calls.join(" | ")}`].join("\n");
}

export interface InstallerSandbox {
  readonly run: (scenario: InstallScenario) => Promise<InstallRun>;
  readonly installedVersion: (dest: string) => Promise<string>;
  readonly dispose: () => void;
}

export async function createInstallerSandbox(version: string): Promise<InstallerSandbox> {
  const root = mkdtempSync(join(tmpdir(), "orca-494-install-gitleaks-"));
  const baseBin = join(root, "base-bin");
  buildBaseBin(baseBin);
  const fakeTools = join(root, "fake-tools.mjs");
  writeFileSync(fakeTools, FAKE_TOOLS_SOURCE);
  const goodPayload = await buildPayload(root, "official-stand-in", version);
  const tamperedPayload = await buildPayload(root, "tampered", version);
  const goodSha256 = createHash("sha256").update(readFileSync(goodPayload)).digest("hex");
  let count = 0;

  async function run(scenario: InstallScenario): Promise<InstallRun> {
    count += 1;
    const dir = join(root, `scenario-${String(count)}`);
    const bin = join(dir, "bin");
    const dest = join(dir, "dest");
    const home = join(dir, "home");
    for (const sub of [bin, dest, home]) mkdirSync(sub, { recursive: true });
    const log = join(dir, "calls.log");
    writeFileSync(log, "");
    const configPath = join(dir, "config.json");
    const payload = scenario.payload === "tampered" ? tamperedPayload : goodPayload;
    const { kernel, machine } = scenario.platform;
    writeFileSync(configPath, JSON.stringify({ kernel, machine, log, payload, oracleFrom: goodSha256, oracleTo: scenario.officialSha256 }));
    for (const tool of ["uname", "curl", ...scenario.hashTools]) {
      const wrapper = join(bin, tool);
      const quoted = [process.execPath, fakeTools, configPath].map(shQuote).join(" ");
      writeFileSync(wrapper, `#!/bin/sh\nexec ${quoted} ${tool} "$@"\n`);
      chmodSync(wrapper, 0o755);
    }
    const env = { ...process.env, PATH: [bin, baseBin].join(delimiter), HOME: home };
    const res = await spawnCollect(INSTALL_SCRIPT, [dest], env, dir);
    const calls = readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0);
    const downloads = calls.filter((line) => line.startsWith("curl ")).map((line) => line.slice("curl ".length));
    return { ...res, dest, downloads, calls };
  }

  async function installedVersion(dest: string): Promise<string> {
    const res = await spawnCollect(join(dest, "gitleaks"), ["version"], process.env, dest);
    return res.stdout.trim();
  }

  function dispose(): void {
    rmSync(root, { recursive: true, force: true });
  }

  return { run, installedVersion, dispose };
}
