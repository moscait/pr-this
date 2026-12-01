import type { DiffHunk, DiffLine } from '../shared/types';

export type Utf16Encoding = 'utf-16le' | 'utf-16be';

export interface DecodedText {
  text: string;
  encoding: Utf16Encoding | 'utf-8';
}

/** Maximum byte size of a single blob read when attempting UTF-16 text decoding (2 MB ≈ 1M chars). */
export const MAX_UTF16_BYTES = 2 * 1024 * 1024;
/** Maximum number of binary-flagged files inspected for UTF-16 text per session. */
export const MAX_UTF16_FILES = 100;
/** Maximum Myers edit distance before falling back to a single replace hunk. */
const MAX_MYERS_D = 1500;

function looksLikeText(text: string): boolean {
  const sampleLen = Math.min(text.length, 8192);
  let control = 0;
  for (let i = 0; i < sampleLen; i++) {
    const c = text.charCodeAt(i);
    if (c === 0) return false;
    if (c < 0x20 && c !== 9 && c !== 10 && c !== 12 && c !== 13) control++;
  }
  return sampleLen === 0 || control / sampleLen < 0.01;
}

function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Decode a buffer that starts with a UTF-16 LE (`FF FE`) or UTF-16 BE (`FE FF`) BOM.
 * Returns `undefined` if the buffer is not valid UTF-16 text (e.g. UTF-32 LE or binary data).
 */
export function decodeUtf16Buffer(buf: Buffer): { text: string; encoding: Utf16Encoding } | undefined {
  if (buf.length < 2 || buf.length % 2 !== 0) return undefined;
  const b0 = buf[0];
  const b1 = buf[1];
  if (b0 === 0xff && b1 === 0xfe) {
    // Reject UTF-32 LE BOM (FF FE 00 00).
    if (buf.length >= 4 && buf[2] === 0x00 && buf[3] === 0x00) return undefined;
    const text = buf.subarray(2).toString('utf16le');
    if (!looksLikeText(text)) return undefined;
    return { text: normalizeEol(text), encoding: 'utf-16le' };
  }
  if (b0 === 0xfe && b1 === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    body.swap16();
    const text = body.toString('utf16le');
    if (!looksLikeText(text)) return undefined;
    return { text: normalizeEol(text), encoding: 'utf-16be' };
  }
  return undefined;
}

/**
 * Decode a buffer as UTF-16 (with BOM) or UTF-8 (without NUL bytes).
 * Useful when comparing two sides of a file where one side is UTF-16 and the other may be UTF-8.
 */
export function decodeTextBuffer(buf: Buffer): DecodedText | undefined {
  const u16 = decodeUtf16Buffer(buf);
  if (u16) return u16;
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return undefined;
  }
  const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = (hasUtf8Bom ? buf.subarray(3) : buf).toString('utf8');
  if (!looksLikeText(text)) return undefined;
  return { text: normalizeEol(text), encoding: 'utf-8' };
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

type Op =
  | { kind: 'ctx'; oldIdx: number; newIdx: number }
  | { kind: 'del'; oldIdx: number }
  | { kind: 'add'; newIdx: number };

function myersDiff(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_MYERS_D);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];

  let foundD = -1;
  outer: for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) {
        x = 0;
      } else if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        trace.push(v.slice(offset - d, offset + d + 1));
        break outer;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }

  if (foundD < 0) {
    // Edit distance exceeded MAX_MYERS_D; fall back to a clean replace block.
    const fallback: Op[] = [];
    for (let i = 0; i < n; i++) fallback.push({ kind: 'del', oldIdx: i });
    for (let j = 0; j < m; j++) fallback.push({ kind: 'add', newIdx: j });
    return fallback;
  }

  const rev: Op[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d >= 1; d--) {
    const prevV = trace[d - 1];
    const prevOffset = d - 1;
    const k = x - y;
    const prevK = k === -d || (k !== d && prevV[k - 1 + prevOffset] < prevV[k + 1 + prevOffset]) ? k + 1 : k - 1;
    const prevX = prevV[prevK + prevOffset];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ kind: 'ctx', oldIdx: x - 1, newIdx: y - 1 });
      x--;
      y--;
    }
    if (x > prevX) rev.push({ kind: 'del', oldIdx: prevX });
    else if (y > prevY) rev.push({ kind: 'add', newIdx: prevY });
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    rev.push({ kind: 'ctx', oldIdx: x - 1, newIdx: y - 1 });
    x--;
    y--;
  }
  rev.reverse();
  return rev;
}

const formatSpan = (start: number, count: number) => (count === 1 ? `${start}` : `${start},${count}`);

