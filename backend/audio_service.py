import logging
import math
import os
import shutil
import subprocess
from pathlib import Path

logger = logging.getLogger(__name__)

# Groq hard limit is 25MB; we set safe threshold to 20MB
SAFE_CHUNK_BYTES = 20 * 1024 * 1024
DEFAULT_CHUNK_DURATION_SECONDS = 720.0  # 12 minutes per chunk if file is huge


def get_audio_duration(file_path: Path | str) -> float:
    """Accurately return audio duration in seconds using ffprobe."""
    path_str = str(file_path)
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        path_str,
    ]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, check=True)
        dur_str = result.stdout.strip()
        if not dur_str:
            return 0.0
        return float(dur_str)
    except Exception as exc:
        logger.warning("ffprobe failed for %s: %s", path_str, exc)
        return 0.0


def convert_to_mono_16k_mp3(
    input_path: Path | str, output_path: Path | str, bitrate: str = "32k"
) -> Path:
    """
    Convert any audio format to 16kHz mono MP3.
    This reduces file size by ~80% while matching Whisper's optimal sample rate.
    """
    in_str = str(input_path)
    out_str = str(output_path)
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        in_str,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        bitrate,
        out_str,
    ]
    try:
        subprocess.run(cmd, capture_output=True, text=True, check=True)
        return Path(output_path)
    except subprocess.CalledProcessError as exc:
        logger.error("FFmpeg compression failed: %s\nStderr: %s", exc, exc.stderr)
        raise RuntimeError(f"FFmpeg compression error: {exc.stderr}") from exc


def split_audio_file(
    compressed_path: Path,
    output_dir: Path,
    chunk_duration: float = DEFAULT_CHUNK_DURATION_SECONDS,
) -> list[dict]:
    """
    Splits an audio file into consecutive chunks using ffmpeg time offsets.
    Returns list of dicts: [{"path": Path, "offset": float, "duration": float}]
    """
    total_duration = get_audio_duration(compressed_path)
    if total_duration <= 0.0:
        return [{"path": compressed_path, "offset": 0.0, "duration": 0.0}]

    num_chunks = max(1, math.ceil(total_duration / chunk_duration))
    logger.info(
        "Splitting %s (%.1fs) into %d chunks of ~%.1fs",
        compressed_path.name,
        total_duration,
        num_chunks,
        chunk_duration,
    )

    chunks = []
    current_offset = 0.0
    stem = compressed_path.stem

    for i in range(num_chunks):
        remaining = total_duration - current_offset
        if remaining <= 0.05:
            break
        this_chunk_len = min(chunk_duration, remaining)
        chunk_out = output_dir / f"{stem}_chunk_{i:03d}.mp3"
        cmd = [
            "ffmpeg",
            "-y",
            "-i",
            str(compressed_path),
            "-ss",
            f"{current_offset:.3f}",
            "-t",
            f"{this_chunk_len:.3f}",
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "32k",
            str(chunk_out),
        ]
        try:
            subprocess.run(cmd, capture_output=True, text=True, check=True)
        except subprocess.CalledProcessError as exc:
            logger.error("Failed to slice chunk %d: %s", i, exc.stderr)
            raise RuntimeError(
                f"FFmpeg chunk split failed at {current_offset}s: {exc.stderr}"
            ) from exc
        actual_chunk_duration = get_audio_duration(chunk_out)
        effective_duration = (
            actual_chunk_duration if actual_chunk_duration > 0 else this_chunk_len
        )
        chunks.append(
            {
                "path": chunk_out,
                "offset": current_offset,
                "duration": effective_duration,
            }
        )
        current_offset += effective_duration
        if i + 1 >= num_chunks:
            break

    return chunks


def process_audio_for_transcription(
    input_path: Path | str, work_dir: Path
) -> list[dict]:
    """
    End-to-end audio pipeline:
    1. Inspects input audio.
    2. Compresses to 16kHz mono MP3.
    3. If size <= SAFE_CHUNK_BYTES (20MB), returns single chunk.
    4. If size > 20MB, splits cleanly into multiple chunks.
    Returns: list[{"path": Path, "offset": float, "duration": float}]
    """
    input_p = Path(input_path)
    if not input_p.exists():
        raise FileNotFoundError(f"Audio file does not exist: {input_p}")

    work_dir.mkdir(parents=True, exist_ok=True)
    compressed_file = work_dir / f"normalized_{input_p.stem}.mp3"

    # Step 1: Compress
    convert_to_mono_16k_mp3(input_p, compressed_file, bitrate="32k")
    comp_size = compressed_file.stat().st_size
    duration = get_audio_duration(compressed_file)

    logger.info(
        "Compressed %s: %.2f MB, duration: %.1f s",
        input_p.name,
        comp_size / (1024 * 1024),
        duration,
    )

    # Step 2: Chunk if needed
    if comp_size <= SAFE_CHUNK_BYTES:
        return [{"path": compressed_file, "offset": 0.0, "duration": duration}]

    # Step 3: Split into multiple parts
    return split_audio_file(
        compressed_file, work_dir, chunk_duration=DEFAULT_CHUNK_DURATION_SECONDS
    )
