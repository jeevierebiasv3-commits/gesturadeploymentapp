// app.js — motion-app frontend (STATIC / in-browser build).
// Adapted from static/sequence.js: the recognition now runs entirely in the
// browser via engine.js, which emits the SAME `state` object the Flask SSE
// stream used to push. So the UI logic below is essentially unchanged — only the
// data plumbing (EventSource/MJPEG/fetch routes) is swapped for the engine.
//
// Dropped vs. the server build: LLM "Polish" and next-sign autocomplete (both
// were server-only). Everything else (TTS, speech-to-text, conversation,
// practice, accessibility, camera tools, mobile tabs) is preserved.

import { Engine, CONFIG } from "./engine.js";

const subtitleInner = document.getElementById('subtitleInner');
const segStatus = document.getElementById('segStatus');
const segText = document.getElementById('segText');
const stateDisplay = document.getElementById('stateDisplay');
const handsDisplay = document.getElementById('handsDisplay');
const feedStatus = document.getElementById('feedStatus');
const videoFeed = document.getElementById('videoFeed');   // now a <canvas>
const voiceBtn = document.getElementById('voiceBtn');
const voiceIcon = document.getElementById('voiceIcon');
const voiceLabel = document.getElementById('voiceLabel');
const clearBtn = document.getElementById('clearBtn');
const suggestionsEl = document.getElementById('suggestions');
const debugBtn = document.getElementById('debugBtn');
const debugPanel = document.getElementById('debugPanel');
const debugVerdict = document.getElementById('debugVerdict');
const debugTop = document.getElementById('debugTop');
const debugConf = document.getElementById('debugConf');
const debugMargin = document.getElementById('debugMargin');
const debugHint = document.getElementById('debugHint');
// two-way conversation elements
const micBtn = document.getElementById('micBtn');
const micIcon = document.getElementById('micIcon');
const micLabel = document.getElementById('micLabel');
const sendBtn = document.getElementById('sendBtn');
const convoClearBtn = document.getElementById('convoClearBtn');
const convoCopyBtn = document.getElementById('convoCopyBtn');
const convoShareBtn = document.getElementById('convoShareBtn');
const convoExportBtn = document.getElementById('convoExportBtn');
const convoScroll = document.getElementById('convoScroll');
const convoEmpty = document.getElementById('convoEmpty');
const convoMessages = document.getElementById('convoMessages');
const convoInterim = document.getElementById('convoInterim');
const convoInterimText = document.getElementById('convoInterimText');
const speechCaption = document.getElementById('speechCaption');
const speechCaptionText = document.getElementById('speechCaptionText');

const HINT = '<span class="subtitle-hint">Sign something — your translation appears here</span>';

// --- the in-browser recognition engine ---
const engine = new Engine(videoFeed);

// --- browser text-to-speech (Web Speech API — offline, on this device) ---
const ttsSupported = 'speechSynthesis' in window;
let voiceOn = ttsSupported;
let lastSpeakSeq = null;   // set on first state so we don't replay history

function speak(text) {
  if (!voiceOn || !ttsSupported || !text) return;
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 0.95;
  window.speechSynthesis.cancel();  // interrupt any queued speech
  window.speechSynthesis.speak(u);
}

// Robustly silence any in-progress OR queued speech (Chrome's paused-synth quirk).
function stopSpeaking() {
  if (!ttsSupported) return;
  try {
    if (window.speechSynthesis.paused) window.speechSynthesis.resume();
    window.speechSynthesis.cancel();
  } catch (_) {}
}

if (!ttsSupported) {
  voiceBtn.disabled = true;
  voiceLabel.textContent = 'No voice';
}

function applyVoiceButton() {
  voiceBtn.classList.toggle('voice-on', voiceOn);
  voiceBtn.classList.toggle('voice-off', !voiceOn);
  voiceIcon.querySelector('use').setAttribute('href', voiceOn ? '#i-volume' : '#i-mute');
  voiceLabel.textContent = voiceOn ? 'Voice On' : 'Voice Off';
}
applyVoiceButton();

