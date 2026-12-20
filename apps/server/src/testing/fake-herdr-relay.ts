export interface FakeHcRelayOptions {
  readonly envDumpFile?: string;
  readonly envDumpVar?: string;
  readonly pidFile?: string;
  readonly holdSigtermFile?: string;
  readonly sigtermTrappedFile?: string;
  readonly sigtermHoldTickFile?: string;
}

function buildRelayFsPrelude(options: FakeHcRelayOptions): readonly string[] {
  const needsFs = options.envDumpFile !== undefined
    || options.pidFile !== undefined
    || options.holdSigtermFile !== undefined;
  if (!needsFs) return [];
  const lines = ['const { appendFileSync, existsSync, renameSync, writeFileSync } = require("node:fs");'];
  if (options.pidFile !== undefined) {
    lines.push(`appendFileSync(${JSON.stringify(options.pidFile)}, String(process.pid) + "\\n");`);
  }
  if (options.envDumpFile !== undefined) {
    const envVar = options.envDumpVar ?? "HC_SESSION";
    const targetLiteral = JSON.stringify(options.envDumpFile);
    lines.push(
      `const envTmp = ${targetLiteral} + "." + String(process.pid) + ".tmp";`,
      `writeFileSync(envTmp, process.env[${JSON.stringify(envVar)}] ?? "", "utf8");`,
      `renameSync(envTmp, ${targetLiteral});`,
    );
  }
  return lines;
}

function buildRelayHoldSigtermLines(options: FakeHcRelayOptions): readonly string[] {
  if (options.holdSigtermFile === undefined) {
    return [
      "const finish = (code) => { socket.destroy(); process.exit(code); };",
      'socket.on("close", () => process.exit(0));',
    ];
  }
  const trappedLiteral = options.sigtermTrappedFile === undefined
    ? "null"
    : JSON.stringify(options.sigtermTrappedFile);
  const holdTickLiteral = options.sigtermHoldTickFile === undefined
    ? "null"
    : JSON.stringify(options.sigtermHoldTickFile);
  return [
    `const holdSigtermFile = ${JSON.stringify(options.holdSigtermFile)};`,
    `const sigtermTrappedFile = ${trappedLiteral};`,
    `const sigtermHoldTickFile = ${holdTickLiteral};`,
    "const isHolding = () => existsSync(holdSigtermFile);",
    "let waitingForRelease = false;",
    "const releaseWhenRemoved = () => {",
    "  if (waitingForRelease) return;",
    "  waitingForRelease = true;",
    "  const poll = setInterval(() => {",
    "    if (!isHolding()) { clearInterval(poll); socket.destroy(); process.exit(0); }",
    '    if (sigtermHoldTickFile !== null) appendFileSync(sigtermHoldTickFile, "1\\n");',
    "  }, 10);",
    "};",
    'process.on("SIGTERM", () => {',
    '  if (sigtermTrappedFile !== null) appendFileSync(sigtermTrappedFile, String(process.pid) + "\\n");',
    "  if (isHolding()) { releaseWhenRemoved(); return; }",
    "  socket.destroy();",
    "  process.exit(0);",
    "});",
    "const finish = (code) => { socket.destroy(); if (isHolding()) { releaseWhenRemoved(); return; } process.exit(code); };",
    'socket.on("close", () => finish(0));',
  ];
}

export function buildFakeHcRelayScript(port: number, options: FakeHcRelayOptions = {}): string {
  return [
    "#!/usr/bin/env node",
    'const { connect } = require("node:net");',
    ...buildRelayFsPrelude(options),
    `const socket = connect({ host: "127.0.0.1", port: ${String(port)} });`,
    ...buildRelayHoldSigtermLines(options),
    'process.stdin.on("error", () => finish(0));',
    'process.stdout.on("error", () => finish(0));',
    'socket.on("error", () => finish(1));',
    "process.stdin.pipe(socket);",
    "socket.pipe(process.stdout);",
    "",
  ].join("\n");
}
