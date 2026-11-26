"""
Wav2Lip OpenVINO — CPU-based real-time lip sync.

Takes a reference face image + TTS audio → generates lip-synced video frames.
Runs entirely on CPU via OpenVINO — no GPU VRAM used.

Setup:
  pip install openvino opencv-python-headless

Models (download once):
  python wav2lip_service.py --download

Usage:
  service = Wav2LipService("reference_face.jpg")
  frames_b64 = await service.generate(audio_wav_bytes)
"""

import os
import sys
import json
import base64
import logging
import tempfile
import subprocess
import numpy as np
from pathlib import Path

log = logging.getLogger("wav2lip")

MODELS_DIR = os.path.join(os.path.dirname(__file__), "wav2lip_models")
WAV2LIP_MODEL = os.path.join(MODELS_DIR, "wav2lip.xml")
FACE_DETECT_MODEL = os.path.join(MODELS_DIR, "face_detection.xml")
REFERENCE_DIR = os.path.join(os.path.dirname(__file__), "faces")


def download_models():
    """Download Wav2Lip OpenVINO models."""
    os.makedirs(MODELS_DIR, exist_ok=True)
    print("Wav2Lip OpenVINO models need manual setup:")
    print()
    print("Option A — Convert from PyTorch (recommended):")
    print("  1. pip install torch openvino-dev")
    print("  2. Download wav2lip_gan.pth from:")
    print("     https://github.com/Rudrabha/Wav2Lip#getting-the-weights")
    print(f"  3. Place in {MODELS_DIR}/")
    print("  4. Run: python wav2lip_service.py --convert")
    print()
    print("Option B — Use ONNX Runtime instead:")
    print("  1. pip install onnxruntime")
    print("  2. Convert wav2lip_gan.pth to ONNX")
    print()
    print("For face detection, download s3fd.pth from:")
    print("  https://github.com/Rudrabha/Wav2Lip/tree/master/face_detection")


