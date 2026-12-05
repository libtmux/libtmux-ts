import { scheduler } from "node:timers/promises";
import type { PaneRef } from "../../common.js";
import { TmuxTransportError, UnsupportedCellCaptureError } from "../../errors.js";
import type { Pane } from "../../pane.js";
import type { AbortLike, CaptureCellsOptions, PaneCell, PaneCellCapture } from "../../types.js";
import {
  logicalRefForHandle,
  originGraphForHandle,
  runtimeForHandle,
} from "../runtime/live_handle.js";
import { runCommandBytes } from "./command.js";

const QUALIFIED_RELEASES = new Set(["3.8", "3.8a"]);
const DEFAULT_MAX_CELLS = 16_384;
const MAX_CELLS = 65_536;
const MAX_PARSE_BYTES = 8 * 1024 * 1024;
const CELLS_PER_TURN = 512;
const LIMIT_RECORD = "libtmux-cell-limit";
const GRID = /^G (\d+)x(\d+) \((\d+)\/(\d+)\)$/u;
const LINE =
  /^\tL (\d+) \((-|\d+)\) flags=[A-Z_,0-9-]+\[[\da-f]+\] \d+\/\d+(?: osc133=\d+,\d+,\d+,\d+,\d+)?$/u;
const COLOUR = String.raw`([^\s[]+)\[([\da-f]{1,8})\]`;
const CELL = new RegExp(
  String.raw`^\t\tC (\d+),(\d+) data=\((\d+),(\d+),(.*?)\) ` +
    String.raw`flags=[A-Z_,0-9-]+\[([\da-f]{1,8})\] attr=[A-Z_,0-9-]+\[([\da-f]{1,8})\] ` +
    `fg=${COLOUR} bg=${COLOUR} us=${COLOUR} link=(.*) linkid=(.*)$`,
  "u",
);
const PADDING_FLAG = 0x04;
const ESCAPES = new Map([
  [92, 92],
  [97, 7],
  [98, 8],
  [101, 27],
  [102, 12],
  [110, 10],
  [114, 13],
  [115, 32],
  [116, 9],
  [118, 11],
]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

function invalid(record: string): UnsupportedCellCaptureError {
  return new UnsupportedCellCaptureError(`tmux cell export has an invalid ${record} record`);
}

function decode(bytes: Uint8Array, record: string): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw invalid(record);
  }
}

/** Undo the VIS_OCTAL and VIS_CSTYLE escaping counted in tmux's glyph byte length. */
function unvis(text: string): Uint8Array {
  const bytes = encoder.encode(text);
  let end = 0;
  for (let offset = 0; offset < bytes.length; offset += 1) {
    const byte = bytes[offset]!;
    if (byte !== 92) {
      bytes[end++] = byte;
      continue;
    }
    const first = bytes[++offset]!;
    const short = ESCAPES.get(first);
    if (short !== undefined) {
      bytes[end++] = short;
      continue;
    }
    const second = bytes[offset + 1]!;
    const third = bytes[offset + 2]!;
    if (first >= 48 && first <= 51 && second >= 48 && second <= 55 && third >= 48 && third <= 55) {
      bytes[end++] = (first - 48) * 64 + (second - 48) * 8 + third - 48;
      offset += 2;
    } else if (first === 48) {
      bytes[end++] = 0;
    } else {
      throw invalid("escape");
    }
  }
  return bytes.subarray(0, end);
}

function parseCell(record: string, row: number, column: number, columns: number): PaneCell {
  const match = CELL.exec(record);
  if (match === null || Number(match[1]) !== row || Number(match[2]) !== column) {
    throw invalid("cell");
  }
  const [
    ,
    ,
    ,
    rawWidth,
    rawSize,
    rawGlyph,
    rawFlags,
    rawAttributes,
    foreground,
    foregroundValue,
    background,
    backgroundValue,
    underline,
    underlineValue,
    rawUri,
    rawId,
  ] = match;
  if (rawUri!.includes(" linkid=")) throw invalid("hyperlink");
  const glyph = unvis(rawGlyph!);
  const reportedWidth = Number(rawWidth);
  if (glyph.length !== Number(rawSize) || glyph.length > 32 || reportedWidth > 255) {
    throw invalid("glyph");
  }
  const flags = Number.parseInt(rawFlags!, 16);
  const attributes = Number.parseInt(rawAttributes!, 16);
  const continuation = (flags & PADDING_FLAG) !== 0;
  const width = continuation ? 0 : reportedWidth;
  return Object.freeze<PaneCell>({
    glyph: continuation ? "" : decode(glyph, "glyph"),
    width,
    continuation,
    clipped: width > columns - column,
    flags,
    attributes,
    foreground: Object.freeze({ name: foreground!, value: Number.parseInt(foregroundValue!, 16) }),
    background: Object.freeze({ name: background!, value: Number.parseInt(backgroundValue!, 16) }),
    underline: Object.freeze({ name: underline!, value: Number.parseInt(underlineValue!, 16) }),
    link: Object.freeze({
      uri: decode(unvis(rawUri!), "hyperlink"),
      id: decode(unvis(rawId!), "hyperlink"),
    }),
  });
}

