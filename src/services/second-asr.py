"""单机复听服务。标准输入每行一段 8 kHz 单声道 PCM，不保存语音或转写。"""
import base64
import json
import sys
from pathlib import Path

import numpy as np
import sherpa_onnx

root = Path(sys.argv[1])
recognizer = sherpa_onnx.OfflineRecognizer.from_paraformer(
    paraformer=str(root / "model.int8.onnx"), tokens=str(root / "tokens.txt"),
    num_threads=2, sample_rate=16000, feature_dim=80, provider="cpu"
)


def decode(data):
    raw = base64.b64decode(data, validate=True)
    if not 160 <= len(raw) <= 24 * 16000 or len(raw) % 2:
        raise ValueError("PCM 长度错误")
    samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768
    # 端点填充和静音也可能解出流畅的短句，不能把恒定信号当作观点。
    if np.ptp(samples) == 0:
        return ""
    stream = recognizer.create_stream()
    stream.accept_waveform(8000, np.pad(samples, (1200, 2400)))
    recognizer.decode_stream(stream)
    return stream.result.text.strip()


def serve():
    print('{"ready":true}', flush=True)
    for line in sys.stdin:
        job = json.loads(line)
        try:
            text = decode(job["audio"])
            result = {"id": job["id"], "text": text}
        except Exception:
            result = {"id": job["id"], "error": True}
        print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    serve()
