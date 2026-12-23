import { readFileSync } from "node:fs";
import { join } from "node:path";

// Terminal screens of a hand-started Claude Code (no hooks), 2.1.357 for `single-marked-descriptions` and 2.1.356 for
// all the others, recorded with `hc read` on 2026-12-23 and kept
// in claude-screens/*.txt. Only the home path, the plan name and the login reminder were taken out; the narrow ones
// come from a 46 column terminal, the short ones from 14, 12 and 9 rows. Screens of one conversation share their upper
// part: a line `@@ single 3-12` stands for lines 3 to 12 of the screen `single`, so nothing is kept twice.
//
// RecordedClaudeTerminal plays such screens in order and reacts to keys the way the recorded picker did: `up` on the
// first row wraps to the last one, `down` stops at the last one, `space` flips a checkbox, `enter` takes the row under
// the cursor and shows the next screen. Every other key, and any key on a screen without a picker, does nothing here
// and is kept as a stray key.

const SHARED_LINES_RE = /^@@ (\S+) (\d+)-(\d+)$/u;

function screenLines(name: string): readonly string[] {
  const text = readFileSync(join(import.meta.dirname, "claude-screens", `${name}.txt`), "utf8").replace(/\n$/u, "");
  return text.split("\n").flatMap((line) => {
    const [, from, first, last] = SHARED_LINES_RE.exec(line) ?? [];
    return from === undefined ? [line] : screenLines(from).slice(Number(first) - 1, Number(last));
  });
}

/** One recorded screen, exactly as the terminal shows it (no trailing newline). */
export function claudeScreen(name: string): string {
  return screenLines(name).join("\n");
}

const RULE_RE = /^─{20,}$/u;
const STOP_RE = /^( {0,2})([❯ ]) (?:\d+\. |\s*(?:Submit|Next)$)/u;
const CHECKBOX_RE = /\[[ ✔]\]/u;

/** Line numbers of the rows the cursor can stand on: the ones below the last full-width rule that has any. */
export function pickerStops(screen: string): readonly number[] {
  const lines = screen.split("\n");
  const stops = lines.flatMap((line, at) => (STOP_RE.test(line) ? [at] : []));
  const first = stops.findLast((at) => /^[ ❯]*1\. /u.test(lines[at] ?? ""));
  if (first === undefined || lines.slice(first).some((line) => line.startsWith("●") || /^❯\s*$/u.test(line))) return [];
  const topRule = lines.slice(0, first).findLastIndex((line) => RULE_RE.test(line));
  return stops.filter((at) => at > topRule && at >= first);
}

export interface TakenRow {
  /** 0-based row the cursor stood on when `enter` was pressed. */
  readonly stop: number;
  /** 0-based rows whose checkbox was ticked at that moment. */
  readonly ticked: readonly number[];
}

function withCursor(line: string, on: boolean): string {
  const column = STOP_RE.exec(line)?.[1]?.length ?? 0;
  return `${line.slice(0, column)}${on ? "❯" : " "}${line.slice(column + 1)}`;
}

export class RecordedClaudeTerminal {
  private readonly upcoming: string[];
  private current: string;
  private readonly takenRows: TakenRow[] = [];
  private readonly pressedKeys: string[] = [];
  private readonly strayKeys: string[] = [];

  constructor(screens: readonly string[]) {
    this.current = screens[0] ?? "";
    this.upcoming = screens.slice(1);
  }

  screen(): string {
    return this.current;
  }

  /** Someone changed what the terminal shows without the board (answered there, a new card, another conversation). */
  show(...screens: readonly string[]): void {
    this.current = screens[0] ?? "";
    this.upcoming.splice(0, this.upcoming.length, ...screens.slice(1));
  }

  taken(): readonly TakenRow[] {
    return [...this.takenRows];
  }

  keys(): readonly string[] {
    return [...this.pressedKeys];
  }

  stray(): readonly string[] {
    return [...this.strayKeys];
  }

  press(key: string): void {
    this.pressedKeys.push(key);
    const lines = this.current.split("\n");
    const stops = pickerStops(this.current);
    const cursor = stops.findIndex((at) => (lines[at] ?? "").includes("❯"));
    const row = lines[stops[cursor] ?? -1];
    if (row === undefined) this.strayKeys.push(key);
    else if (key === "up") this.moveCursor(lines, stops, cursor, cursor === 0 ? stops.length - 1 : cursor - 1);
    else if (key === "down") this.moveCursor(lines, stops, cursor, Math.min(stops.length - 1, cursor + 1));
    else if (key === "space" && CHECKBOX_RE.test(row)) this.flip(lines, stops[cursor] ?? -1);
    else if (key === "enter" && !CHECKBOX_RE.test(row)) this.take(lines, stops, cursor);
    else this.strayKeys.push(key);
  }

  private moveCursor(lines: string[], stops: readonly number[], from: number, to: number): void {
    const fromLine = stops[from] ?? -1;
    const toLine = stops[to] ?? -1;
    lines[fromLine] = withCursor(lines[fromLine] ?? "", false);
    lines[toLine] = withCursor(lines[toLine] ?? "", true);
    this.current = lines.join("\n");
  }

  private flip(lines: string[], at: number): void {
    lines[at] = (lines[at] ?? "").replace(CHECKBOX_RE, (box) => (box === "[ ]" ? "[✔]" : "[ ]"));
    this.current = lines.join("\n");
  }

  private take(lines: readonly string[], stops: readonly number[], cursor: number): void {
    const ticked = stops.flatMap((at, stop) => ((lines[at] ?? "").includes("[✔]") ? [stop] : []));
    this.takenRows.push({ stop: cursor, ticked });
    this.current = this.upcoming.shift() ?? "";
  }
}
