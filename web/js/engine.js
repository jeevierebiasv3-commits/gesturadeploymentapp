// engine.js
// ---------
// In-browser port of the Stage-2 runtime pipeline (live_sequence.py /
// app_sequence.capture_loop). Owns the webcam, runs MediaPipe HandLandmarker +
// the TF.js GRU model, does motion-gated segmentation + classification, and
// emits the SAME `state` object shape the Flask SSE stream used to push — so the
// UI layer (app.js) is reused almost verbatim.
//
// MediaPipe Tasks (ESM) is imported from CDN; TF.js is a global from a <script>
// tag in index.html. hand_features.js is the shared feature source of truth.

import * as hf from "./hand_features.js";
import { FilesetResolver, HandLandmarker }
  from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const tf = window.tf;

// CDN locations for the MediaPipe wasm runtime + hand-landmark model.
const WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const HAND_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

// --- runtime constants (mirror live_sequence.py exactly) -------------------
export const CONFIG = {
  MOTION_START: 0.006,
  MOTION_STOP: 0.004,
  START_FRAMES: 2,
  STOP_FRAMES: 14,
  MIN_SEG: 10,
  MAX_SEG: 180,
  PREROLL: 5,
  MIN_PRESENT_FRAC: 0.5,
  CONFIDENCE_THRESHOLD: 0.85,
  MARGIN_THRESHOLD: 0.30,
  AUTO_CLEAR_SECONDS: 8.0,
  REPEAT_GAP_SECONDS: 2.5,
  MAX_SENTENCE: 12,
  // labels that mean "not a real sign" — recognized but never displayed/appended
  IGNORE_LABELS: ["none", "idle", "nothing", "background", "rest",
    "not a hand sign", "this isn't a hand sign", "unknown"],
};

const IGNORE_SET = new Set(CONFIG.IGNORE_LABELS);

// MediaPipe 21-point hand skeleton (same topology as mp HAND_CONNECTIONS).
const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],          // thumb
  [0, 5], [5, 6], [6, 7], [7, 8],          // index
  [5, 9], [9, 10], [10, 11], [11, 12],     // middle
  [9, 13], [13, 14], [14, 15], [15, 16],   // ring
  [13, 17], [17, 18], [18, 19], [19, 20],  // pinky
  [0, 17],                                  // palm base
];

export class Engine {
  constructor(outputCanvas) {
    this.canvas = outputCanvas;
    this.ctx = outputCanvas.getContext("2d");
    this.video = document.createElement("video");
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    // offscreen canvas the (mirrored) frame is drawn into for detection
    this.procCanvas = document.createElement("canvas");
    this.procCtx = this.procCanvas.getContext("2d", { willReadFrequently: false });

    this.model = null;
    this.labelMap = null;      // {"0": "All done", ...}
    this.landmarker = null;

    this._onState = () => {};
    this._onReady = () => {};
    this._onError = () => {};

    this._running = false;
    this._lastVideoTime = -1;
    this._practice = false;
    this._clearRequested = false;

    // segmentation state (mirrors capture_loop locals)
    this.preroll = [];
    this.segment = [];
    this.collecting = false;
    this.stillCount = 0;
    this.startCount = 0;
    this.prevRaw = null;

    // sentence state
    this.sentence = [];        // [[word, confFloat], ...]
    this.lastAddedAt = 0;
    this.lastActivity = Date.now() / 1000;
    this.speakSeq = 0;
    this.speakWord = "";
    this.lastCommitted = "";
    this.lastDebug = null;
    this.lastDebugSeq = 0;
    this.fps = 0;
    this.prevT = performance.now();
  }

  onState(cb) { this._onState = cb; return this; }
  onReady(cb) { this._onReady = cb; return this; }
  onError(cb) { this._onError = cb; return this; }

