// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
//
// Strategy (implemented from scratch here):
//   1. Exact line solving: for every row/column, a forward/backward DP over the
//      clue blocks finds the cells every consistent placement agrees on.
//   2. Propagation to a fixed point over dirty rows/columns.
//   3. Probing at every search node: each unknown cell is tried both ways with
//      propagation on a copy; a value that contradicts is ruled out, and cells
//      both trials agree on are settled. (This is what cracks the mid-size
//      puzzles that plain backtracking cannot finish.)
//   4. Depth-first search branching on whole lines: pick the row/column with the
//      fewest consistent placements and try each placement in turn; when a line
//      still has many placements, branch on a single cell of that line instead.
//   5. Deterministic work budget (counted in line solves, never the wall clock),
//      so two executions always write the same bytes.
//
// Runs as: node main.ts   (reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt)
// Local test: MAKEFUN_INPUT_DIR=... MAKEFUN_OUTPUT_DIR=... node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// ------------------------------------------------------------ reusable scratch
// One workspace per puzzle, sized for its longest line / longest clue, so the
// hot line solver never allocates.
function makeWorkspace(maxL, maxK) {
  return {
    maxL,
    maxK,
    emptyBefore: new Int32Array(maxL + 1),
    filledBefore: new Int32Array(maxL + 1),
    fwd: new Uint8Array((maxK + 1) * (maxL + 1)),
    bwd: new Uint8Array((maxK + 1) * (maxL + 2)),
    canEmpty: new Uint8Array(maxL),
    fillMark: new Int32Array(maxL + 1),
    cnt: new Float64Array((maxK + 1) * (maxL + 1)),
    rowBuf: new Int8Array(maxL),
    rowOut: new Int8Array(maxL),
    colBuf: new Int8Array(maxL),
    colOut: new Int8Array(maxL),
  };
}

// ---------------------------------------------------------------- line solver
// Solve one line exactly. `line` is an Int8Array of UNKNOWN/FILLED/EMPTY of
// length L, `clue` an array of block lengths. Writes the forced cells into
// `out` (same encoding). Returns false when no placement fits (contradiction).
function solveLine(line, clue, out, ws) {
  const L = line.length;
  const k = clue.length;
  const { emptyBefore, filledBefore, fwd, bwd, canEmpty, fillMark } = ws;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;

  // fwd[j*(L+1)+i]: blocks 0..j-1 fit inside [0, i).
  const W1 = L + 1;
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  // Boundary: j >= 1 blocks never fit in an empty prefix (the workspace is
  // reused across lines, so these cells must be reset, not left stale).
  for (let j = 1; j <= k; j++) fwd[j * W1] = 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
      if (!ok) {
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) ok = fwd[s] === 1;
          else ok = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
        }
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;

  // bwd[j*(L+2)+i]: blocks j..k-1 fit inside [i, L).
  const W2 = L + 2;
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  // Boundary: blocks j..k-1 never fit in an empty suffix unless j == k.
  for (let j = 0; j < k; j++) bwd[j * W2 + L] = 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
      if (!ok) {
        const e = i + len;
        if (e <= L && noEmpty(i, e)) {
          if (j === k - 1) ok = bwd[k * W2 + e] === 1;
          else ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
        }
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }

  // A cell can be empty iff some split (j blocks before it) works on both sides.
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) { canEmpty[c] = 0; continue; }
    let ce = 0;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) { ce = 1; break; }
    }
    canEmpty[c] = ce;
  }
  // A cell can be filled iff some block placement covers it.
  for (let i = 0; i <= L; i++) fillMark[i] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    const prev = j * W1;
    const next = (j + 1) * W2;
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

