// hand_features.js
// ----------------
// Faithful JavaScript port of hand_features.py — the single source of truth for
// turning MediaPipe hand landmarks into the exact feature vector the GRU model
// consumes. Any drift from the Python version causes silent train/serve skew
// (the model would mispredict), so this mirrors the Python numerics operation
// for operation. Augmentation (augment*) is training-only and is NOT ported.
//
// LAYOUT (identical to Python):
//   Raw feature vector = 126 numbers: [Left hand 63][Right hand 63],
//   each hand = 21 landmarks x (x, y, z). A missing hand is that hand's 63
//   slots zeroed. Stage-2 model input = 138: [shape 126][motion 12].

export const NUM_LANDMARKS = 21;
export const COORDS = 3;
export const PER_HAND = NUM_LANDMARKS * COORDS;   // 63
export const RAW_DIM = PER_HAND * 2;              // 126
export const FEATURE_DIM = RAW_DIM;

export const WRIST = 0;
export const MIDDLE_MCP = 9;

export const SEQ_LEN = 45;

export const MOTION_PER_HAND = 6;                 // disp(x,y,z) + vel(x,y,z)
export const MOTION_DIM = MOTION_PER_HAND * 2;    // 12
export const SEQ_FEATURE_DIM = RAW_DIM + MOTION_DIM;  // 138

const EPS = 1e-6;

// --- small numeric helpers -------------------------------------------------

function anyNonZero(arr, start = 0, end = arr.length) {
  for (let i = start; i < end; i++) if (arr[i] !== 0.0) return true;
  return false;
}

function median(values) {
  if (values.length === 0) return 0.0;
  const s = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;  // numpy-style
}

// np.interp equivalent for a strictly increasing, uniformly spaced src grid.
// Clamps to the endpoints outside the range, matching numpy.interp defaults.
function interp(x, xp, fp) {
  const n = xp.length;
  if (x <= xp[0]) return fp[0];
  if (x >= xp[n - 1]) return fp[n - 1];
  // binary search for the interval
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xp[mid] <= x) lo = mid; else hi = mid;
  }
  const t = (x - xp[lo]) / (xp[hi] - xp[lo]);
  return fp[lo] + t * (fp[hi] - fp[lo]);
}

function linspace(a, b, n) {
  if (n === 1) return [a];
  const out = new Array(n);
  const step = (b - a) / (n - 1);
  for (let i = 0; i < n; i++) out[i] = a + step * i;
  return out;
}

// --- feature extraction ----------------------------------------------------

// MediaPipe Tasks HandLandmarker result -> flat 126 raw floats (Left, Right).
// `landmarks`: array (per hand) of 21 {x,y,z}. `handednesses`: array (per hand)
// of [{categoryName: "Left"|"Right", ...}]. Missing hand -> zeros for its slot.
//
// !! THE LABEL IS INVERTED ON PURPOSE — do not "fix" it back. !!
// The training data was collected through the LEGACY solution
// (mp.solutions.hands, see hand_features.make_hands), which documents that it
// "determines handedness assuming the input image is mirrored, i.e. taken with
// a front-facing/selfie camera". This build uses the newer MediaPipe TASKS
// HandLandmarker, which does NOT apply that selfie assumption — it labels the
// hand as it appears in the image it was given. Both are handed the SAME
// mirrored frame here, so on every frame they disagree: measured on 29 frames
// of the reference ASL video, legacy said "Left" and Tasks said "Right" 29/29
// times (the landmark coordinates themselves agree to ~0.01, which the model
// shrugs off). Swapping which 63-slot a hand lands in is catastrophic and NOT
// covered by the mirror augmentation — augment()'s mirror() swaps the slots AND
// negates x, which stays a geometrically valid hand; a bare slot swap does not.
// Measured on 75 held-out clips: correct-and-accepted falls from 88% to 1%.
// So map Tasks' label back to the legacy convention the model was trained on.
export function extractRawHands(landmarks, handednesses) {
  const left = new Array(PER_HAND).fill(0.0);
  const right = new Array(PER_HAND).fill(0.0);

  if (landmarks && handednesses) {
    for (let h = 0; h < landmarks.length; h++) {
      const cat = handednesses[h] && handednesses[h][0];
      const label = cat ? cat.categoryName : "";
      const lm = landmarks[h];
      const coords = new Array(PER_HAND);
      for (let i = 0; i < NUM_LANDMARKS; i++) {
        coords[i * 3] = lm[i].x;
        coords[i * 3 + 1] = lm[i].y;
        coords[i * 3 + 2] = lm[i].z;
      }
      // inverted (see the note above): Tasks "Right" == legacy "Left"
      if (label === "Right") {
        for (let i = 0; i < PER_HAND; i++) left[i] = coords[i];
      } else {
        for (let i = 0; i < PER_HAND; i++) right[i] = coords[i];
      }
    }
  }
  return left.concat(right);  // 126
}

