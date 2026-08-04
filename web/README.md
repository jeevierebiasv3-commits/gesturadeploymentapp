# Gestura — browser build (`web/`)

A **fully client-side** version of the Stage-2 motion translator. Unlike the Flask
app (`app_sequence.py`), which owns the webcam on the server, this build runs the
*entire* recognition pipeline in the visitor's browser:

- **MediaPipe Hands** (via `@mediapipe/tasks-vision`, WASM) tracks both hands,
- **TensorFlow.js** runs the GRU motion model (`seq_model.h5`, converted),
- the same **motion-gated segmentation + acceptance gates** as `live_sequence.py`,
  ported to JS in `js/engine.js`,
- **Web Speech API** for text-to-speech and speech-to-text (offline, on-device).

Nothing is uploaded — the camera never leaves the browser. That makes it a static
site, hostable anywhere (Vercel, GitHub Pages, Netlify, any static host).

## What's here

```
index.html            static app shell (no server templating)
css/                   style.css + sequence.css (copied from ../static)
js/hand_features.js    JS port of ../hand_features.py (feature vectors) — numerically
                       verified identical to the Python version
js/engine.js           camera + MediaPipe + segmentation + TF.js classify → state
js/app.js              UI controller (ported from ../static/sequence.js)
model/                 seq_model.h5 converted to a TF.js GRAPH model + seq_labels.json
manifest.webmanifest   PWA manifest
service-worker.js      offline app-shell + model caching
vercel.json            static hosting config + cache headers
```

## Run locally

Any static file server works (a server is needed — ES modules don't load over
`file://`, and `getUserMedia` needs `localhost` or HTTPS):

```bash
venv/Scripts/python.exe -m http.server 8000 --directory web
```

Open http://localhost:8000 and grant camera access. Sign a motion sign (e.g. wave
for **Hello**); it appears in the caption and is spoken aloud.

## Deploy to Vercel

The `web/` folder is a static site — no build step.

- **Dashboard:** import the repo, set the **Root Directory** to `web`, framework
  preset **Other**. Deploy.
- **CLI:** from `web/`, run `vercel` (then `vercel --prod`).

`getUserMedia` requires HTTPS; Vercel provides it automatically.

## Regenerating the model

If you retrain (`python train_sequence_model.py` → new `seq_model.h5`), reconvert:

```bash
venv/Scripts/python.exe -m pip install --no-deps tensorflowjs==4.17.0 tensorflow-hub
venv/Scripts/python.exe convert_to_tfjs.py
```

This writes `web/model/model.json` + weight shards. It converts to a **graph
model** (not a layers model) on purpose — the GRU was trained with Keras 2's
`reset_after=True`, which tfjs-layers' `GRUCell` rejects; a graph model traces the
ops instead and loads fine. `convert_to_tfjs.py` also stubs
`tensorflow_decision_forests` so `tensorflowjs` imports on Windows.

`seq_labels.json` in `web/model/` must match the model's output width — recopy it
from the project root after retraining if the label set changed.

> The two conversion packages are installed with `--no-deps` so they don't disturb
> the committed venv's `tensorflow`/`numpy`. You can `pip uninstall tensorflowjs
> tensorflow-hub` after converting if you want the venv pristine.

## Not included (vs. the Flask build)

- **LLM "Polish"** (`llm.py` / Ollama) — server-only; needs a local model.
- **Learned autocomplete** (`suggest.py`) — server-only.

Everything else — two-way conversation, practice mode, accessibility, snapshot /
record / PiP / fullscreen, the mobile tab bar, the "why" debug panel — carries over.
The desktop / PyInstaller build (`app_sequence.py`, `DEPLOY.md`) is untouched.