voiceBtn.addEventListener('click', () => {
  if (!ttsSupported) return;
  voiceOn = !voiceOn;
  if (!voiceOn) stopSpeaking();
  applyVoiceButton();
});

clearBtn.addEventListener('click', () => {
  engine.clear();
});

// --- next-sign autocomplete chips (dropped in the static build; always empty) --
function renderSuggestions(suggestions) {
  const list = suggestions || [];
  if (!list.length) {
    suggestionsEl.hidden = true;
    suggestionsEl.innerHTML = '';
    return;
  }
  suggestionsEl.innerHTML = '';
  list.forEach(word => {
    const chip = document.createElement('button');
    chip.className = 'suggestion-chip';
    chip.textContent = word;
    chip.title = 'Likely next sign';
    chip.addEventListener('click', () => highlightGesture(word));
    suggestionsEl.appendChild(chip);
  });
  suggestionsEl.hidden = false;
}

// --- diagnostics: show WHY the last sign did / didn't translate ---
let debugOn = false;
let lastDebugSeq = null;

debugBtn.addEventListener('click', () => {
  debugOn = !debugOn;
  debugBtn.classList.toggle('active', debugOn);
  debugPanel.hidden = !debugOn;
});

// --- practice / learn mode: name a target sign, score the attempt ---
const practiceBtn = document.getElementById('practiceBtn');
const practicePanel = document.getElementById('practicePanel');
const practiceTarget = document.getElementById('practiceTarget');
const practiceVerdict = document.getElementById('practiceVerdict');
const practiceVerdictText = document.getElementById('practiceVerdictText');
const practiceStreak = document.getElementById('practiceStreak');
const practiceBest = document.getElementById('practiceBest');
const practiceAcc = document.getElementById('practiceAcc');
const practiceNextBtn = document.getElementById('practiceNextBtn');
const practiceSkipBtn = document.getElementById('practiceSkipBtn');
const practiceExitBtn = document.getElementById('practiceExitBtn');

// full label set injected by the page; reject labels filtered via CONFIG.
let allLabels = [];
try {
  allLabels = JSON.parse(document.getElementById('vocabData').textContent) || [];
} catch (_) { allLabels = []; }
const normLabel = s => (s || '').toLowerCase().trim().replace(/[_\s]+/g, ' ');
const ignoreLabels = new Set(CONFIG.IGNORE_LABELS.map(normLabel));

const practice = {
  active: false,
  target: '',
  queue: [],
  streak: 0,
  best: 0,
  attempts: 0,
  correct: 0,
  lastSeq: null,
};

function buildPracticeVocab() {
  return allLabels.filter(l => !ignoreLabels.has(normLabel(l)));
}

// Fisher–Yates shuffle into a fresh round queue.
function refillQueue() {
  const v = buildPracticeVocab();
  for (let i = v.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [v[i], v[j]] = [v[j], v[i]];
  }
  practice.queue = v;
}

function updatePracticeStats() {
  practiceStreak.textContent = String(practice.streak);
  practiceBest.textContent = String(practice.best);
  practiceAcc.textContent = practice.attempts
    ? Math.round((practice.correct / practice.attempts) * 100) + '%'
    : '—';
}

function setVerdict(text, state) {
  practiceVerdictText.textContent = text;
  practiceVerdict.className = 'practice-verdict' + (state ? ' ' + state : '');
}

function flashTarget(state) {
  practiceTarget.classList.remove('pop-ok', 'pop-bad');
  if (state) {
    void practiceTarget.offsetWidth;
    practiceTarget.classList.add(state === 'ok' ? 'pop-ok' : 'pop-bad');
  }
}

function nextTarget() {
  if (!practice.queue.length) refillQueue();
  practice.target = practice.queue.pop() || '';
  practiceTarget.textContent = practice.target || '—';
  setVerdict('Perform the sign above.', '');
  if (practice.target) speak(practice.target);
}

