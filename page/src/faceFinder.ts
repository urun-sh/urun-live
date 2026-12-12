/**
 * @license MIT
 * Face detection after pico.js, Copyright (c) 2013 Nenad Markus (https://github.com/nenadmarkus/picojs), with pico's
 * `facefinder` cascade (https://github.com/nenadmarkus/pico): a cascade of pixel-comparison trees run over a
 * greyscale picture at several sizes, then clustered.
 */

/** Scores the square of side `size` centred on (row, col): above 0 is a face. */
export type Classify = (row: number, col: number, size: number, pixels: Uint8Array, cols: number) => number;

/** A face in picture pixels: its centre, the side of its square, and the summed score of its cluster. */
export type Face = { row: number; col: number; size: number; score: number };

/** Reads a pico cascade file into its classifier. */
export function unpackCascade(bytes: Uint8Array): Classify {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The first 8 bytes are the cascade's version and training data.
  const depth = view.getInt32(8, true);
  const trees = view.getInt32(12, true);
  const leaves = 2 ** depth;
  const codes = new Int8Array(trees * 4 * leaves);
  const predictions = new Float32Array(trees * leaves);
  const thresholds = new Float32Array(trees);
  let p = 16;
  for (let t = 0; t < trees; t++) {
    // Each tree's nodes count from 1: its first four codes stay 0.
    codes.set(new Int8Array(bytes.buffer, bytes.byteOffset + p, 4 * leaves - 4), t * 4 * leaves + 4);
    p += 4 * leaves - 4;
    for (let i = 0; i < leaves; i++, p += 4) predictions[t * leaves + i] = view.getFloat32(p, true);
    thresholds[t] = view.getFloat32(p, true);
    p += 4;
  }
  return (row, col, size, pixels, cols) => {
    const r = row * 256;
    const c = col * 256;
    let root = 0;
    let score = 0;
    for (let t = 0; t < trees; t++) {
      let node = 1;
      for (let d = 0; d < depth; d++) {
        const k = root + 4 * node;
        const a = pixels[((r + codes[k] * size) >> 8) * cols + ((c + codes[k + 1] * size) >> 8)];
        const b = pixels[((r + codes[k + 2] * size) >> 8) * cols + ((c + codes[k + 3] * size) >> 8)];
        node = 2 * node + (a <= b ? 1 : 0);
      }
      score += predictions[leaves * t + node - leaves];
      if (score <= thresholds[t]) return -1;
      root += 4 * leaves;
    }
    return score - thresholds[trees - 1];
  };
}

/** Faces in a greyscale picture (`rows` x `cols`, one byte a pixel), best first. */
export function findFaces(classify: Classify, pixels: Uint8Array, rows: number, cols: number, minSize: number): Face[] {
  const found: Face[] = [];
  const maxSize = Math.min(rows, cols);
  for (let size = minSize; size <= maxSize; size *= 1.1) {
    const step = Math.max(0.1 * size, 1) >> 0;
    const offset = (size / 2 + 1) >> 0;
    for (let row = offset; row <= rows - offset; row += step) {
      for (let col = offset; col <= cols - offset; col += step) {
        const score = classify(row, col, size, pixels, cols);
        if (score > 0) found.push({ row, col, size, score });
      }
    }
  }
  return cluster(found, 0.2);
}

/** Non-maximum suppression: each strongest detection absorbs the ones overlapping it by more than `iou`. */
function cluster(found: Face[], iou: number): Face[] {
  found.sort((a, b) => b.score - a.score);
  const taken = new Uint8Array(found.length);
  const faces: Face[] = [];
  for (let i = 0; i < found.length; i++) {
    if (taken[i]) continue;
    let row = 0;
    let col = 0;
    let size = 0;
    let score = 0;
    let n = 0;
    for (let j = i; j < found.length; j++) {
      if (overlap(found[i], found[j]) <= iou) continue;
      taken[j] = 1;
      row += found[j].row;
      col += found[j].col;
      size += found[j].size;
      score += found[j].score;
      n++;
    }
    faces.push({ row: row / n, col: col / n, size: size / n, score });
  }
  return faces.sort((a, b) => b.score - a.score);
}

function overlap(a: Face, b: Face): number {
  const rows = Math.max(0, Math.min(a.row + a.size / 2, b.row + b.size / 2) - Math.max(a.row - a.size / 2, b.row - b.size / 2));
  const cols = Math.max(0, Math.min(a.col + a.size / 2, b.col + b.size / 2) - Math.max(a.col - a.size / 2, b.col - b.size / 2));
  return (rows * cols) / (a.size * a.size + b.size * b.size - rows * cols);
}
