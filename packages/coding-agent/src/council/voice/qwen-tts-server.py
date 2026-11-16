#!/usr/bin/env python3
"""omp council TTS server: Qwen3-TTS-12Hz Base (faster-qwen3-tts 0.5.4) over a 0600 unix socket.

Protocol: newline-delimited JSON both ways (see src/council/voice/qwen-tts.ts).
  {"id","op":"hello"}                       -> {"id","type":"hello","models":[...],"device","protocol":1}
  {"id","op":"synth","text","language","model","chunk_size","ref_audio","ref_text"}
                                            -> {"id","type":"chunk","sr","pcm":<base64 int16 mono>}...
                                               {"id","type":"done","audio_s","synth_s","ttfa_s","model","cancelled"}
  {"id","op":"cancel","target"}             -> the target's stream ends with done{cancelled:true}
One synthesis runs on the GPU at a time. Memory is shared with omp-local's vLLM (its guard kills it when
MemAvailable runs low), so only the 0.6B model loads at start; the 1.7B model loads in the background after the
first utterance when MemAvailable is above --mem-floor-gib, and is dropped again when memory gets tight.
A request for a model that is not loaded is served by the loaded one; `done.model` names the model actually used.
"""
import argparse
import base64
import json
import os
import signal
import socket
import socketserver
import sys
import threading
import time

import numpy as np

MODELS = {"1.7B": "Qwen/Qwen3-TTS-12Hz-1.7B-Base", "0.6B": "Qwen/Qwen3-TTS-12Hz-0.6B-Base"}
_loaded = {}
_load_lock = threading.Lock()
_gpu_lock = threading.Lock()
_floor_bytes = 12 * 1024**3
_big_loading = threading.Event()


def mem_available():
    with open("/proc/meminfo") as fh:
        for line in fh:
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) * 1024
    return 0


def load_big_in_background():
    if "1.7B" in _loaded or _big_loading.is_set() or mem_available() < _floor_bytes:
        return
    _big_loading.set()

    def run():
        try:
            model("1.7B")
        except Exception as exc:  # stays on 0.6B
            print(f"1.7B load failed: {exc}", file=sys.stderr, flush=True)
        finally:
            _big_loading.clear()

    threading.Thread(target=run, daemon=True).start()


def pressure_watch():
    """Drop the 1.7B model when MemAvailable falls under the floor (vLLM's guard would kill omp-local-llm)."""
    while True:
        time.sleep(10)
        if "1.7B" in _loaded and mem_available() < _floor_bytes and _gpu_lock.acquire(blocking=False):
            try:
                with _load_lock:
                    _loaded.pop("1.7B", None)
                import gc

                import torch

                gc.collect()
                torch.cuda.empty_cache()
                print("dropped 1.7B under memory pressure", file=sys.stderr, flush=True)
            finally:
                _gpu_lock.release()


def prefault(repo):
    """Read the weights once so loading does not page-fault through mmap onto the unified-memory GPU.

    On GB10 the default mmap path copied untouched pages at a few MB/s (omp-local saw 472-757 s);
    a sequential read puts the files in the page cache first (seconds for ~4 GB).
    """
    from huggingface_hub import snapshot_download

    root = snapshot_download(repo, local_files_only=True)
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            if name.endswith(".safetensors"):
                with open(os.path.join(dirpath, name), "rb", buffering=0) as fh:
                    while fh.read(64 << 20):
                        pass


def model(size):
    with _load_lock:
        if size not in _loaded:
            from faster_qwen3_tts import FasterQwen3TTS

            prefault(MODELS[size])

            m = FasterQwen3TTS.from_pretrained(MODELS[size], local_files_only=True)
            m.warmup(prefill_len=100)
            _loaded[size] = m
        return _loaded[size]


def pcm16_b64(audio):
    a = np.clip(np.asarray(audio, dtype=np.float32).reshape(-1), -1.0, 1.0)
    return base64.b64encode((a * 32767.0).astype("<i2").tobytes()).decode("ascii")