function gradeAttempt(dbg) {
  if (!dbg || !dbg.top || dbg.reason === 'not a sign' ||
      dbg.reason === 'lost tracking') {
    setVerdict('Didn’t catch that — try again.', 'neutral');
    return;
  }
  const hit = normLabel(dbg.top) === normLabel(practice.target);
  practice.attempts++;
  if (hit && dbg.accepted) {
    practice.correct++;
    practice.streak++;
    practice.best = Math.max(practice.best, practice.streak);
    setVerdict(`Correct! ${dbg.conf}% confident`, 'ok');
    flashTarget('ok');
    updatePracticeStats();
    setTimeout(() => { if (practice.active) nextTarget(); }, 1400);
    return;
  }
  practice.streak = 0;
  if (hit) {
    setVerdict(`Close — right sign, sign it clearer (${dbg.conf}%)`, 'close');
    flashTarget('bad');
  } else {
    setVerdict(`Try again — that looked like ${dbg.top}`, 'bad');
    flashTarget('bad');
  }
  updatePracticeStats();
}

function enterPractice() {
  practice.active = true;
  practice.streak = practice.best = practice.attempts = practice.correct = 0;
  practice.lastSeq = lastDebugSeq;
  document.body.classList.add('practice-mode');
  practiceBtn.classList.add('active');
  practicePanel.hidden = false;
  updatePracticeStats();
  refillQueue();
  nextTarget();
  engine.setPractice(true);
}

function exitPractice() {
  practice.active = false;
  document.body.classList.remove('practice-mode');
  practiceBtn.classList.remove('active');
  practicePanel.hidden = true;
  engine.setPractice(false);
}

practiceBtn.addEventListener('click', () => {
  if (practice.active) exitPractice(); else enterPractice();
});
practiceNextBtn.addEventListener('click', () => nextTarget());
practiceSkipBtn.addEventListener('click', () => nextTarget());
practiceExitBtn.addEventListener('click', () => exitPractice());

function renderDebug(dbg) {
  if (!debugOn) return;
  if (!dbg) {
    debugVerdict.textContent = '—';
    debugVerdict.className = 'debug-verdict';
    debugTop.textContent = debugConf.textContent = debugMargin.textContent = '—';
    debugHint.textContent = 'Sign, then read the numbers here.';
    return;
  }
  debugTop.textContent = dbg.top;
  debugConf.textContent = dbg.conf + '%';
  debugMargin.textContent = dbg.margin + '%';
  if (dbg.accepted) {
    debugVerdict.textContent = '✓ translated';
    debugVerdict.className = 'debug-verdict ok';
    debugHint.textContent = 'Cleared both gates.';
  } else {
    debugVerdict.textContent = '✕ rejected — ' + (dbg.reason || 'gated');
    debugVerdict.className = 'debug-verdict bad';
    if (dbg.reason === 'low confidence') {
      debugHint.textContent = 'Model unsure — sign it more clearly / larger.';
    } else if (dbg.reason === 'ambiguous') {
      debugHint.textContent = 'Two signs looked alike — make the shape more distinct.';
    } else if (dbg.reason === 'not a sign') {
      debugHint.textContent = 'Read as the background/"not a sign" class.';
    } else {
      debugHint.textContent = '';
    }
  }
}

// --- gesture chip highlight ---
function highlightGesture(word) {
  const norm = (word || '').toLowerCase().trim().replace(/\s+/g, ' ');
  document.querySelectorAll('.gesture-chip').forEach(chip => {
    const c = chip.dataset.gesture.toLowerCase().trim().replace(/[_\s]+/g, ' ');
    chip.classList.toggle('predicted', !!norm && c === norm);
  });
}

// --- render the running sentence ---
const MAX_CAPTION_WORDS = 7;
function renderSentence(sentence, collecting) {
  subtitleInner.innerHTML = '';
  if ((!sentence || sentence.length === 0) && !collecting) {
    subtitleInner.innerHTML = HINT;
    return;
  }
  const words = sentence || [];
  const shown = words.slice(-MAX_CAPTION_WORDS);
  shown.forEach(item => {
    const span = document.createElement('span');
    span.className = 'word ' + (item.conf >= 90 ? 'high' : 'borderline');
    span.textContent = item.word;
    subtitleInner.appendChild(span);
  });
  if (collecting) {
    const cur = document.createElement('span');
    cur.className = 'word current';
    cur.textContent = '…';
    subtitleInner.appendChild(cur);
  }
}