// Count the consistent placements of a line, capped at `cap` (counting stops
// early once the cap is reached). Same DP as solveLine but counting.
function countPlacements(line, clue, cap, ws) {
  const L = line.length;
  const k = clue.length;
  const { emptyBefore, filledBefore, cnt } = ws;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;
  const W1 = L + 1;
  for (let i = 0; i <= L; i++) cnt[i] = noFilled(0, i) ? 1 : 0;
  // Boundary: j >= 1 blocks never fit in an empty prefix (reused workspace).
  for (let j = 1; j <= k; j++) cnt[j * W1] = 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let v = 0;
      if (cnt[base + i - 1] > 0 && line[i - 1] !== FILLED) v += cnt[base + i - 1];
      const s = i - len;
      if (s >= 0 && noEmpty(s, i)) {
        if (j === 1) v += cnt[s];
        else if (s >= 1 && line[s - 1] !== FILLED) v += cnt[prev + s - 1];
      }
      cnt[base + i] = v > cap ? cap : v;
    }
  }
  return cnt[k * W1 + L];
}

// Enumerate every consistent placement of a line (one Int8Array per placement,
// FILLED/EMPTY for the line's cells). The line's already-known cells are
// respected; UNKNOWN cells not covered by a block are EMPTY in that placement.
function enumeratePlacements(line, clue) {
  const L = line.length;
  const k = clue.length;
  const out = [];
  const cur = new Int8Array(L).fill(EMPTY);
  const place = (j, pos) => {
    if (j === k) {
      for (let i = pos; i < L; i++) if (line[i] === FILLED) return;
      out.push(cur.slice());
      return;
    }
    const len = clue[j];
    let minTail = 0;
    for (let t = j + 1; t < k; t++) minTail += clue[t] + 1;
    const lastStart = L - len - minTail;
    for (let s = pos; s <= lastStart; s++) {
      let ok = true;
      for (let i = pos; i < s; i++) if (line[i] === FILLED) { ok = false; break; }
      if (!ok) break; // a FILLED cell in the gap blocks every later start too
      for (let i = s; i < s + len; i++) if (line[i] === EMPTY) { ok = false; break; }
      if (!ok) continue;
      if (j < k - 1 && line[s + len] === FILLED) continue;
      for (let i = s; i < s + len; i++) cur[i] = FILLED;
      place(j + 1, s + len + 1);
      for (let i = s; i < s + len; i++) cur[i] = EMPTY;
    }
  };
  place(0, 0);
  return out;
}

// ---------------------------------------------------------------- propagation
// Propagate line solving to a fixed point. Mutates `grid` in place and counts
// the line solves it spends in `state.work`.
// Returns 'solved' | 'stuck' | 'contradiction'.
function propagate(puzzle, grid, ws, state, dirtyRows, dirtyCols) {
  const { width: W, height: H, rows, cols } = puzzle;
  const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
  const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
  // Exact-length views: the workspace buffers are sized for the longest line,
  // but a row has W cells and a column H; solving a longer view would read
  // stale cells past the line's end.
  const rowBuf = ws.rowBuf.subarray(0, W);
  const rowOut = ws.rowOut.subarray(0, W);
  const colBuf = ws.colBuf.subarray(0, H);
  const colOut = ws.colOut.subarray(0, H);
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      state.work++;
      if (!solveLine(rowBuf, rows[y], rowOut, ws)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      state.work++;
      if (!solveLine(colBuf, cols[x], colOut, ws)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

function verify(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const lineClue = (cells) => {
    const out = [];
    let run = 0;
    for (const c of cells) {
      if (c === FILLED) run++;
      else if (run > 0) { out.push(run); run = 0; }
    }
    if (run > 0) out.push(run);
    return out;
  };
  for (let y = 0; y < H; y++) if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  for (let x = 0; x < W; x++) {
    const col = [];
    for (let y = 0; y < H; y++) col.push(grid[y * W + x]);
    if (!same(lineClue(col), cols[x])) return false;
  }
  return true;
}

// --------------------------------------------------------------------- probing
// Try one cell set to `value` on a copy, propagating only from that cell's
// row/column at first. Returns {grid, status}.
function trial(puzzle, grid, ws, state, cell, value) {
  const { width: W, height: H } = puzzle;
  const g = grid.slice();
  g[cell] = value;
  const dr = new Uint8Array(H);
  const dc = new Uint8Array(W);
  dr[(cell / W) | 0] = 1;
  dc[cell % W] = 1;
  const status = propagate(puzzle, g, ws, state, dr, dc);
  return { grid: g, status };
}

// Probing on `grid` (changed in place): propagate, then try every unknown cell
// both ways; a value that contradicts is ruled out (the other value's whole
// propagated grid is adopted), cells both trials agree on are settled, and it
// repeats full passes until one moves nothing. A change never restarts the
// pass: scanning continues on the improved grid, so every cell is tried.
// Stops early when the shared work budget runs out. Returns
// 'solved' | 'stuck' | 'contradiction'.
function probe(puzzle, grid, ws, state) {
  let status = propagate(puzzle, grid, ws, state);
  if (status !== 'stuck' || state.work > state.workBudget) return status;
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (state.work > state.workBudget) return 'stuck';
      const a = trial(puzzle, grid, ws, state, cell, FILLED);
      if (a.status === 'solved') { grid.set(a.grid); return 'solved'; }
      const b = trial(puzzle, grid, ws, state, cell, EMPTY);
      if (b.status === 'solved' && a.status === 'contradiction') { grid.set(b.grid); return 'solved'; }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      let changed = false;
      if (a.status === 'contradiction') { grid.set(b.grid); changed = true; }
      else if (b.status === 'contradiction') { grid.set(a.grid); changed = true; }
      else {
        // Cells both trials agree on are forced.
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i];
            changed = true;
          }
        }
        if (changed) {
          status = propagate(puzzle, grid, ws, state);
          if (status !== 'stuck') return status;
        }
      }
      if (changed) moved = true;
    }
  }
  return 'stuck';
}