/**
 * Compute unified diff hunks (with 3 context lines) in memory for decoded UTF-16 text files.
 */
export function diffLinesToHunks(
  beforeText: string | undefined,
  afterText: string | undefined,
  contextLines = 3,
): { hunks: DiffHunk[]; additions: number; deletions: number } {
  if (beforeText === undefined && afterText === undefined) {
    return { hunks: [], additions: 0, deletions: 0 };
  }

  if (beforeText === undefined) {
    const newArr = splitLines(afterText!);
    if (!newArr.length) return { hunks: [], additions: 0, deletions: 0 };
    const lines: DiffLine[] = newArr.map((text, i) => ({ kind: 'add', text, newLine: i + 1 }));
    return {
      hunks: [
        {
          index: 1,
          header: `@@ -0,0 +${formatSpan(1, newArr.length)} @@`,
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: newArr.length,
          lines,
        },
      ],
      additions: newArr.length,
      deletions: 0,
    };
  }

  if (afterText === undefined) {
    const oldArr = splitLines(beforeText);
    if (!oldArr.length) return { hunks: [], additions: 0, deletions: 0 };
    const lines: DiffLine[] = oldArr.map((text, i) => ({ kind: 'del', text, oldLine: i + 1 }));
    return {
      hunks: [
        {
          index: 1,
          header: `@@ -${formatSpan(1, oldArr.length)} +0,0 @@`,
          oldStart: 1,
          oldLines: oldArr.length,
          newStart: 0,
          newLines: 0,
          lines,
        },
      ],
      additions: 0,
      deletions: oldArr.length,
    };
  }

  const oldArr = splitLines(beforeText);
  const newArr = splitLines(afterText);

  let prefix = 0;
  const minLen = Math.min(oldArr.length, newArr.length);
  while (prefix < minLen && oldArr[prefix] === newArr[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldArr[oldArr.length - 1 - suffix] === newArr[newArr.length - 1 - suffix]
  ) {
    suffix++;
  }

  if (prefix + suffix === oldArr.length && oldArr.length === newArr.length) {
    return { hunks: [], additions: 0, deletions: 0 };
  }

  const midOld = oldArr.slice(prefix, oldArr.length - suffix);
  const midNew = newArr.slice(prefix, newArr.length - suffix);
  const midOps = myersDiff(midOld, midNew);

  const allLines: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    allLines.push({ kind: 'ctx', text: oldArr[i], oldLine: i + 1, newLine: i + 1 });
  }
  let additions = 0;
  let deletions = 0;
  for (const op of midOps) {
    if (op.kind === 'ctx') {
      allLines.push({
        kind: 'ctx',
        text: midOld[op.oldIdx],
        oldLine: prefix + op.oldIdx + 1,
        newLine: prefix + op.newIdx + 1,
      });
    } else if (op.kind === 'del') {
      deletions++;
      allLines.push({ kind: 'del', text: midOld[op.oldIdx], oldLine: prefix + op.oldIdx + 1 });
    } else {
      additions++;
      allLines.push({ kind: 'add', text: midNew[op.newIdx], newLine: prefix + op.newIdx + 1 });
    }
  }
  const suffixOldStart = oldArr.length - suffix;
  const suffixNewStart = newArr.length - suffix;
  for (let i = 0; i < suffix; i++) {
    allLines.push({
      kind: 'ctx',
      text: oldArr[suffixOldStart + i],
      oldLine: suffixOldStart + i + 1,
      newLine: suffixNewStart + i + 1,
    });
  }

  // Group changed lines with surrounding context into unified diff hunks.
  const ranges: [number, number][] = [];
  for (let i = 0; i < allLines.length; i++) {
    if (allLines[i].kind === 'ctx') continue;
    const start = Math.max(0, i - contextLines);
    const end = Math.min(allLines.length - 1, i + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: DiffHunk[] = ranges.map(([start, end], idx) => {
    const slice = allLines.slice(start, end + 1);
    let oldCount = 0;
    let newCount = 0;
    let oldStart = 0;
    let newStart = 0;
    for (const l of slice) {
      if (l.kind !== 'add') {
        if (!oldStart && l.oldLine !== undefined) oldStart = l.oldLine;
        oldCount++;
      }
      if (l.kind !== 'del') {
        if (!newStart && l.newLine !== undefined) newStart = l.newLine;
        newCount++;
      }
    }
    return {
      index: idx + 1,
      header: `@@ -${formatSpan(oldStart, oldCount)} +${formatSpan(newStart, newCount)} @@`,
      oldStart,
      oldLines: oldCount,
      newStart,
      newLines: newCount,
      lines: slice,
    };
  });

  return { hunks, additions, deletions };
}