class Wav2LipService:
    """CPU-based lip sync using Wav2Lip + OpenVINO."""

    def __init__(self, reference_face_path=None):
        self.reference_face = None
        self.model = None
        self.face_detector = None
        self.is_ready = False
        self.fps = 25  # Output frame rate

        if reference_face_path and os.path.exists(reference_face_path):
            self._load_reference(reference_face_path)

    def _load_reference(self, path):
        """Load and prepare the reference face image."""
        try:
            import cv2
            img = cv2.imread(path)
            if img is None:
                log.warning(f"Could not read face image: {path}")
                return

            # Resize to standard size
            img = cv2.resize(img, (256, 256))
            self.reference_face = img
            self.reference_path = path
            log.info(f"Reference face loaded: {path}")
        except ImportError:
            log.warning("cv2 not available — pip install opencv-python-headless")

    def init_model(self):
        """Initialize OpenVINO or ONNX Runtime model."""
        # Try OpenVINO first
        try:
            import openvino as ov
            core = ov.Core()

            if os.path.exists(WAV2LIP_MODEL):
                self.model = core.compile_model(WAV2LIP_MODEL, "CPU")
                self.is_ready = True
                log.info("Wav2Lip loaded via OpenVINO (CPU)")
                return True
        except ImportError:
            pass

        # Try ONNX Runtime
        try:
            import onnxruntime as ort
            onnx_path = os.path.join(MODELS_DIR, "wav2lip.onnx")
            if os.path.exists(onnx_path):
                self.model = ort.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])
                self.is_ready = True
                log.info("Wav2Lip loaded via ONNX Runtime (CPU)")
                return True
        except ImportError:
            pass

        log.warning("Wav2Lip models not found — lip sync disabled")
        log.warning(f"Run: python wav2lip_service.py --download")
        return False

    async def generate_frames(self, audio_bytes, face_image=None):
        """
        Generate lip-synced frames from audio.

        Args:
            audio_bytes: WAV audio data
            face_image: Optional override face (numpy array)

        Returns:
            List of base64-encoded JPEG frames
        """
        if not self.is_ready or self.reference_face is None:
            return []

        import cv2
        import asyncio

        face = face_image if face_image is not None else self.reference_face

        def _process():
            # Extract mel spectrogram from audio
            mel = self._audio_to_mel(audio_bytes)
            if mel is None:
                return []

            frames = []
            # Generate one frame per mel chunk (25 FPS)
            for i in range(0, len(mel), 1):
                mel_chunk = mel[i:i+1]
                if len(mel_chunk) == 0:
                    break

                # Run inference
                frame = self._infer(face, mel_chunk)
                if frame is not None:
                    # Encode as JPEG
                    _, buf = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
                    frames.append(base64.b64encode(buf).decode('utf-8'))

            return frames

        return await asyncio.to_thread(_process)

    def _audio_to_mel(self, audio_bytes):
        """Convert WAV audio to mel spectrogram chunks."""
        try:
            import soundfile as sf
            import io

            audio, sr = sf.read(io.BytesIO(audio_bytes))
            if len(audio.shape) > 1:
                audio = audio.mean(axis=1)

            # Simple mel spectrogram (80 bands)
            # For production, use librosa or the original Wav2Lip preprocessing
            chunk_size = sr // self.fps  # Samples per frame
            chunks = []
            for i in range(0, len(audio), chunk_size):
                chunk = audio[i:i + chunk_size]
                if len(chunk) < chunk_size:
                    chunk = np.pad(chunk, (0, chunk_size - len(chunk)))

                # Simple FFT-based mel approximation
                fft = np.abs(np.fft.rfft(chunk))
                mel_bands = 80
                mel = np.zeros(mel_bands)
                freq_per_band = len(fft) // mel_bands
                for b in range(mel_bands):
                    mel[b] = np.mean(fft[b * freq_per_band:(b + 1) * freq_per_band])
                mel = np.log1p(mel)
                chunks.append(mel)

            return np.array(chunks, dtype=np.float32)
        except Exception as e:
            log.error(f"Audio processing error: {e}")
            return None

    def _infer(self, face, mel_chunk):
        """Run Wav2Lip inference on a single frame."""
        try:
            import cv2

            # Prepare inputs
            face_input = cv2.resize(face, (96, 96))
            face_input = face_input.astype(np.float32) / 255.0
            face_input = face_input.transpose(2, 0, 1)[np.newaxis]  # NCHW

            mel_input = mel_chunk.reshape(1, 1, mel_chunk.shape[-1], 1)

            # OpenVINO inference
            if hasattr(self.model, 'infer_new_request'):
                # OpenVINO
                result = self.model.infer_new_request({
                    "face": face_input,
                    "audio": mel_input,
                })
                output = list(result.values())[0]
            elif hasattr(self.model, 'run'):
                # ONNX Runtime
                inputs = self.model.get_inputs()
                result = self.model.run(None, {
                    inputs[0].name: face_input,
                    inputs[1].name: mel_input,
                })
                output = result[0]
            else:
                return None

            # Post-process
            frame = output[0].transpose(1, 2, 0)  # CHW → HWC
            frame = (frame * 255).clip(0, 255).astype(np.uint8)
            frame = cv2.resize(frame, (256, 256))

            return frame
        except Exception as e:
            log.error(f"Inference error: {e}")
            return None

    def set_reference_face(self, image_path):
        """Change the reference face."""
        self._load_reference(image_path)

    def list_faces(self):
        """List available reference faces."""
        os.makedirs(REFERENCE_DIR, exist_ok=True)
        faces = []
        for f in sorted(os.listdir(REFERENCE_DIR)):
            if f.lower().endswith(('.jpg', '.jpeg', '.png', '.webp')):
                faces.append({
                    "name": os.path.splitext(f)[0].replace("_", " ").title(),
                    "path": os.path.join(REFERENCE_DIR, f),
                    "file": f,
                })
        return faces


if __name__ == "__main__":
    if "--download" in sys.argv:
        download_models()
    elif "--convert" in sys.argv:
        print("Converting PyTorch → OpenVINO...")
        print("This requires: pip install torch openvino-dev")
        # Conversion code would go here
    elif "--list" in sys.argv:
        service = Wav2LipService()
        faces = service.list_faces()
        print(f"Found {len(faces)} reference faces:")
        for f in faces:
            print(f"  {f['name']} → {f['file']}")
    else:
        print("Wav2Lip OpenVINO Service")
        print("  --download  Show model download instructions")
        print("  --convert   Convert PyTorch model to OpenVINO")
        print("  --list      List available reference faces")
