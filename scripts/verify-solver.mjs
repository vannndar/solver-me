
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyPlacement, normalizePiece } from '../web/solver-core.mjs';
import { futureCatalog, solveStrategicBoard } from '../web/solver-strategy.mjs';

const baselinePath = process.argv[2];
if (!baselinePath) throw new Error('Pass the baseline checkout path.');
const baseline = await import(pathToFileURL(resolve(baselinePath, 'web/solver-strategy.mjs')).href);
const shapes = futureCatalog.filter(piece => piece.cells >= 3);
let state = 0xa5526c6e;
const random = () => {
  state = (Math.imul(1664525, state) + 1013904223) >>> 0;
  return state / 0x100000000;
};
const samples = Array.from({ length: 1000 }, () => {
  const density = .78 + random() * .16;
  const board = Array.from({ length: 8 }, () => {
    let bits = 0;
    for (let c = 0; c < 8; c++) if (random() < density) bits |= 1 << c;
    return bits === 255 ? bits & ~(1 << Math.floor(random() * 8)) : bits;
  });
  for (let c = 0; c < 8; c++) if (board.every(row => row & (1 << c))) board[Math.floor(random() * 8)] &= ~(1 << c);
  const pieces = Array.from({ length: 3 }, () => shapes[Math.floor(random() * shapes.length)].matrix);
  return { board, pieces, options: { comboRemaining: 1 + Math.floor(random() * 3) } };
});
const before = [], after = [];
let full = 0, partial = 0, empty = 0;
for (const { board, pieces, options } of samples) {
  let start = performance.now();
  const reference = baseline.solveStrategicBoard(board, pieces, options);
  before.push(performance.now() - start);
  start = performance.now();
  const result = solveStrategicBoard(board, pieces, options);
  after.push(performance.now() - start);
  assert.equal(result.placedCount, reference.placedCount);
  assert.equal(result.combo.breaks, reference.combo.breaks);
  const used = new Set();
  let current = board;
  for (const move of result.moves) {
    assert(!used.has(move.pieceIndex));
    used.add(move.pieceIndex);
    const placed = applyPlacement(current, normalizePiece(pieces[move.pieceIndex]), move.row, move.col);
    assert(placed, 'placement must be legal on the actual board');
    assert.deepEqual(move.board, placed.board);
    assert.deepEqual(move.clearedRows, placed.clearedRows);
    assert.deepEqual(move.clearedCols, placed.clearedCols);
    current = placed.board;
  }
  assert.deepEqual(result.finalBoard, current);
  if (result.placedCount === 3) full++;
  else if (result.placedCount) partial++;
  else empty++;
}
function percentiles(values) {
  values.sort((a, b) => a - b);
  return { p50ms: +values[499].toFixed(2), p95ms: +values[949].toFixed(2) };
}
console.log(JSON.stringify({ seeds: samples.length, full, partial, empty, stableFeasibilityAndCombo: true,
  before: percentiles(before), after: percentiles(after), distribution: 'seeded 78–94% occupancy, shapes of 3+ cells' }, null, 2));