  async init() {
    try {
      // 1) model + labels
      const [model, labels] = await Promise.all([
        tf.loadGraphModel("model/model.json"),
        fetch("model/seq_labels.json").then((r) => r.json()),
      ]);
      this.model = model;
      this.labelMap = labels;
      // warm up the model so the first real prediction isn't slow. The GRU
      // while-loop is a dynamic op, so we must use executeAsync (not predict).
      const warm = tf.zeros([1, hf.SEQ_LEN, hf.SEQ_FEATURE_DIM]);
      const warmOut = await this.model.executeAsync(warm);
      warm.dispose();
      (Array.isArray(warmOut) ? warmOut : [warmOut]).forEach((t) => t.dispose());

      // 2) MediaPipe hand landmarker (matches hf.make_hands settings)
      const fileset = await FilesetResolver.forVisionTasks(WASM_URL);
      this.landmarker = await HandLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: HAND_MODEL_URL, delegate: "GPU" },
        numHands: 2,
        runningMode: "VIDEO",
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.7,
      });

      // 3) webcam
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
        audio: false,
      });
      this.video.srcObject = stream;
      await new Promise((res) => {
        this.video.onloadedmetadata = () => this.video.play().then(res).catch(res);
      });

      const w = this.video.videoWidth || 640;
      const h = this.video.videoHeight || 480;
      this.canvas.width = w; this.canvas.height = h;
      this.procCanvas.width = w; this.procCanvas.height = h;

      this._running = true;
      this._onReady();
      this._loop();
    } catch (err) {
      this._onError(err);
      throw err;
    }
  }

  clear() { this._clearRequested = true; }
  setPractice(active) { this._practice = !!active; }

  // ---- main frame loop --------------------------------------------------
  _loop() {
    if (!this._running) return;
    const step = () => {
      if (!this._running) return;
      try { this._processFrame(); } catch (_) { /* never let one frame kill the loop */ }
      // prefer video-frame cadence when available, else rAF
      if (this.video.requestVideoFrameCallback) {
        this.video.requestVideoFrameCallback(step);
      } else {
        requestAnimationFrame(step);
      }
    };
    step();
  }

  _processFrame() {
    const w = this.canvas.width, h = this.canvas.height;

    // smoothed FPS (EMA), like capture_loop
    const nowT = performance.now();
    const dt = (nowT - this.prevT) / 1000;
    this.prevT = nowT;
    if (dt > 0) {
      const inst = 1.0 / dt;
      this.fps = this.fps === 0 ? inst : this.fps * 0.9 + inst * 0.1;
    }

    // draw the frame MIRRORED into the processing canvas (matches cv2.flip),
    // so MediaPipe handedness matches the training data.
    this.procCtx.save();
    this.procCtx.translate(w, 0);
    this.procCtx.scale(-1, 1);
    this.procCtx.drawImage(this.video, 0, 0, w, h);
    this.procCtx.restore();

    // detect on the mirrored frame
    let result = { landmarks: [], handednesses: [] };
    if (this.video.currentTime !== this._lastVideoTime) {
      this._lastVideoTime = this.video.currentTime;
      result = this.landmarker.detectForVideo(this.procCanvas, nowT);
    } else if (this._lastResult) {
      result = this._lastResult;
    }
    this._lastResult = result;

    const landmarks = result.landmarks || [];
    const handednesses = result.handednesses || [];
    const handCount = landmarks.length;

    // paint the annotated feed to the visible canvas (mirrored frame + skeleton)
    this.ctx.drawImage(this.procCanvas, 0, 0, w, h);
    this._drawLandmarks(landmarks, w, h);

    // --- feature extraction + segmentation (identical to capture_loop) ---
    const raw = hf.extractRawHands(landmarks, handednesses);
    const handPresent = raw.some((v) => v !== 0.0);
    const motion = this.prevRaw !== null ? hf.frameMotion(this.prevRaw, raw) : 0.0;

    let finished = null;
    if (!this.collecting) {
      this.preroll.push(raw);
      if (this.preroll.length > CONFIG.PREROLL) this.preroll.shift();
      if (handPresent && motion >= CONFIG.MOTION_START) this.startCount++;
      else this.startCount = 0;
      if (this.startCount >= CONFIG.START_FRAMES) {
        this.collecting = true;
        this.segment = this.preroll.slice();
        this.stillCount = 0;
        this.startCount = 0;
      }
    } else {
      this.lastActivity = Date.now() / 1000;
      this.segment.push(raw);
      if (motion < CONFIG.MOTION_STOP || !handPresent) this.stillCount++;
      else this.stillCount = 0;
      if (this.stillCount >= CONFIG.STOP_FRAMES || this.segment.length >= CONFIG.MAX_SEG) {
        finished = this.segment;
        this.collecting = false;
        this.segment = [];
        this.preroll = [];
      }
    }

    if (finished !== null && finished.length >= CONFIG.MIN_SEG) {
      // classification is async (dynamic GRU op → executeAsync); fire and let it
      // update sentence/debug state, which is emitted on a subsequent frame.
      this._onSegmentFinished(finished);
    }

    // auto-clear after an idle pause (only when not signing)
    if (this.sentence.length && !this.collecting &&
        (Date.now() / 1000 - this.lastActivity) > CONFIG.AUTO_CLEAR_SECONDS) {
      this.sentence = [];
      this.lastCommitted = "";
    }

    // honor a clear request from the UI
    if (this._clearRequested) {
      this.sentence = [];
      this.lastCommitted = "";
      this._clearRequested = false;
    }

    const lastWord = this.sentence.length ? this.sentence[this.sentence.length - 1][0] : "";
    const lastConf = this.sentence.length
      ? Math.round(this.sentence[this.sentence.length - 1][1] * 100) : 0;

    this.prevRaw = raw;

    // emit the same state object shape the SSE stream produced
    this._onState({
      sentence: this.sentence.map(([word, c]) => ({ word, conf: Math.round(c * 100) })),
      collecting: this.collecting,
      seg_frames: this.collecting ? this.segment.length : 0,
      hands: handCount,
      last_word: lastWord,
      last_conf: lastConf,
      speak_seq: this.speakSeq,
      speak_word: this.speakWord,
      suggestions: [],
      last_committed: this.lastCommitted,
      last_debug: this.lastDebug,
      motion: Math.round(motion * 1e4) / 1e4,
      fps: Math.round(this.fps * 10) / 10,
    });
  }

  // ---- classification (port of trim_still_edges + classify_segment_debug) --
  _trimStillEdges(segment, keep = 2) {
    const n = segment.length;
    if (n <= CONFIG.MIN_SEG) return segment;
    const mot = new Array(n);
    mot[0] = 0.0;
    for (let i = 1; i < n; i++) mot[i] = hf.frameMotion(segment[i - 1], segment[i]);
    let lo = 0;
    while (lo < n && mot[lo] < CONFIG.MOTION_STOP) lo++;
    let hi = n - 1;
    while (hi > lo && mot[hi] < CONFIG.MOTION_STOP) hi--;
    lo = Math.max(0, lo - keep);
    hi = Math.min(n - 1, hi + keep);
    if (hi - lo + 1 < CONFIG.MIN_SEG) return segment;
    return segment.slice(lo, hi + 1);
  }

  // Classify a finished segment (async) and fold the result into sentence /
  // debug state. Mirrors the accept/repeat/ignore logic from capture_loop.
  async _onSegmentFinished(finished) {
    let d;
    try {
      d = await this._classifySegmentDebug(finished);
    } catch (_) {
      return;  // never let a bad frame kill recognition
    }
    const topL = (d.top || "").trim().toLowerCase();
    const isIgnore = IGNORE_SET.has(topL);
    const label = (d.accepted && !isIgnore) ? d.top : null;
    const conf = d.conf;

    this.lastDebugSeq++;
    this.lastDebug = {
      top: d.top,
      conf: Math.round(d.conf * 100),
      margin: Math.round(d.margin * 100),
      accepted: !!(d.accepted && !isIgnore),
      reason: (d.accepted && isIgnore) ? "not a sign" : d.reason,
      seq: this.lastDebugSeq,
    };

    if (label !== null) {
      const sign = label.replace(/_/g, " ");
      const now = Date.now() / 1000;
      this.lastActivity = now;
      const isRepeat = this.sentence.length > 0 &&
        this.sentence[this.sentence.length - 1][0] === sign;
      if (!isRepeat || (now - this.lastAddedAt) >= CONFIG.REPEAT_GAP_SECONDS) {
        this.sentence.push([sign, conf]);
        if (this.sentence.length > CONFIG.MAX_SENTENCE) {
          this.sentence = this.sentence.slice(-CONFIG.MAX_SENTENCE);
        }
        this.lastAddedAt = now;
        this.speakSeq++;
        this.speakWord = sign;
      } else {
        this.sentence[this.sentence.length - 1] = [sign, conf];
      }
      this.lastCommitted = sign;
    }
  }

  async _classifySegmentDebug(rawSegment) {
    const segment = this._trimStillEdges(rawSegment);

    // reject a segment MediaPipe barely tracked ("lost tracking")
    let presentCount = 0;
    for (const f of segment) if (f.some((v) => v !== 0.0)) presentCount++;
    const presentFrac = segment.length ? presentCount / segment.length : 0.0;
    if (presentFrac < CONFIG.MIN_PRESENT_FRAC) {
      return { top: "", conf: 0, second: 0, margin: 0, accepted: false, reason: "lost tracking" };
    }

    const fixed = hf.resampleSequence(segment, hf.SEQ_LEN);
    const seq = hf.seqFeatures(fixed);   // 45 x 138

    const flat = new Float32Array(hf.SEQ_LEN * hf.SEQ_FEATURE_DIM);
    for (let t = 0; t < hf.SEQ_LEN; t++) {
      for (let c = 0; c < hf.SEQ_FEATURE_DIM; c++) flat[t * hf.SEQ_FEATURE_DIM + c] = seq[t][c];
    }
    const input = tf.tensor3d(flat, [1, hf.SEQ_LEN, hf.SEQ_FEATURE_DIM]);
    const outT = await this.model.executeAsync(input);
    const outTensor = Array.isArray(outT) ? outT[0] : outT;
    const probs = await outTensor.data();
    input.dispose();
    (Array.isArray(outT) ? outT : [outT]).forEach((t) => t.dispose());

    let idx = 0, conf = -Infinity, second = -Infinity;
    for (let i = 0; i < probs.length; i++) {
      if (probs[i] > conf) { second = conf; conf = probs[i]; idx = i; }
      else if (probs[i] > second) { second = probs[i]; }
    }
    if (!isFinite(second)) second = 0;
    const margin = conf - second;
    const top = this.labelMap[String(idx)];
    const accepted = conf >= CONFIG.CONFIDENCE_THRESHOLD && margin >= CONFIG.MARGIN_THRESHOLD;
    let reason = "";
    if (!accepted) reason = conf < CONFIG.CONFIDENCE_THRESHOLD ? "low confidence" : "ambiguous";
    return { top, conf, second, margin, accepted, reason };
  }

  // ---- landmark drawing (replaces server-side mp_drawing) ----------------
  _drawLandmarks(landmarks, w, h) {
    const ctx = this.ctx;
    for (const hand of landmarks) {
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(22, 217, 192, 0.85)";
      for (const [a, b] of HAND_CONNECTIONS) {
        ctx.beginPath();
        ctx.moveTo(hand[a].x * w, hand[a].y * h);
        ctx.lineTo(hand[b].x * w, hand[b].y * h);
        ctx.stroke();
      }
      ctx.fillStyle = "rgba(255, 255, 255, 0.95)";
      for (const pt of hand) {
        ctx.beginPath();
        ctx.arc(pt.x * w, pt.y * h, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}