function checkCaptureSignal(signal: AbortLike | undefined): void {
  if (signal?.aborted === true) {
    throw new TmuxTransportError("cell capture cancelled", {
      cause: signal.reason,
      delivery: "replied",
      kind: "cancelled",
      subcommand: "capture-pane",
    });
  }
}

/** Validate the diagnostic grammar before accepting any grid as a sample. */
export async function parsePaneCells(
  output: Uint8Array,
  target: PaneRef,
  maxCells: number,
  signal?: AbortLike,
): Promise<PaneCellCapture> {
  checkCaptureSignal(signal);
  if (output.byteLength > MAX_PARSE_BYTES) throw new RangeError("tmux cell export exceeds 8 MiB");
  const records = decode(output, "UTF-8").split("\n");
  if (records.at(-1) === "") records.pop();
  if (records.length === 1 && records[0] === LIMIT_RECORD) {
    throw new RangeError("tmux cell export exceeds maxCells, including history");
  }
  const [alternate, header] = records;
  const grid = GRID.exec(header ?? "");
  if (grid === null || (alternate !== "0" && alternate !== "1")) throw invalid("grid header");
  const columns = Number(grid[1]);
  const height = Number(grid[2]);
  const historyRows = Number(grid[3]);
  const historyLimit = Number(grid[4]);
  if (columns < 1 || height < 1 || historyRows > historyLimit) throw invalid("dimensions");
  const totalRows = historyRows + height;
  if (columns * totalRows > maxCells) {
    throw new RangeError("tmux cell export exceeds maxCells, including history");
  }
  if (records.length !== 2 + totalRows * (columns + 1)) throw invalid("grid length");
  const rows: (readonly PaneCell[])[] = [];
  let next = 2;
  let cellsThisTurn = 0;
  for (let row = 0; row < totalRows; row += 1) {
    const line = LINE.exec(records[next++]!);
    const expected = row < historyRows ? "-" : String(row - historyRows);
    if (line === null || Number(line[1]) !== row || line[2] !== expected) throw invalid("line");
    const visible: PaneCell[] = [];
    for (let column = 0; column < columns; column += 1) {
      if (cellsThisTurn === CELLS_PER_TURN) {
        // eslint-disable-next-line no-await-in-loop -- Yield between bounded slices of cell work.
        await scheduler.yield();
        checkCaptureSignal(signal);
        cellsThisTurn = 0;
      }
      cellsThisTurn += 1;
      const cell = parseCell(records[next++]!, row, column, columns);
      if (row >= historyRows) visible.push(cell);
    }
    if (row >= historyRows) rows.push(Object.freeze(visible));
  }
  return Object.freeze<PaneCellCapture>({
    target,
    columns,
    historyRows,
    rows: Object.freeze(rows),
    alternateScreen: alternate === "1",
  });
}

export async function capturePaneCells(
  pane: Pane,
  options: CaptureCellsOptions = {},
): Promise<PaneCellCapture> {
  const maxCells = options.maxCells ?? DEFAULT_MAX_CELLS;
  if (!Number.isSafeInteger(maxCells) || maxCells < 1 || maxCells > MAX_CELLS) {
    throw new TypeError(`maxCells must be an integer from 1 to ${String(MAX_CELLS)}`);
  }
  const runtime = runtimeForHandle(pane);
  const { daemon, tmuxVersion } = originGraphForHandle(pane).capture;
  if (runtime.engine !== undefined) {
    throw new UnsupportedCellCaptureError(
      "cell capture requires the bounded built-in command engine",
    );
  }
  if (tmuxVersion === undefined || !QUALIFIED_RELEASES.has(tmuxVersion)) {
    throw new UnsupportedCellCaptureError(
      `cell capture needs the tmux 3.8 or 3.8a grid format (reported ${tmuxVersion ?? "unknown"})`,
    );
  }
  const target = logicalRefForHandle(pane);
  if (target.kind !== "pane") throw new TypeError("cell capture requires a pane handle");
  const { id } = target;
  // -R always exports history. Guard the size in tmux before it builds the dump.
  const cells = "#{e|*|0:#{pane_width},#{e|+|0:#{pane_height},#{history_size}}}";
  const output = await runCommandBytes(
    runtime,
    [
      "if-shell",
      "-F",
      "-t",
      id,
      `#{e|<=:${cells},${String(maxCells)}}`,
      `display-message -p -t ${id} "#{alternate_on}"; capture-pane -p -R -t ${id}`,
      `display-message -p ${LIMIT_RECORD}`,
    ],
    { ...options, daemon },
  );
  return parsePaneCells(output, target, maxCells, options.signal);
}
