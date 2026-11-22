export interface CascadeEditPlan {
  after: string;
  replacements: 1;
  matchStage: 3 | 4;
}

interface LineSpan {
  text: string;
  start: number;
  end: number;
}

const STAGE4_MIN_SCORE = 0.92;
const STAGE4_TIE_MARGIN = 0.05;
const STAGE4_MAX_OLD_LINES = 60;
const STAGE4_MAX_FILE_LINES = 5000;
const EPS = 1e-12;
const BOUND_EPS = 1e-9;

function parseFileLines(text: string): LineSpan[] {
  const lines: LineSpan[] = [];
  for (let i = 0; i < text.length; ) {
    let j = i;
    while (j < text.length && text[j] !== "\n" && text[j] !== "\r") j += 1;
    lines.push({ text: text.slice(i, j), start: i, end: j });
    if (j >= text.length) break;
    i = text[j] === "\r" && text[j + 1] === "\n" ? j + 2 : j + 1;
  }
  return lines;
}

function stripOneTrailingEol(text: string): { stripped: string; hadTrailingEol: boolean } {
  if (text.endsWith("\r\n") && text.length > 2) return { stripped: text.slice(0, -2), hadTrailingEol: true };
  if (text.endsWith("\n") && text.length > 1) return { stripped: text.slice(0, -1), hadTrailingEol: true };
  return { stripped: text, hadTrailingEol: false };
}

function splitNeedleAndNew(oldString: string, newString: string): { oldLines: string[]; newLines: string[] } {
  const { stripped: oldBody, hadTrailingEol } = stripOneTrailingEol(oldString);
  const oldLines = oldBody.split(/\r\n|\n/);
  if (newString === "") return { oldLines, newLines: hadTrailingEol ? [] : [""] };
  if (hadTrailingEol && (newString === "\n" || newString === "\r\n")) return { oldLines, newLines: [""] };
  const newBody = hadTrailingEol ? stripOneTrailingEol(newString).stripped : newString;
  return { oldLines, newLines: newBody.split(/\r\n|\n/) };
}

const isBlankLine = (line: string): boolean => line.replace(/[ \t]+$/, "").length === 0;

function leadingIndent(line: string): string {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return line.slice(0, i);
}

function commonPrefix(a: string, b: string): string {
  const limit = a.length < b.length ? a.length : b.length;
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return a.slice(0, i);
}

function commonIndentSlice(lines: readonly string[], start: number, count: number): string {
  let common: string | null = null;
  for (let k = 0; k < count; k += 1) {
    const line = lines[start + k]!;
    if (isBlankLine(line)) continue;
    const indent = leadingIndent(line);
    common = common === null ? indent : commonPrefix(common, indent);
    if (common.length === 0) break;
  }
  return common ?? "";
}

function normalizeStage3Needle(lines: readonly string[]): string[] {
  const common = commonIndentSlice(lines, 0, lines.length);
  return lines.map((line) => {
    const trimmed = line.replace(/[ \t]+$/, "");
    return trimmed.length === 0 ? "" : trimmed.slice(common.length);
  });
}

function reindentNewLines(newLines: readonly string[], baseIndent: string): string[] {
  const newCommon = commonIndentSlice(newLines, 0, newLines.length);
  return newLines.map((line) => (isBlankLine(line) ? "" : baseIndent + line.slice(newCommon.length)));
}

function applyWindowReplacement(
  before: string,
  fileLines: readonly LineSpan[],
  start: number,
  windowLen: number,
  reindented: readonly string[],
): string {
  const end = start + windowLen - 1;
  if (reindented.length === 0) {
    const endPos = fileLines[end]!.end;
    if (endPos < before.length) {
      const afterEol = before[endPos] === "\r" && before[endPos + 1] === "\n" ? endPos + 2 : endPos + 1;
      return before.slice(0, fileLines[start]!.start) + before.slice(afterEol);
    }
    return start > 0 ? before.slice(0, fileLines[start - 1]!.end) : "";
  }
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  return before.slice(0, fileLines[start]!.start) + reindented.join(eol) + before.slice(fileLines[end]!.end);
}