// ===================================================================
//  Two-way conversation: sign -> text bubbles + speech -> text reply
// ===================================================================

let latestSentenceWords = [];   // most recent sentence (for Send)
const transcript = [];          // {kind, text, time}

function timeStamp() {
  const d = new Date();
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return h + ':' + String(m).padStart(2, '0') + ' ' + ampm;
}

function updateConvoActions() {
  const has = transcript.length > 0;
  [convoCopyBtn, convoShareBtn, convoExportBtn, convoClearBtn].forEach(b => {
    if (b) b.disabled = !has;
  });
}

function addMessage(kind, text) {
  text = (text || '').trim();
  if (!text) return;
  convoEmpty.hidden = true;

  const time = timeStamp();
  transcript.push({ kind, text, time });

  const msg = document.createElement('div');
  msg.className = 'msg ' + kind;

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  meta.textContent = (kind === 'signed' ? 'Signed' : 'Spoken') + ' · ' + time;

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.textContent = text;

  msg.appendChild(meta);
  msg.appendChild(bubble);
  convoMessages.appendChild(msg);
  convoScroll.scrollTop = convoScroll.scrollHeight;
  updateConvoActions();
}

function transcriptToText() {
  return transcript
    .map(m => `[${m.time}] ${m.kind === 'signed' ? 'Signed' : 'Spoken'}: ${m.text}`)
    .join('\n');
}

function flashAct(btn, ok) {
  const prev = btn.innerHTML;
  btn.innerHTML = ok ? '&#10003;' : '&#10005;';
  btn.classList.toggle('done', ok);
  setTimeout(() => { btn.innerHTML = prev; btn.classList.remove('done'); }, 1000);
}

convoCopyBtn.addEventListener('click', async () => {
  if (!transcript.length) { flashAct(convoCopyBtn, false); return; }
  try {
    await navigator.clipboard.writeText(transcriptToText());
    flashAct(convoCopyBtn, true);
  } catch (_) {
    flashAct(convoCopyBtn, false);
  }
});

convoShareBtn.addEventListener('click', async () => {
  if (!transcript.length) { flashAct(convoShareBtn, false); return; }
  const text = transcriptToText();
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Gestura conversation', text });
      flashAct(convoShareBtn, true);
    } catch (_) { /* user cancelled */ }
  } else {
    try {
      await navigator.clipboard.writeText(text);
      flashAct(convoShareBtn, true);
    } catch (_) {
      flashAct(convoShareBtn, false);
    }
  }
});

convoExportBtn.addEventListener('click', () => {
  if (!transcript.length) { flashAct(convoExportBtn, false); return; }
  const header = 'Gestura conversation\n' + '='.repeat(28) + '\n\n';
  const blob = new Blob([header + transcriptToText() + '\n'], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}` +
                `${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}` +
                `${String(d.getMinutes()).padStart(2, '0')}`;
  a.href = url;
  a.download = `gestura-${stamp}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  flashAct(convoExportBtn, true);
});

// --- Send: commit the current signed sentence into the conversation ---
function flashSend(label) {
  const prev = sendBtn.innerHTML;
  sendBtn.innerHTML = label;
  sendBtn.disabled = true;
  setTimeout(() => { sendBtn.innerHTML = prev; sendBtn.disabled = false; }, 900);
}

sendBtn.addEventListener('click', () => {
  const text = latestSentenceWords.join(' ').trim();
  if (!text) { flashSend('Nothing yet'); return; }
  addMessage('signed', text);
  if (voiceOn) speak(text);
  engine.clear();                 // fresh next turn
  latestSentenceWords = [];
});

