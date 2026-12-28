import subprocess
from pathlib import Path

from audio_service import get_audio_duration, split_audio_file


def test_split_audio_file_offsets_follow_actual_durations(tmp_path):
    source = tmp_path / "tone.wav"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=30",
            "-c:a",
            "pcm_s16le",
            str(source),
        ],
        capture_output=True,
        check=True,
    )
    chunks = split_audio_file(source, tmp_path, chunk_duration=10)
    assert len(chunks) >= 3
    assert chunks[0]["offset"] == 0.0
    for previous, current in zip(chunks, chunks[1:]):
        assert (
            abs(current["offset"] - (previous["offset"] + previous["duration"])) < 0.25
        )
    total = sum(float(chunk["duration"]) for chunk in chunks)
    assert abs(total - 30.0) < 1.5
    for chunk in chunks:
        path = Path(chunk["path"])
        assert path.is_file()
        assert get_audio_duration(path) > 1.0
