import { findEcho, type liveEchoRecords, type RecentEcho } from "./pane_echo.js";

interface Range {
  readonly start: number;
  readonly end: number;
}

interface Mask extends Range {
  readonly text: string;
  readonly submission: RecentEcho | undefined;
}

interface Sample {
  readonly lines: readonly string[];
  readonly starts: readonly number[];
  readonly masks: readonly Mask[];
  readonly pending: string;
  readonly recent: readonly RecentEcho[];
  readonly text: string;
}

export interface ScreenChange {
  readonly output: string;
  readonly text: string;
  includes(start: number, end: number): boolean;
  excerpt(): string | undefined;
}

/** Number of leading rows that could have scrolled up from the previous capture. */
function scrolledRows(previous: readonly string[], current: readonly string[]): number {
  // The prefix table lets repeated rows fall back to a shorter overlap in linear time.
  const prefixes = new Uint32Array(current.length);
  let length = 0;
  for (let index = 1; index < current.length; index += 1) {
    while (length > 0 && current[index] !== current[length]) length = prefixes[length - 1]!;
    if (current[index] === current[length]) length += 1;
    prefixes[index] = length;
  }
  length = 0;
  for (const row of previous) {
    while (length > 0 && row !== current[length]) length = prefixes[length - 1]!;
    if (row === current[length]) length += 1;
  }
  return length;
}

/** Pair each current row with at most one previous row. */
function pairRows(previous: readonly string[], current: readonly string[]) {
  const used = new Set<number>();
  const overlap = scrolledRows(previous, current);
  const pairs = current.map((row, index) => {
    const oldIndex = previous.length - overlap + index;
    if (index < overlap) {
      used.add(oldIndex);
      return oldIndex;
    }
    if (previous[index] === row && !used.has(index)) {
      used.add(index);
      return index;
    }
    return undefined;
  });
  const unpaired = new Map<string, number[]>();
  for (let index = previous.length - 1; index >= 0; index -= 1) {
    if (used.has(index)) continue;
    const row = previous[index]!;
    const indices = unpaired.get(row);
    if (indices === undefined) unpaired.set(row, [index]);
    else indices.push(index);
  }
  for (const [index, row] of current.entries()) {
    if (pairs[index] !== undefined) continue;
    const oldIndex = unpaired.get(row)?.pop();
    if (oldIndex === undefined) continue;
    pairs[index] = oldIndex;
    used.add(oldIndex);
  }
  // Allow an in-place edit to preserve text before and after its changed span.
  return pairs.map(
    (pair, index) => pair ?? (index >= previous.length || used.has(index) ? undefined : index),
  );
}

function splitsCodePoint(text: string, offset: number): boolean {
  return offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xffff;
}

function changedRange(previous: string, current: string, offset: number): Range {
  const shared = Math.min(previous.length, current.length);
  let prefix = 0;
  while (prefix < shared && previous[prefix] === current[prefix]) prefix += 1;
  if (splitsCodePoint(current, prefix)) prefix -= 1;
  let end = current.length;
  let before = previous.length;
  while (end > prefix && before > prefix && current[end - 1] === previous[before - 1]) {
    end -= 1;
    before -= 1;
  }
  if (splitsCodePoint(current, end)) end += 1;
  return { start: offset + prefix, end: offset + end };
}

/** First range ending after the given offset. The ranges are sorted and disjoint. */
function rangeIndex(ranges: readonly Range[], offset: number): number {
  let start = 0;
  let end = ranges.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (ranges[middle]!.end <= offset) start = middle + 1;
    else end = middle;
  }
  return start;
}

function overlaps(ranges: readonly Range[], start: number, end: number): boolean {
  const first = ranges[rangeIndex(ranges, start)];
  return start < end && first !== undefined && first.start < end;
}

/** Keep the offsets of changed characters as attributed echo spans are removed. */
function withoutMaskedEchoes(text: string, changed: readonly Range[], masks: readonly Mask[]) {
  if (masks.length === 0) return { text, changed };
  const segments: string[] = [];
  const ranges: Range[] = [];
  let from = 0;
  let kept = 0;
  let index = 0;
  function keepThrough(end: number): void {
    segments.push(text.slice(from, end));
    for (; index < changed.length && changed[index]!.start < end; index += 1) {
      const range = changed[index]!;
      const start = Math.max(range.start, from);
      const stop = Math.min(range.end, end);
      if (start < stop) ranges.push({ start: kept + start - from, end: kept + stop - from });
      if (range.end > end) break;
    }
    kept += end - from;
  }
  for (const mask of masks) {
    keepThrough(mask.start);
    from = mask.end;
  }
  keepThrough(text.length);
  return { text: segments.join(""), changed: ranges };
}