convoClearBtn.addEventListener('click', () => {
  convoMessages.innerHTML = '';
  transcript.length = 0;
  convoEmpty.hidden = false;
  updateConvoActions();
});

updateConvoActions();

// ------------------------------------------------------------------
//  Speech-to-text reply lane (Web Speech API - in-browser, free)
// ------------------------------------------------------------------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let listening = false;
let captionTimer = null;

function showCaption(text, interim) {
  speechCaptionText.textContent = text;
  speechCaption.classList.toggle('interim', !!interim);
  speechCaption.hidden = !text;
  if (captionTimer) clearTimeout(captionTimer);
  if (!interim && text) {
    captionTimer = setTimeout(() => { speechCaption.hidden = true; }, 6000);
  }
}

function applyMicButton() {
  micBtn.classList.toggle('listening', listening);
  micLabel.textContent = listening ? 'Listening…' : 'Speak';
}

if (!SR) {
  micBtn.disabled = true;
  micLabel.textContent = 'No mic';
  micBtn.title = 'Speech recognition needs Chrome or Edge';
} else {
  recognition = new SR();
  recognition.lang = 'en-US';
  recognition.interimResults = true;
  recognition.continuous = true;

  recognition.onresult = (e) => {
    let interim = '', finalTxt = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalTxt += r[0].transcript;
      else interim += r[0].transcript;
    }
    if (interim) {
      convoInterim.hidden = false;
      convoInterimText.textContent = interim;
      showCaption(interim, true);
    }
    if (finalTxt.trim()) {
      addMessage('spoken', finalTxt);
      showCaption(finalTxt.trim(), false);
      convoInterim.hidden = true;
      convoInterimText.textContent = '';
    }
  };

  recognition.onend = () => {
    if (listening) { try { recognition.start(); } catch (_) {} }
    else { convoInterim.hidden = true; }
  };

  recognition.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      listening = false;
      applyMicButton();
      convoInterim.hidden = true;
      showCaption('Microphone blocked - allow mic access to use Speak.', false);
    }
  };

  micBtn.addEventListener('click', () => {
    listening = !listening;
    applyMicButton();
    if (listening) {
      try { recognition.start(); } catch (_) {}
      convoInterim.hidden = false;
      convoInterimText.textContent = 'Listening…';
    } else {
      recognition.stop();
      convoInterim.hidden = true;
    }
  });
}
applyMicButton();

// ===================================================================
//  Engine wiring: replaces EventSource('/state') + MJPEG feed + /config
// ===================================================================
function onState(data) {
  // speak only genuinely new words (skip the backlog on first tick)
  if (lastSpeakSeq === null) {
    lastSpeakSeq = data.speak_seq;
  } else if (data.speak_seq > lastSpeakSeq) {
    lastSpeakSeq = data.speak_seq;
    speak(data.speak_word);
  }

  renderSentence(data.sentence, data.collecting);
  renderSuggestions(data.suggestions);
  latestSentenceWords = (data.sentence || []).map(item => item.word);

  const dbg = data.last_debug;
  if (dbg && dbg.seq !== lastDebugSeq) {
    lastDebugSeq = dbg.seq;
    renderDebug(dbg);
    if (practice.active && dbg.seq !== practice.lastSeq) {
      practice.lastSeq = dbg.seq;
      gradeAttempt(dbg);
    }
  }

  if (data.collecting) {
    segStatus.classList.add('signing');
    segText.textContent = `Signing…  ${data.seg_frames} frames`;
    stateDisplay.textContent = 'Signing';
  } else {
    segStatus.classList.remove('signing');
    segText.textContent = 'Ready — start signing';
    stateDisplay.textContent = 'Ready';
  }

  handsDisplay.textContent = data.hands > 0 ? String(data.hands) : '—';
  highlightGesture(data.last_word);
  renderCamera(data);
}