// ------------------------------------------------------------------- searching
// Pick the line with the fewest consistent placements (> 1). Returns
// {isRow, index, count} or null when no line can branch.
function pickBranchLine(puzzle, grid, ws) {
  const { width: W, height: H, rows, cols } = puzzle;
  // Exact placement counts: the counting DP runs its full loops regardless
  // of the cap, so asking for the true minimum costs nothing extra, and the
  // true minimum is what branching needs (a capped count cannot tell a line
  // with 200 placements from one with 200,000).
  const CAP = 1e15;
  let best = null;
  const rowBuf = ws.rowBuf.subarray(0, W);
  for (let y = 0; y < H; y++) {
    let unknown = 0;
    for (let x = 0; x < W; x++) {
      rowBuf[x] = grid[y * W + x];
      if (rowBuf[x] === UNKNOWN) unknown++;
    }
    if (unknown === 0) continue;
    const c = countPlacements(rowBuf, rows[y], CAP, ws);
    if (c > 1 && (!best || c < best.count)) {
      best = { isRow: true, index: y, count: c };
      if (c === 2) return best;
    }
  }
  const colBuf = ws.colBuf.subarray(0, H);
  for (let x = 0; x < W; x++) {
    let unknown = 0;
    for (let y = 0; y < H; y++) {
      colBuf[y] = grid[y * W + x];
      if (colBuf[y] === UNKNOWN) unknown++;
    }
    if (unknown === 0) continue;
    const c = countPlacements(colBuf, cols[x], CAP, ws);
    if (c > 1 && (!best || c < best.count)) {
      best = { isRow: false, index: x, count: c };
      if (c === 2) return best;
    }
  }
  return best;
}