class Conn(socketserver.StreamRequestHandler):
    def setup(self):
        super().setup()
        self.wlock = threading.Lock()
        self.cancelled = set()

    def send(self, obj):
        data = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
        with self.wlock:
            self.wfile.write(data)
            self.wfile.flush()

    def synth(self, req):
        rid = req["id"]
        wanted = req.get("model") if req.get("model") in MODELS else "1.7B"
        size = wanted if wanted in _loaded else "0.6B"
        try:
            # A loaded model is used without the load lock: a background 1.7B load holds it for minutes.
            m = _loaded.get(size) or model(size)
            started = time.perf_counter()
            ttfa = None
            audio_s = 0.0
            cancelled = False
            with _gpu_lock:
                gen = m.generate_voice_clone_streaming(
                    text=req["text"],
                    language=req.get("language", "English"),
                    ref_audio=req["ref_audio"],
                    ref_text=req.get("ref_text", ""),
                    chunk_size=int(req.get("chunk_size", 4)),
                )
                try:
                    for audio, sr, _info in gen:
                        if rid in self.cancelled:
                            cancelled = True
                            break
                        a = np.asarray(audio, dtype=np.float32).reshape(-1)
                        if a.size == 0:
                            continue
                        if ttfa is None:
                            ttfa = time.perf_counter() - started
                        audio_s += a.size / float(sr)
                        self.send({"id": rid, "type": "chunk", "sr": int(sr), "pcm": pcm16_b64(a)})
                finally:
                    gen.close()
            self.send(
                {
                    "id": rid,
                    "type": "done",
                    "audio_s": audio_s,
                    "synth_s": time.perf_counter() - started,
                    "ttfa_s": ttfa if ttfa is not None else 0.0,
                    "model": size,
                    "cancelled": cancelled,
                }
            )
        except Exception as exc:  # reported to the client; the server keeps running
            self.send({"id": rid, "type": "error", "error": f"{type(exc).__name__}: {exc}"})
        finally:
            self.cancelled.discard(rid)
            if wanted == "1.7B":
                load_big_in_background()

    def handle(self):
        for raw in self.rfile:
            line = raw.decode("utf-8").strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except json.JSONDecodeError:
                continue
            op = req.get("op")
            if op == "hello":
                self.send({"id": req.get("id"), "type": "hello", "models": sorted(_loaded), "device": "cuda", "protocol": 1})
            elif op == "cancel":
                self.cancelled.add(req.get("target"))
            elif op == "synth":
                threading.Thread(target=self.synth, args=(req,), daemon=True).start()


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--socket", required=True)
    ap.add_argument("--preload", default="0.6B", help="comma-separated model sizes to load at start")
    ap.add_argument(
        "--mem-floor-gib",
        type=float,
        default=float(os.environ.get("OMP_COUNCIL_MEM_FLOOR_GIB", "12")),
        help="never load 1.7B below this MemAvailable (same floor the daemon uses)",
    )
    args = ap.parse_args()
    global _floor_bytes
    _floor_bytes = int(args.mem_floor_gib * 1024**3)
    threading.Thread(target=pressure_watch, daemon=True).start()
    for size in [s.strip() for s in args.preload.split(",") if s.strip()]:
        if size not in MODELS:
            sys.exit(f"unknown model size {size}; expected one of {sorted(MODELS)}")
        model(size)
    if os.path.exists(args.socket):
        try:
            probe = socket.socket(socket.AF_UNIX)
            probe.connect(args.socket)
            probe.close()
            sys.exit(f"another TTS server is serving {args.socket}")
        except OSError:
            os.unlink(args.socket)
    old = os.umask(0o177)
    try:
        server = Server(args.socket, Conn)
    finally:
        os.umask(old)
    os.chmod(args.socket, 0o600)

    def shutdown(_signum, _frame):
        # The daemon treats the socket file as "TTS available": remove it before exiting.
        try:
            os.unlink(args.socket)
        except FileNotFoundError:
            pass
        os._exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    print(f"omp council tts ready on {args.socket}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