engine.onState(onState);
engine.onReady(() => {
  feedStatus.style.display = 'none';
  cameraReady = true;
  camHud.hidden = false;
});
engine.onError((err) => {
  const span = feedStatus.querySelector('span');
  const ring = feedStatus.querySelector('.status-ring');
  if (ring) ring.remove();
  const msg = (err && err.name === 'NotAllowedError')
    ? 'Camera blocked — allow camera access and reload.'
    : 'Could not start camera / model. Check permissions and reload.';
  if (span) span.textContent = msg;
  feedStatus.style.display = 'flex';
});

// kick off the engine
engine.init().catch((err) => console.error('Engine init failed:', err));

// --- PWA: register the service worker (installable + offline app shell) ---
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('service-worker.js').catch(() => {});
  });
}

// ------------------------------------------------------------------
//  Accessibility settings (large captions, high contrast, size)
// ------------------------------------------------------------------
const a11yBtn = document.getElementById('a11yBtn');
const a11yMenu = document.getElementById('a11yMenu');
const a11yLargeCap = document.getElementById('a11yLargeCap');
const a11yContrast = document.getElementById('a11yContrast');
const a11ySize = document.getElementById('a11ySize');
const a11ySizeVal = document.getElementById('a11ySizeVal');
const a11yReset = document.getElementById('a11yReset');

const A11Y_KEY = 'signtranslate.a11y';
const a11y = { largeCap: false, contrast: false, size: 100 };

function applyA11y() {
  document.body.classList.toggle('a11y-large-cap', a11y.largeCap);
  document.body.classList.toggle('a11y-contrast', a11y.contrast);
  document.body.style.setProperty('--caption-scale', a11y.size / 100);
  a11yLargeCap.checked = a11y.largeCap;
  a11yContrast.checked = a11y.contrast;
  a11ySize.value = a11y.size;
  a11ySizeVal.textContent = a11y.size + '%';
}

function saveA11y() {
  try { localStorage.setItem(A11Y_KEY, JSON.stringify(a11y)); } catch (_) {}
}

function loadA11y() {
  try {
    const s = JSON.parse(localStorage.getItem(A11Y_KEY) || '{}');
    if (typeof s.largeCap === 'boolean') a11y.largeCap = s.largeCap;
    if (typeof s.contrast === 'boolean') a11y.contrast = s.contrast;
    if (typeof s.size === 'number') a11y.size = s.size;
  } catch (_) {}
  applyA11y();
}

a11yBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const open = a11yMenu.hidden;
  a11yMenu.hidden = !open;
  a11yBtn.setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  if (!a11yMenu.hidden && !a11yMenu.contains(e.target) && e.target !== a11yBtn) {
    a11yMenu.hidden = true;
    a11yBtn.setAttribute('aria-expanded', 'false');
  }
});

a11yLargeCap.addEventListener('change', () => { a11y.largeCap = a11yLargeCap.checked; applyA11y(); saveA11y(); });
a11yContrast.addEventListener('change', () => { a11y.contrast = a11yContrast.checked; applyA11y(); saveA11y(); });
a11ySize.addEventListener('input', () => { a11y.size = parseInt(a11ySize.value, 10); applyA11y(); saveA11y(); });
a11yReset.addEventListener('click', () => { a11y.largeCap = false; a11y.contrast = false; a11y.size = 100; applyA11y(); saveA11y(); });

loadA11y();

// ==================================================================
//  CAMERA FEATURES (snapshot, clip record, PiP, fullscreen, HUD)
//  The engine paints the annotated feed into the #videoFeed <canvas>,
//  so these tools read straight from that canvas.
// ==================================================================
const feedContainer = document.getElementById('feedContainer');
const motionFill = document.getElementById('motionFill');
const motionMark = document.getElementById('motionMark');
const framingGuide = document.getElementById('framingGuide');
const frameCoach = document.getElementById('frameCoach');
const camHud = document.getElementById('camHud');
const hudFps = document.getElementById('hudFps');
const hudHands = document.getElementById('hudHands');
const camTools = document.getElementById('camTools');
const snapBtn = document.getElementById('snapBtn');
const recBtn = document.getElementById('recBtn');
const pipBtn = document.getElementById('pipBtn');
const fsBtn = document.getElementById('fsBtn');
const recIndicator = document.getElementById('recIndicator');
const recTime = document.getElementById('recTime');