// Depth-first search. Returns the solved grid, or null when the work budget
// ran out / no solution exists under this branch. `useProbe` selects probing
// at every node (strong but costly: only worth it where probing settles
// cells); without it, nodes use plain propagation and are far cheaper.
// `settled` skips the settle step at this node: the caller already settled
// this grid (the root probe), so branching starts at once.
function search(puzzle, grid, ws, state, useProbe, settled) {
  if (!settled) {
    const status = useProbe ? probe(puzzle, grid, ws, state) : propagate(puzzle, grid, ws, state);
    if (status === 'solved') return grid;
    if (status === 'contradiction') return null;
  }
  if (state.work > state.workBudget) { state.exhausted = true; return null; }
  state.nodes++;
  const branch = pickBranchLine(puzzle, grid, ws);
  if (!branch) return null;
  const { width: W, height: H } = puzzle;
  if (branch.count > 48) {
    // Too many placements to branch on whole lines: branch on the first
    // unknown cell of the most constrained line instead.
    let cell = -1;
    if (branch.isRow) {
      for (let x = 0; x < W; x++) if (grid[branch.index * W + x] === UNKNOWN) { cell = branch.index * W + x; break; }
    } else {
      for (let y = 0; y < H; y++) if (grid[y * W + branch.index] === UNKNOWN) { cell = y * W + branch.index; break; }
    }
    if (cell < 0) return null;
    for (const v of [FILLED, EMPTY]) {
      const g = grid.slice();
      g[cell] = v;
      const solved = search(puzzle, g, ws, state, useProbe, false);
      if (solved) return solved;
      if (state.exhausted) return null;
    }
    return null;
  }
  let line;
  if (branch.isRow) {
    line = new Int8Array(W);
    for (let x = 0; x < W; x++) line[x] = grid[branch.index * W + x];
  } else {
    line = new Int8Array(H);
    for (let y = 0; y < H; y++) line[y] = grid[y * W + branch.index];
  }
  const clue = branch.isRow ? puzzle.rows[branch.index] : puzzle.cols[branch.index];
  const placements = enumeratePlacements(line, clue);
  for (const p of placements) {
    const g = grid.slice();
    if (branch.isRow) {
      for (let x = 0; x < W; x++) g[branch.index * W + x] = p[x];
    } else {
      for (let y = 0; y < H; y++) g[y * W + branch.index] = p[y];
    }
    const solved = search(puzzle, g, ws, state, useProbe, false);
    if (solved) return solved;
    if (state.exhausted) return null;
  }
  return null;
}

function solvePuzzle(puzzle) {
  const maxL = Math.max(puzzle.width, puzzle.height);
  const maxK = Math.max(
    ...puzzle.rows.map((c) => c.length),
    ...puzzle.cols.map((c) => c.length),
  );
  const ws = makeWorkspace(maxL, maxK);
  const grid = new Int8Array(puzzle.width * puzzle.height);
  const state = { nodes: 0, work: 0, workBudget: 80000, exhausted: false };
  // Phase 1: probe the root with a capped budget. Probing is decisive on some
  // puzzles (it settles i005 from 1,874 unknowns to 26) and nearly useless on
  // others (i007: 4,024 to 4,023) — the puzzle's size does not tell which, so
  // the root probe's own result decides the strategy for phase 2.
  const rootStatus = probe(puzzle, grid, ws, state);
  if (rootStatus === 'solved') {
    return { grid, solved: true, nodes: 0, work: state.work, exhausted: false };
  }
  if (rootStatus === 'contradiction') {
    return { grid, solved: false, nodes: 0, work: state.work, exhausted: false };
  }
  let unknowns = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unknowns++;
  // Phase 2: probing pays only where the root probe settled the grid down to
  // a few hundred unknowns; otherwise search probe-less, with many more cheap
  // nodes for the same budget. The budget counts the root probe too.
  const useProbe = unknowns <= 300;
  state.workBudget = useProbe ? 200000 : 150000;
  const solved = search(puzzle, grid, ws, state, useProbe, true);
  return { grid: solved ?? grid, solved: solved !== null, nodes: state.nodes, work: state.work, exhausted: state.exhausted };
}

// ------------------------------------------------------------------------ I/O
function readPuzzle(text) {
  const lines = text.trimEnd().split('\n');
  const [w, h] = lines[0].split(' ').map(Number);
  const parse = (s) => (s.trim() === '0' ? [] : s.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + h).map(parse);
  const cols = lines.slice(1 + h, 1 + h + w).map(parse);
  return { width: w, height: h, rows, cols };
}

function gridText(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  const lines = [];
  for (let y = 0; y < H; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += grid[y * W + x] === FILLED ? '#' : '.';
    lines.push(s);
  }
  return lines.join('\n') + '\n';
}

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const puzzle = readPuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  const t0 = Date.now();
  const { grid, solved, nodes, work, exhausted } = solvePuzzle(puzzle);
  if (process.env.MAKEFUN_DEBUG) {
    console.error(`${id} ${puzzle.width}x${puzzle.height} solved=${solved} nodes=${nodes} work=${work} exhausted=${exhausted} ${Date.now() - t0}ms`);
  }
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), gridText(puzzle, grid));
}