// --- normalization ---------------------------------------------------------

// Normalize one hand's 63-number block. All-zeros (absent) stays zeros.
function normalizeHand(block) {
  const out = new Array(PER_HAND).fill(0.0);
  if (!anyNonZero(block)) return out;

  // wrist origin (xyz)
  const wx = block[WRIST * 3], wy = block[WRIST * 3 + 1], wz = block[WRIST * 3 + 2];

  // scale = wrist->middle-MCP distance in xy; fall back to full 3D norm, then 1
  const mx = block[MIDDLE_MCP * 3] - wx;
  const my = block[MIDDLE_MCP * 3 + 1] - wy;
  const mz = block[MIDDLE_MCP * 3 + 2] - wz;
  let scale = Math.hypot(mx, my);
  if (scale < EPS) {
    scale = Math.hypot(mx, my, mz) || 1.0;
  }

  for (let i = 0; i < NUM_LANDMARKS; i++) {
    out[i * 3] = (block[i * 3] - wx) / scale;
    out[i * 3 + 1] = (block[i * 3 + 1] - wy) / scale;
    out[i * 3 + 2] = (block[i * 3 + 2] - wz) / scale;
  }
  return out;
}

// Turn a raw 126-vector into a position/scale-invariant 126-vector.
export function normalize(rawVec) {
  const left = normalizeHand(rawVec.slice(0, PER_HAND));
  const right = normalizeHand(rawVec.slice(PER_HAND, RAW_DIM));
  return left.concat(right);
}

// --- sequence helpers ------------------------------------------------------

// Resample a variable-length clip of raw 126-vectors to exactly `length`
// frames via linear interpolation along time. frames: array of 126-arrays.
export function resampleSequence(frames, length = SEQ_LEN) {
  const t = frames.length;
  if (t === length) return frames.map((f) => f.slice());
  if (t === 1) {
    const out = new Array(length);
    for (let i = 0; i < length; i++) out[i] = frames[0].slice();
    return out;
  }
  const src = linspace(0.0, 1.0, t);
  const dst = linspace(0.0, 1.0, length);
  const out = new Array(length);
  for (let i = 0; i < length; i++) out[i] = new Array(RAW_DIM);
  const col = new Array(t);
  for (let c = 0; c < RAW_DIM; c++) {
    for (let ti = 0; ti < t; ti++) col[ti] = frames[ti][c];
    for (let i = 0; i < length; i++) out[i][c] = interp(dst[i], src, col);
  }
  return out;
}

// Normalize every frame of a clip -> array of 126-arrays.
export function normalizeSequence(frames) {
  return frames.map((f) => normalize(f));
}