let cameraReady = false;

// motion thresholds come straight from the engine config so the meter uses the
// SAME numbers as the segmentation loop.
const camCfg = {
  motion_start: CONFIG.MOTION_START,
  motion_stop: CONFIG.MOTION_STOP,
  max_seg: CONFIG.MAX_SEG,
  min_seg: CONFIG.MIN_SEG,
};
motionMark.style.left = (100 / 1.6) + '%';   // MOTION_START marker at ~62.5%

function renderCamera(data) {
  const range = Math.max(camCfg.motion_start * 1.6, 1e-6);
  const pct = Math.min(100, ((data.motion || 0) / range) * 100);
  motionFill.style.width = pct.toFixed(1) + '%';
  feedContainer.classList.toggle('is-signing', !!data.collecting);

  if (typeof data.fps === 'number') hudFps.textContent = data.fps.toFixed(0);
  hudHands.textContent = String(data.hands || 0);

  const showGuide = cameraReady && !data.collecting && (data.hands || 0) === 0;
  framingGuide.hidden = !showGuide;
  if (showGuide) frameCoach.textContent = 'Center your hands in the frame';
}

function camStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
         `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ---- snapshot: one still of the annotated feed (straight from the canvas) ----
snapBtn.addEventListener('click', () => {
  if (!videoFeed.width || !videoFeed.height) return;
  try {
    videoFeed.toBlob(blob => { if (blob) downloadBlob(blob, `gestura-${camStamp()}.png`); }, 'image/png');
  } catch (_) { return; }
  feedContainer.classList.remove('snap-flash');
  void feedContainer.offsetWidth;
  feedContainer.classList.add('snap-flash');
  snapBtn.classList.add('flash');
  setTimeout(() => snapBtn.classList.remove('flash'), 700);
});

// ---- clip recording via MediaRecorder over the canvas stream ----
let recorder = null;
let recChunks = [];
let recTimer = null;
let recStart = 0;
const recSupported = 'MediaRecorder' in window && !!HTMLCanvasElement.prototype.captureStream;

if (!recSupported) {
  recBtn.disabled = true;
  recBtn.title = 'Recording not supported in this browser';
}

function fmtDur(ms) {
  const s = Math.floor(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function startRecording() {
  if (!recSupported || recorder) return;
  const stream = videoFeed.captureStream(30);
  const types = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mime = types.find(t => MediaRecorder.isTypeSupported(t)) || '';
  let rec;
  try {
    rec = mime ? new MediaRecorder(stream, { mimeType: mime })
               : new MediaRecorder(stream);
  } catch (_) { return; }
  recorder = rec;
  recChunks = [];
  rec.ondataavailable = e => { if (e.data && e.data.size) recChunks.push(e.data); };
  rec.onstop = () => {
    const blob = new Blob(recChunks, { type: rec.mimeType || 'video/webm' });
    if (blob.size) downloadBlob(blob, `gestura-${camStamp()}.webm`);
  };
  rec.start();
  recStart = Date.now();
  recBtn.classList.add('recording');
  recBtn.querySelector('use').setAttribute('href', '#i-stop');
  recBtn.title = 'Stop recording';
  camTools.classList.add('pinned');
  recIndicator.hidden = false;
  recTime.textContent = '0:00';
  recTimer = setInterval(() => { recTime.textContent = fmtDur(Date.now() - recStart); }, 250);
}

function stopRecording() {
  if (!recorder) return;
  try { recorder.stop(); } catch (_) {}
  recorder = null;
  clearInterval(recTimer);
  recTimer = null;
  recBtn.classList.remove('recording');
  recBtn.querySelector('use').setAttribute('href', '#i-record');
  recBtn.title = 'Record a clip';
  camTools.classList.remove('pinned');
  recIndicator.hidden = true;
}

recBtn.addEventListener('click', () => {
  if (recorder) stopRecording(); else startRecording();
});

// ---- Picture-in-Picture (canvas stream -> hidden <video> -> PiP) ----
const pipVideo = document.createElement('video');
pipVideo.muted = true;
pipVideo.playsInline = true;
let pipActive = false;
const pipSupported = document.pictureInPictureEnabled &&
                     typeof pipVideo.requestPictureInPicture === 'function';

if (pipSupported) {
  pipBtn.hidden = false;
  pipVideo.addEventListener('leavepictureinpicture', () => {
    pipActive = false;
    pipVideo.pause();
    pipBtn.classList.remove('flash');
  });
}

pipBtn.addEventListener('click', async () => {
  if (!pipSupported) return;
  if (pipActive) { try { await document.exitPictureInPicture(); } catch (_) {} return; }
  try {
    if (!pipVideo.srcObject) pipVideo.srcObject = videoFeed.captureStream(30);
    await pipVideo.play();
    await pipVideo.requestPictureInPicture();
    pipActive = true;
    pipBtn.classList.add('flash');
  } catch (_) { /* entering PiP failed */ }
});

// ---- fullscreen ----
fsBtn.addEventListener('click', () => {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else {
    feedContainer.requestFullscreen?.().catch(() => {});
  }
});

// ---- keyboard shortcuts (ignore while typing in a field) ----
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (e.key === 'f' || e.key === 'F') { fsBtn.click(); }
  else if (e.key === 'p' || e.key === 'P') { snapBtn.click(); }
});

// ==================================================================
//  MOBILE APP SHELL — bottom tab-bar navigation + control relocation
// ==================================================================
const appEl = document.querySelector('.app');
const tabbar = document.getElementById('tabbar');
const actionDock = document.getElementById('actionDock');
const moreControls = document.getElementById('moreControls');
const a11yWrap = document.querySelector('.a11y-wrap');

const RELOCATE = [
  { el: sendBtn,   to: actionDock },
  { el: micBtn,    to: actionDock },
  { el: clearBtn,  to: actionDock },
  { el: voiceBtn,  to: moreControls },
  { el: debugBtn,  to: moreControls },
  { el: a11yWrap,  to: moreControls },
].filter(r => r.el && r.to);

RELOCATE.forEach(r => r.el.parentNode.insertBefore(r.anchor = document.createComment('dock-slot'), r.el));

const mobileMQ = window.matchMedia('(max-width: 768px)');

function applyLayout() {
  const mobile = mobileMQ.matches;
  RELOCATE.forEach(r => {
    if (mobile) {
      if (r.el.parentNode !== r.to) r.to.appendChild(r.el);
    } else if (r.el.previousSibling !== r.anchor) {
      r.anchor.parentNode.insertBefore(r.el, r.anchor.nextSibling);
    }
  });
}
mobileMQ.addEventListener('change', applyLayout);
let layoutTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(layoutTimer);
  layoutTimer = setTimeout(applyLayout, 150);
});
applyLayout();

// ---- tab navigation: switch the .app[data-tab] view ----
const TAB_ORDER = ['translate', 'chat', 'practice', 'more'];

function setTab(tab) {
  if (!TAB_ORDER.includes(tab)) return;
  appEl.dataset.tab = tab;
  document.querySelectorAll('.tab-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab));

  const inPractice = document.body.classList.contains('practice-mode');
  if (tab === 'practice' && !inPractice) practiceBtn.click();
  else if (tab !== 'practice' && inPractice) practiceBtn.click();
}

tabbar.addEventListener('click', (e) => {
  const btn = e.target.closest('.tab-btn');
  if (btn) setTab(btn.dataset.tab);
});

const practiceObserver = new MutationObserver(() => {
  if (!mobileMQ.matches) return;
  const inPractice = document.body.classList.contains('practice-mode');
  if (inPractice && appEl.dataset.tab !== 'practice') setTab('practice');
  else if (!inPractice && appEl.dataset.tab === 'practice') setTab('translate');
});
practiceObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
