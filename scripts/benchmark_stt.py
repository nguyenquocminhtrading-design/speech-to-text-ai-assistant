"""Benchmark STT providers on a local audio file and optionally write a Markdown report.

Example:
  python scripts/benchmark_stt.py --audio backend/data/models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/test_wavs/0.wav --providers local_whisper,local_zipformer --models base,small
"""

from __future__ import annotations

import argparse
import asyncio
import json
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT / "backend"))


def _gpu_snapshot() -> str:
    try:
        out = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.used,memory.total",
                "--format=csv,noheader",
            ],
            capture_output=True,
            text=True,
            timeout=3,
        ).stdout.strip()
        return out or "n/a"
    except Exception:
        return "n/a"


async def run_provider(name: str, audio: str, language: str) -> dict:
    from stt_providers import build_provider

    provider = build_provider(name)
    available = provider.is_available()
    row = {"provider": name, "available": available, "gpu_before": _gpu_snapshot()}
    if not available:
        row["error"] = "unavailable"
        return row
    load_start = time.perf_counter()
    try:
        result = await provider.transcribe_chunk(
            audio, language=language, prompt="", vocabulary_hint=""
        )
    except Exception as exc:
        row["error"] = f"{type(exc).__name__}: {exc}"
        return row
    elapsed = time.perf_counter() - load_start
    duration = _audio_duration(Path(audio))
    row.update(
        {
            "elapsed_sec": round(elapsed, 3),
            "audio_sec": round(duration, 2),
            "rtf": round(elapsed / duration, 4) if duration > 0 else None,
            "device": result.get("device"),
            "compute_type": result.get("compute_type"),
            "model": result.get("model"),
            "chars": len(result.get("text") or ""),
            "preview": (result.get("text") or "")[:160],
            "gpu_after": _gpu_snapshot(),
        }
    )
    return row


def _audio_duration(path: Path) -> float:
    try:
        from audio_service import get_audio_duration

        return get_audio_duration(path)
    except Exception:
        return 0.0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--providers", default="local_whisper,local_zipformer")
    parser.add_argument(
        "--models",
        default="base",
        help="comma separated faster-whisper models to benchmark",
    )
    parser.add_argument("--language", default="vi")
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument(
        "--report", default=str(PROJECT_ROOT / "reports" / "benchmark-gpu.md")
    )
    args = parser.parse_args()
    audio = str(Path(args.audio).resolve())
    rows = []
    models = [m.strip() for m in args.models.split(",") if m.strip()]
    for provider in [p.strip() for p in args.providers.split(",") if p.strip()]:
        for model in models if provider == "local_whisper" else [""]:
            if model:
                import os

                os.environ["LOCAL_WHISPER_MODEL"] = model
            for attempt in range(max(1, args.repeat)):
                row = asyncio.run(run_provider(provider, audio, args.language))
                row["attempt"] = attempt + 1
                rows.append(row)
                print(json.dumps(row, ensure_ascii=False))
    report_path = Path(args.report)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    lines = [
        "# Benchmark STT (local)",
        "",
        f"- Thời điểm: {datetime.now().isoformat(timespec='seconds')}",
        f"- Audio: `{audio}` ({_audio_duration(Path(audio)):.2f}s)",
        "",
        "| Provider | Model | Device | Compute | Audio (s) | Elapsed (s) | RTF | Chars | GPU before → after |",
        "|---|---|---|---|---:|---:|---:|---:|---|",
    ]
    for r in rows:
        if r.get("error"):
            lines.append(
                f"| {r['provider']} | - | - | - | - | - | - | - | ERROR: {r['error']} |"
            )
        else:
            lines.append(
                f"| {r['provider']} | {r.get('model')} | {r.get('device')} | {r.get('compute_type') or 'cloud'} | "
                f"{r.get('audio_sec')} | {r.get('elapsed_sec')} | {r.get('rtf')} | {r.get('chars')} | "
                f"{r.get('gpu_before')} → {r.get('gpu_after')} |"
            )
    lines.append("")
    lines.append(
        "Ghi chú: số đo thực tế trên máy chạy benchmark; RTF = elapsed / audio_duration (thấp hơn = nhanh hơn)."
    )
    report_path.write_text("\n".join(lines), encoding="utf-8")
    print(f"Report: {report_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