function tryStage3(
  before: string,
  fileLines: readonly LineSpan[],
  fileTexts: readonly string[],
  oldLines: readonly string[],
  newLines: readonly string[],
): CascadeEditPlan | null {
  const m = oldLines.length;
  const n = fileLines.length;
  if (m === 0 || m > n) return null;
  const fileTrimmed = fileTexts.map((l) => l.replace(/[ \t]+$/, ""));
  const oldRel = normalizeStage3Needle(oldLines);
  const firstOldRel = oldRel[0]!;
  const matches: Array<{ start: number; baseIndent: string }> = [];

  for (let start = 0; start <= n - m; start += 1) {
    if (!fileTrimmed[start]!.endsWith(firstOldRel)) continue;
    const common = commonIndentSlice(fileTexts, start, m);
    let ok = true;
    for (let k = 0; k < m; k += 1) {
      const fLine = fileTrimmed[start + k]!;
      const fRel = fLine.length === 0 ? "" : fLine.slice(common.length);
      if (fRel !== oldRel[k]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push({ start, baseIndent: common });
  }

  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(`old_string matches ${matches.length} regions at stage 3; add more context`);
  }
  const hit = matches[0]!;
  return {
    after: applyWindowReplacement(before, fileLines, hit.start, m, reindentNewLines(newLines, hit.baseIndent)),
    replacements: 1,
    matchStage: 3,
  };
}

let dpBuf = new Int32Array(256);
const myersPeq = new Int32Array(128 * 8);
const myersPv = new Int32Array(8);
const myersMv = new Int32Array(8);
const myersPh = new Int32Array(8);
const myersMh = new Int32Array(8);
const myersXv = new Int32Array(8);

function ensureDpBuf(size: number): Int32Array {
  if (dpBuf.length < size) dpBuf = new Int32Array(Math.max(size, dpBuf.length * 2));
  return dpBuf;
}

function myersAscii32(sA: string, sB: string, start: number, m: number, n: number): number {
  myersPeq.fill(0, 0, 128);
  for (let i = 0; i < m; i += 1) {
    const ch = sA.charCodeAt(start + i);
    if (ch >= 128) return -1;
    myersPeq[ch]! |= 1 << i;
  }
  let pv = m === 32 ? -1 : (-1 >>> (32 - m)) | 0;
  let mv = 0;
  const msb = 1 << (m - 1);
  let score = m;
  for (let j = 0; j < n; j += 1) {
    const ch = sB.charCodeAt(start + j);
    const eq = ch < 128 ? myersPeq[ch]! : 0;
    const xv = eq | mv;
    const xh = ((((eq & pv) + pv) | 0) ^ pv) | eq;
    let ph = mv | ~(xh | pv);
    let mh = pv & xh;
    if ((ph & msb) !== 0) score += 1;
    else if ((mh & msb) !== 0) score -= 1;
    ph = (ph << 1) | 1;
    mh = mh << 1;
    pv = mh | ~(xv | ph);
    mv = ph & xv;
  }
  return score;
}

function myersAsciiMulti(sA: string, sB: string, start: number, m: number, n: number): number {
  const words = (m + 31) >>> 5;
  if (words > 8) return -1;
  myersPeq.fill(0, 0, 128 * words);
  for (let i = 0; i < m; i += 1) {
    const ch = sA.charCodeAt(start + i);
    if (ch >= 128) return -1;
    myersPeq[ch * words + (i >>> 5)] |= 1 << (i & 31);
  }
  for (let w = 0; w < words; w += 1) {
    myersPv[w] = -1;
    myersMv[w] = 0;
  }
  const lastBits = m & 31;
  const lastMask = lastBits === 0 ? -1 : (-1 >>> (32 - lastBits)) | 0;
  const topW = words - 1;
  myersPv[topW] = lastMask;
  const msb = 1 << ((m - 1) & 31);
  let score = m;
  for (let j = 0; j < n; j += 1) {
    const ch = sB.charCodeAt(start + j);
    const chBase = ch < 128 ? ch * words : -1;
    let carryAdd = 0;
    for (let w = 0; w < words; w += 1) {
      const eq = chBase >= 0 ? myersPeq[chBase + w]! : 0;
      const pv = myersPv[w]!;
      const mv = myersMv[w]!;
      myersXv[w] = eq | mv;
      const u1 = ((eq & pv) >>> 0) + (pv >>> 0) + carryAdd;
      carryAdd = u1 >= 4294967296 ? 1 : 0;
      const xh = ((u1 | 0) ^ pv) | eq;
      myersPh[w] = mv | ~(xh | pv);
      myersMh[w] = pv & xh;
    }
    if ((myersPh[topW]! & msb) !== 0) score += 1;
    else if ((myersMh[topW]! & msb) !== 0) score -= 1;
    let carryPh = 1;
    let carryMh = 0;
    for (let w = 0; w < words; w += 1) {
      const ph = myersPh[w]!;
      const mh = myersMh[w]!;
      const nextPh = (ph << 1) | carryPh;
      const nextMh = (mh << 1) | carryMh;
      carryPh = (ph >>> 31) & 1;
      carryMh = (mh >>> 31) & 1;
      const xv = myersXv[w]!;
      myersPv[w] = nextMh | ~(xv | nextPh);
      myersMv[w] = nextPh & xv;
    }
    myersPv[topW] &= lastMask;
    myersMv[topW] &= lastMask;
  }
  return score;
}

export function boundedLevenshtein(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  if (maxDist < 0) return maxDist + 1;
  let start = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (start < aEnd && start < bEnd && a.charCodeAt(start) === b.charCodeAt(start)) start += 1;
  while (aEnd > start && bEnd > start && a.charCodeAt(aEnd - 1) === b.charCodeAt(bEnd - 1)) {
    aEnd -= 1;
    bEnd -= 1;
  }
  let shortLen = aEnd - start;
  let longLen = bEnd - start;
  if (shortLen === 0) return longLen;
  if (longLen === 0) return shortLen;
  let sShort = a;
  let sLong = b;
  if (shortLen > longLen) {
    sShort = b;
    sLong = a;
    const tmp = shortLen;
    shortLen = longLen;
    longLen = tmp;
  }
  if (longLen - shortLen > maxDist) return maxDist + 1;
  if (shortLen <= 32) {
    const fast = myersAscii32(sShort, sLong, start, shortLen, longLen);
    if (fast >= 0) return fast;
  } else if (shortLen <= 256) {
    const fast = myersAsciiMulti(sShort, sLong, start, shortLen, longLen);
    if (fast >= 0) return fast;
  }

  const inf = maxDist + 1;
  const dp = ensureDpBuf(shortLen + 1);
  const initHi = shortLen < maxDist ? shortLen : maxDist;
  for (let j = 0; j <= initHi; j += 1) dp[j] = j;
  for (let j = initHi + 1; j <= shortLen; j += 1) dp[j] = inf;

  for (let i = 1; i <= longLen; i += 1) {
    const chA = sLong.charCodeAt(start + i - 1);
    const lo = i - maxDist > 1 ? i - maxDist : 1;
    const hi = i + maxDist < shortLen ? i + maxDist : shortLen;
    let prevDiag = dp[lo - 1]!;
    let left = lo === 1 ? ((dp[0] = i), i) : inf;
    let rowMin = left;
    for (let j = lo; j <= hi; j += 1) {
      const top = dp[j]!;
      const sub = prevDiag + (chA === sShort.charCodeAt(start + j - 1) ? 0 : 1);
      const ins = top + 1;
      const del = left + 1;
      let cur = sub < ins ? sub : ins;
      if (del < cur) cur = del;
      prevDiag = top;
      dp[j] = cur;
      left = cur;
      if (cur < rowMin) rowMin = cur;
    }
    if (hi < shortLen) dp[hi + 1] = inf;
    if (rowMin > maxDist) return inf;
  }
  return dp[shortLen]!;
}

const normFuzzyLine = (line: string): string => line.trim().replace(/\s+/g, " ");

function scoreStage4Window(
  normFile: readonly string[],
  normOld: readonly string[],
  start: number,
  maxWindowPenalty: number,
): number {
  const m = normOld.length;
  let lenPenalty = 0;
  for (let k = 0; k < m; k += 1) {
    const la = normFile[start + k]!.length;
    const lb = normOld[k]!.length;
    const maxLen = la > lb ? la : lb;
    if (maxLen > 0) {
      lenPenalty += (la > lb ? la - lb : lb - la) / maxLen;
      if (lenPenalty > maxWindowPenalty) return -1;
    }
  }
  let penalty = 0;
  for (let k = 0; k < m; k += 1) {
    const a = normFile[start + k]!;
    const b = normOld[k]!;
    if (a === b) continue;
    const maxLen = Math.max(a.length, b.length, 1);
    const remPenalty = maxWindowPenalty - penalty;
    if (remPenalty < -BOUND_EPS) return -1;
    const maxDist = Math.floor(remPenalty * maxLen + BOUND_EPS);
    const dist = boundedLevenshtein(a, b, maxDist);
    if (dist > maxDist) return -1;
    penalty += dist / maxLen;
  }
  return 1 - penalty / m;
}

function tryStage4(
  before: string,
  fileLines: readonly LineSpan[],
  fileTexts: readonly string[],
  oldLines: readonly string[],
  newLines: readonly string[],
): CascadeEditPlan | null {
  const m = oldLines.length;
  const n = fileLines.length;
  if (m === 0 || m > n || m > STAGE4_MAX_OLD_LINES || n > STAGE4_MAX_FILE_LINES) return null;

  const normFile = fileTexts.map(normFuzzyLine);
  const normOld = oldLines.map(normFuzzyLine);
  const candidateFloor = STAGE4_MIN_SCORE - STAGE4_TIE_MARGIN;
  const candidates: Array<{ start: number; score: number }> = [];
  let bestScore = -1;

  for (let start = 0; start <= n - m; start += 1) {
    // Only windows >= max(0.87, bestScore - 0.05) can win or tie; threshold rises monotonically.
    const minNeeded = bestScore >= STAGE4_MIN_SCORE ? bestScore - STAGE4_TIE_MARGIN : candidateFloor;
    const score = scoreStage4Window(normFile, normOld, start, m * (1 - minNeeded) + BOUND_EPS);
    if (score >= minNeeded - BOUND_EPS) {
      candidates.push({ start, score });
      if (score > bestScore) bestScore = score;
    }
  }

  if (bestScore < STAGE4_MIN_SCORE - EPS) return null;
  const tieCutoff = bestScore - STAGE4_TIE_MARGIN + EPS;
  const competing = candidates
    .filter((c) => c.score > tieCutoff)
    .sort((a, b) => (Math.abs(b.score - a.score) > EPS ? b.score - a.score : a.start - b.start));

  const picked: Array<{ start: number; score: number }> = [];
  for (const c of competing) {
    if (picked.every((p) => Math.abs(c.start - p.start) >= m)) picked.push(c);
  }
  if (picked.length > 1) {
    throw new Error(`old_string matches ${picked.length} regions at stage 4; add more context`);
  }
  const hit = picked[0]!;
  const baseIndent = commonIndentSlice(fileTexts, hit.start, m);
  return {
    after: applyWindowReplacement(before, fileLines, hit.start, m, reindentNewLines(newLines, baseIndent)),
    replacements: 1,
    matchStage: 4,
  };
}

export function planCascadeEdit(before: string, oldString: string, newString: string): CascadeEditPlan | null {
  const fileLines = parseFileLines(before);
  const fileTexts = fileLines.map((l) => l.text);
  const { oldLines, newLines } = splitNeedleAndNew(oldString, newString);
  return tryStage3(before, fileLines, fileTexts, oldLines, newLines)
    ?? tryStage4(before, fileLines, fileTexts, oldLines, newLines);
}