function rowAt(starts: readonly number[], offset: number): number {
  let first = 0;
  let last = starts.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (starts[middle]! <= offset) first = middle + 1;
    else last = middle;
  }
  return first - 1;
}

function submissionText(text: string): string {
  // A grid has no submission newline at its last nonblank row.
  return text.replace(/(?:\r?\n|\r)$/u, "");
}

/** Attribute only visible changes across consecutive captures of one pane. */
export class PollingScreen {
  #previous: Sample | undefined;
  #claimed = new WeakSet<RecentEcho>();

  observe(lines: readonly string[], echoes: ReturnType<typeof liveEchoRecords>): ScreenChange {
    const previous = this.#previous;
    const oldLines = previous?.lines ?? [];
    if (
      previous !== undefined &&
      previous.pending === echoes.pending &&
      previous.recent.length === echoes.recent.length &&
      previous.recent.every((entry, index) => entry === echoes.recent[index]) &&
      lines.length === oldLines.length &&
      lines.every((line, index) => line === oldLines[index])
    ) {
      return {
        output: previous.text,
        text: "",
        includes: () => false,
        excerpt: () => undefined,
      };
    }
    const pairs = pairRows(oldLines, lines);
    const starts: number[] = [];
    const currentRows = new Map<number, number>();
    const changed: Range[] = [];
    let offset = 0;
    for (const [index, row] of lines.entries()) {
      const pair = pairs[index];
      const old = pair === undefined ? "" : (oldLines[pair] ?? "");
      starts.push(offset);
      const range = changedRange(old, row, offset);
      if (range.start < range.end) changed.push(range);
      if (pair !== undefined) currentRows.set(pair, index);
      offset += row.length + 1;
    }
    const text = lines.join("\n");
    let masks: Mask[] = [];
    if (previous !== undefined) {
      for (const mask of previous.masks) {
        const oldRow = rowAt(previous.starts, mask.start);
        const row = currentRows.get(oldRow);
        if (row === undefined) continue;
        const start = starts[row]! + mask.start - previous.starts[oldRow]!;
        if (!text.startsWith(mask.text, start) || findEcho(text, mask.text, start) !== start) {
          continue;
        }
        let submission = mask.submission;
        if (submission === undefined && echoes.pending !== mask.text) {
          submission = echoes.recent.find(
            (entry) => !this.#claimed.has(entry) && submissionText(entry.text) === mask.text,
          );
          if (submission === undefined) continue;
          this.#claimed.add(submission);
        }
        masks.push({ start, end: start + mask.text.length, text: mask.text, submission });
      }
      masks.sort((left, right) => left.start - right.start);
      let end = 0;
      masks = masks.filter((mask) => {
        if (mask.start < end) return false;
        end = mask.end;
        return true;
      });
    }
    for (const submission of echoes.recent) {
      if (this.#claimed.has(submission)) continue;
      if (this.#claim(text, changed, masks, submissionText(submission.text), submission)) {
        this.#claimed.add(submission);
      }
    }
    if (echoes.pending !== "" && !masks.some((mask) => mask.submission === undefined)) {
      this.#claim(text, changed, masks, echoes.pending, undefined);
    }
    this.#previous = {
      lines,
      starts,
      masks,
      pending: echoes.pending,
      recent: [...echoes.recent],
      text,
    };
    const visible = withoutMaskedEchoes(text, changed, masks);
    const last = visible.changed.at(-1);
    return {
      output: text,
      text: last === undefined ? "" : visible.text,
      includes: (start, end) => overlaps(visible.changed, start, end),
      excerpt: () => {
        if (last === undefined) return undefined;
        let start = Math.max(last.start, last.end - 80);
        if (splitsCodePoint(visible.text, start)) start += 1;
        return visible.text.slice(start, last.end);
      },
    };
  }

  #claim(
    text: string,
    changed: readonly Range[],
    masks: Mask[],
    echo: string,
    submission: RecentEcho | undefined,
  ): boolean {
    for (
      let start = findEcho(text, echo, 0);
      start !== -1;
      start = findEcho(text, echo, start + 1)
    ) {
      const end = start + echo.length;
      if (!overlaps(changed, start, end) || overlaps(masks, start, end)) continue;
      masks.splice(rangeIndex(masks, start), 0, { start, end, text: echo, submission });
      return true;
    }
    return false;
  }
}
