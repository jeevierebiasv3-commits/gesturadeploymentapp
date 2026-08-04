"""
convert_to_tfjs.py  (one-off, dev-only — not part of the runtime)
-----------------------------------------------------------------
Converts the trained Stage-2 GRU model (seq_model.h5) into the TensorFlow.js
GRAPH model format so it can run in the browser (see web/). Outputs web/model/:
    model.json          graph topology + weights manifest
    group1-shard*.bin   binary weight shards
Then tf.loadGraphModel('model/model.json') loads it client-side.

WHY A GRAPH MODEL (not a Layers model): the GRU layers were trained with Keras 2's
default reset_after=True (the cuDNN-compatible variant). tfjs-layers' GRUCell
rejects reset_after=True ("GRUCell does not support reset_after parameter set to
true"), so a Layers conversion won't load in the browser. Converting via a
SavedModel to a GRAPH model traces the concrete TF ops instead of reconstructing
Keras layers, so the reset_after math is captured as ops and loads fine.

Run (from the project root, using the committed venv):
    venv\Scripts\python.exe convert_to_tfjs.py

Requires tensorflowjs installed in the venv:
    venv\Scripts\python.exe -m pip install --no-deps tensorflowjs==4.17.0 tensorflow-hub

NOTE (Windows): tensorflowjs imports tensorflow_decision_forests at module load,
which has no Windows wheel. We only convert a plain Keras model, so TFDF is never
actually used — we register a lightweight stub module before importing tfjs so the
import succeeds. This does not affect the conversion.
"""

import os
import sys
import types
import shutil
import tempfile

# --- stub tensorflow_decision_forests so tensorflowjs imports on Windows ---
if "tensorflow_decision_forests" not in sys.modules:
    sys.modules["tensorflow_decision_forests"] = types.ModuleType(
        "tensorflow_decision_forests")

import tensorflow as tf  # noqa: E402
from tensorflowjs.converters import convert_tf_saved_model  # noqa: E402

SRC = "seq_model.h5"
OUT_DIR = os.path.join("web", "model")


def main():
    if not os.path.isfile(SRC):
        print(f"ERROR: {SRC} not found. Train the model first "
              f"(python train_sequence_model.py).")
        sys.exit(1)

    print(f"Loading {SRC} ...")
    model = tf.keras.models.load_model(SRC)
    model.summary()

    # 1) export to a temporary TF SavedModel (with a serving signature)
    saved_dir = tempfile.mkdtemp(prefix="gestura_savedmodel_")
    try:
        print(f"\nSaving intermediate SavedModel -> {saved_dir} ...")
        tf.keras.models.save_model(model, saved_dir, save_format="tf")

        # 2) convert the SavedModel to a TF.js graph model
        os.makedirs(OUT_DIR, exist_ok=True)
        # keep the model's own labels file, wipe any prior conversion output
        keep = {"seq_labels.json"}
        for f in os.listdir(OUT_DIR):
            if f not in keep:
                os.remove(os.path.join(OUT_DIR, f))
        print(f"Converting SavedModel -> TensorFlow.js graph model -> {OUT_DIR}/ ...")
        convert_tf_saved_model(saved_dir, OUT_DIR)
    finally:
        shutil.rmtree(saved_dir, ignore_errors=True)

    files = sorted(os.listdir(OUT_DIR))
    print("\nWrote:")
    for f in files:
        p = os.path.join(OUT_DIR, f)
        print(f"  {f:<28} {os.path.getsize(p):>10} bytes")
    print("\nDone. Load in the browser with "
          "tf.loadGraphModel('model/model.json').")


if __name__ == "__main__":
    main()