// Per-frame wrist MOTION features for a fixed-length clip -> array of 12-arrays.
// Reproduces motion_channels(): present-mask, median hand-size scale, first-
// present-frame anchor, both-present velocity. Column layout [Left 6][Right 6].
export function motionChannels(frames) {
  const T = frames.length;
  const out = new Array(T);
  for (let t = 0; t < T; t++) out[t] = new Array(MOTION_DIM).fill(0.0);

  for (let h = 0; h < 2; h++) {
    const base = h * PER_HAND;
    const present = new Array(T);
    let presentCount = 0;
    for (let t = 0; t < T; t++) {
      const p = anyNonZero(frames[t], base, base + PER_HAND);
      present[t] = p;
      if (p) presentCount++;
    }
    if (presentCount < 2) continue;

    // wrist / middle-MCP positions per frame
    const wIdx = base + WRIST * 3;
    const mIdx = base + MIDDLE_MCP * 3;

    // hand size: median wrist->middle-MCP xy distance over present frames
    const dists = [];
    for (let t = 0; t < T; t++) {
      if (!present[t]) continue;
      const dx = frames[t][mIdx] - frames[t][wIdx];
      const dy = frames[t][mIdx + 1] - frames[t][wIdx + 1];
      dists.push(Math.hypot(dx, dy));
    }
    let scale = median(dists);
    if (scale < EPS) scale = 1.0;

    // anchor = wrist at the first present frame
    let anchorIdx = -1;
    for (let t = 0; t < T; t++) { if (present[t]) { anchorIdx = t; break; } }
    const ax = frames[anchorIdx][wIdx];
    const ay = frames[anchorIdx][wIdx + 1];
    const az = frames[anchorIdx][wIdx + 2];

    const col = h * MOTION_PER_HAND;
    for (let t = 0; t < T; t++) {
      if (!present[t]) continue;
      const wx = frames[t][wIdx], wy = frames[t][wIdx + 1], wz = frames[t][wIdx + 2];
      out[t][col] = (wx - ax) / scale;
      out[t][col + 1] = (wy - ay) / scale;
      out[t][col + 2] = (wz - az) / scale;
      if (t > 0 && present[t - 1]) {
        const px = frames[t - 1][wIdx], py = frames[t - 1][wIdx + 1], pz = frames[t - 1][wIdx + 2];
        out[t][col + 3] = (wx - px) / scale;
        out[t][col + 4] = (wy - py) / scale;
        out[t][col + 5] = (wz - pz) / scale;
      }
    }
  }
  return out;
}

// Full Stage-2 per-frame features for a fixed clip -> array of 138-arrays.
// THE single source of truth for column order: [shape 126][motion 12].
export function seqFeatures(frames) {
  const shape = normalizeSequence(frames);
  const motion = motionChannels(frames);
  const out = new Array(frames.length);
  for (let t = 0; t < frames.length; t++) out[t] = shape[t].concat(motion[t]);
  return out;
}

// Mean per-coordinate movement between two raw 126-vectors. Only coordinates
// where BOTH frames have a hand present (non-zero) are counted; with the single-
// hand slot-flip fallback from Python's frame_motion.
export function frameMotion(prevRaw, curRaw) {
  const a = prevRaw, b = curRaw;
  let sum = 0.0, count = 0;
  for (let i = 0; i < RAW_DIM; i++) {
    if (a[i] !== 0.0 && b[i] !== 0.0) { sum += Math.abs(a[i] - b[i]); count++; }
  }
  if (count > 0) return sum / count;

  // No slot lines up: match the present block in each frame regardless of slot.
  const aBlockStart = anyNonZero(a, 0, PER_HAND) ? 0 : PER_HAND;
  const bBlockStart = anyNonZero(b, 0, PER_HAND) ? 0 : PER_HAND;
  const aHas = anyNonZero(a, aBlockStart, aBlockStart + PER_HAND);
  const bHas = anyNonZero(b, bBlockStart, bBlockStart + PER_HAND);
  if (!(aHas && bHas)) return 0.0;
  let s = 0.0;
  for (let i = 0; i < PER_HAND; i++) s += Math.abs(a[aBlockStart + i] - b[bBlockStart + i]);
  return s / PER_HAND;
}
