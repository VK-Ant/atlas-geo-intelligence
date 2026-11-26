"""
Build a TFLite VAD model for LiteRT.js browser inference.

Creates a lightweight neural Voice Activity Detection model
that runs in the browser via LiteRT.js / TFLite WASM runtime.

Usage:
    pip install tensorflow numpy
    python convert_vad_model.py

Output:
    ../frontend/public/models/vad_model.tflite
"""

import os
import sys
import numpy as np

MODEL_DIR = os.path.join(os.path.dirname(__file__), "..", "frontend", "public", "models")


def build_and_export():
    """Build a small VAD model with TensorFlow and export to .tflite."""
    try:
        os.environ["TF_CPP_MIN_LOG_LEVEL"] = "3"
        import tensorflow as tf
        tf.get_logger().setLevel("ERROR")
    except ImportError:
        print("ERROR: TensorFlow not installed.")
        print("  pip install tensorflow")
        sys.exit(1)

    print("[1/4] Building MicroVAD model...")

    # Simple 1D CNN: 480 float32 samples (30ms @ 16kHz) -> speech probability
    model = tf.keras.Sequential([
        tf.keras.layers.InputLayer(input_shape=(480,)),
        tf.keras.layers.Reshape((480, 1)),
        tf.keras.layers.Conv1D(8, 16, strides=8, padding="same", activation="relu"),
        tf.keras.layers.Conv1D(16, 8, strides=4, padding="same", activation="relu"),
        tf.keras.layers.GlobalAveragePooling1D(),
        tf.keras.layers.Dense(1, activation="sigmoid"),
    ])

    model.summary()
    params = model.count_params()
    print(f"   Parameters: {params:,} ({params * 4 / 1024:.1f} KB)")

    # ── Train on synthetic data ──────────────────────────────────────
    print("\n[2/4] Training on synthetic speech/silence patterns...")

    np.random.seed(42)
    n_samples = 5000

    # Generate synthetic training data
    X = []
    y = []

    for _ in range(n_samples):
        if np.random.random() > 0.5:
            # Simulate speech: higher energy, moderate frequency content
            amplitude = np.random.uniform(0.02, 0.5)
            freq = np.random.uniform(80, 400)
            t = np.linspace(0, 0.03, 480)
            signal = amplitude * np.sin(2 * np.pi * freq * t)
            # Add harmonics
            signal += amplitude * 0.3 * np.sin(2 * np.pi * freq * 2 * t)
            signal += np.random.normal(0, 0.005, 480)
            X.append(signal.astype(np.float32))
            y.append(1.0)
        else:
            # Simulate silence/noise: very low energy
            noise_level = np.random.uniform(0.0001, 0.008)
            signal = np.random.normal(0, noise_level, 480)
            X.append(signal.astype(np.float32))
            y.append(0.0)

    X = np.array(X, dtype=np.float32)
    y = np.array(y, dtype=np.float32)

    model.compile(optimizer="adam", loss="binary_crossentropy", metrics=["accuracy"])
    model.fit(X, y, epochs=15, batch_size=64, validation_split=0.2, verbose=1)

    # Test
    loss, acc = model.evaluate(X, y, verbose=0)
    print(f"   Training accuracy: {acc:.1%}")

    # ── Convert to TFLite ────────────────────────────────────────────
    print("\n[3/4] Converting to TFLite...")

    converter = tf.lite.TFLiteConverter.from_keras_model(model)
    converter.optimizations = [tf.lite.Optimize.DEFAULT]
    converter.target_spec.supported_types = [tf.float32]
    tflite_model = converter.convert()

    # ── Save ─────────────────────────────────────────────────────────
    os.makedirs(MODEL_DIR, exist_ok=True)
    output_path = os.path.join(MODEL_DIR, "vad_model.tflite")

    with open(output_path, "wb") as f:
        f.write(tflite_model)

    size_kb = len(tflite_model) / 1024
    print(f"\n[4/4] Saved: {output_path}")
    print(f"   Size: {size_kb:.1f} KB")

    # ── Verify ───────────────────────────────────────────────────────
    print("\n   Verifying...")
    interpreter = tf.lite.Interpreter(model_content=tflite_model)
    interpreter.allocate_tensors()

    input_details = interpreter.get_input_details()
    output_details = interpreter.get_output_details()

    # Test with silence
    silence = np.zeros((1, 480), dtype=np.float32)
    interpreter.set_tensor(input_details[0]["index"], silence)
    interpreter.invoke()
    silence_score = interpreter.get_tensor(output_details[0]["index"])[0][0]

    # Test with speech-like signal
    t = np.linspace(0, 0.03, 480)
    speech = (0.1 * np.sin(2 * np.pi * 200 * t)).reshape(1, 480).astype(np.float32)
    interpreter.set_tensor(input_details[0]["index"], speech)
    interpreter.invoke()
    speech_score = interpreter.get_tensor(output_details[0]["index"])[0][0]

    print(f"   Silence → {silence_score:.4f} (should be < 0.3)")
    print(f"   Speech  → {speech_score:.4f} (should be > 0.7)")
    print(f"\n   Done! Place vad_model.tflite in frontend/public/models/")


if __name__ == "__main__":
    build_and_export()
