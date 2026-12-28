"""Download and verify local STT models for the stt-worker.

Layout matches the worker / Node backend model manager (``LAXIS_DATA_DIR/models``,
dev fallback ``backend/data/models``; override with ``--models-dir``):

  <models_dir>/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/...
  <models_dir>/faster-whisper-<model>/...   (or the HuggingFace cache when no models dir is set)

Examples:
  python stt-worker/download_models.py --provider zipformer
  python stt-worker/download_models.py --provider faster-whisper --model base
  python stt-worker/download_models.py --provider all --model base
  python stt-worker/download_models.py --verify-only --model base
  python stt-worker/download_models.py --provider faster-whisper --model base --offline
"""

from __future__ import annotations

import argparse
import os
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path

_WORKER_DIR = Path(__file__).resolve().parent
if str(_WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(_WORKER_DIR))

import model_manager


def download_file_resume(
    url: str, dest: Path, expected_sha256: str | None = None
) -> Path:
    """Download ``url`` to ``dest`` with HTTP Range resume and SHA-256 print/verify."""
    part = dest.with_name(dest.name + ".part")
    existing = part.stat().st_size if part.is_file() else 0
    headers = {"User-Agent": "laxis-stt-worker/1.0"}
    if existing > 0:
        headers["Range"] = f"bytes={existing}-"
    request = urllib.request.Request(url, headers=headers)
    response = None
    try:
        response = urllib.request.urlopen(request, timeout=120)
    except urllib.error.HTTPError as exc:
        if exc.code == 416 and existing > 0:
            print(f"Resume offset {existing} already complete for {part.name}")
        else:
            raise RuntimeError(f"Download failed (HTTP {exc.code}) for {url}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Download failed ({exc.reason}) for {url}") from exc

    if response is not None:
        status = getattr(response, "status", 200)
        if existing > 0 and status == 200:
            print("Server ignored Range header; restarting download from 0")
            existing = 0
            mode = "wb"
        elif existing > 0 and status == 206:
            mode = "ab"
        else:
            mode = "wb" if response is not None else "ab"
        content_length = response.headers.get("Content-Length")
        total: int | None = None
        if content_length and content_length.isdigit():
            total = existing + int(content_length)
        written = existing
        last_report = time.monotonic()
        with part.open(mode) as out:
            try:
                while True:
                    chunk = response.read(1024 * 256)
                    if not chunk:
                        break
                    out.write(chunk)
                    written += len(chunk)
                    now = time.monotonic()
                    if now - last_report >= 2.0:
                        if total:
                            print(
                                f"  {written / 1048576:.1f} / {total / 1048576:.1f} MB "
                                f"({written * 100 / total:.0f}%)"
                            )
                        else:
                            print(f"  {written / 1048576:.1f} MB")
                        last_report = now
            finally:
                response.close()

    if not part.is_file() or part.stat().st_size == 0:
        raise RuntimeError(f"Download produced an empty file: {part}")
    actual_sha = model_manager.sha256_file(part)
    if expected_sha256 and actual_sha.lower() != expected_sha256.strip().lower():
        raise RuntimeError(
            f"SHA-256 mismatch for {dest.name}: expected {expected_sha256}, got {actual_sha}"
        )
    part.replace(dest)
    print(
        f"Downloaded {dest.name} ({dest.stat().st_size / 1048576:.1f} MB, sha256={actual_sha})"
    )
    return dest


def verify_zipformer(model_dir: Path, skip_checksum: bool = False) -> bool:
    missing = model_manager.zipformer_missing_files(model_dir)
    if missing:
        print(f"Zipformer missing files in {model_dir}: {', '.join(missing)}")
        return False
    if skip_checksum:
        print(f"Zipformer files present (checksum skipped): {model_dir}")
        return True
    report = model_manager.zipformer_checksum_report(model_dir)
    failures = []
    for name, info in report.items():
        if not info.get("ok"):
            failures.append(
                f"{name}: expected {info.get('expected')}, got {info.get('sha256')}"
            )
    if failures:
        for failure in failures:
            print(f"Checksum mismatch: {failure}")
        return False
    total = sum(int(info.get("size") or 0) for info in report.values())
    print(f"Zipformer verified: {model_dir} ({total / 1048576:.1f} MB, sha256 ok)")
    return True


def download_zipformer(
    models_dir: Path,
    archive_sha256: str | None = None,
    skip_checksum: bool = False,
) -> Path:
    model_dir = models_dir / model_manager.DEFAULT_ZIPFORMER_MODEL
    missing = model_manager.zipformer_missing_files(model_dir)
    if not missing:
        if verify_zipformer(model_dir, skip_checksum):
            print(f"Zipformer already ready: {model_dir}")
            return model_dir
        raise RuntimeError(
            f"Existing Zipformer files in {model_dir} failed checksum verification; "
            "delete that directory to re-download or pass --skip-checksum to accept them."
        )

    models_dir.mkdir(parents=True, exist_ok=True)
    archive = models_dir / f"{model_manager.DEFAULT_ZIPFORMER_MODEL}.tar.bz2"
    if archive.is_file():
        print(f"Using existing archive {archive}")
        if archive_sha256:
            actual = model_manager.sha256_file(archive)
            if actual.lower() != archive_sha256.strip().lower():
                raise RuntimeError(
                    f"Existing archive SHA-256 mismatch: expected {archive_sha256}, got {actual}"
                )
    else:
        print(f"Downloading {model_manager.ZIPFORMER_DOWNLOAD_URL} ...")
        download_file_resume(
            model_manager.ZIPFORMER_DOWNLOAD_URL, archive, archive_sha256
        )

    print(f"Extracting into {models_dir} ...")
    with tarfile.open(archive, "r:bz2") as tar:
        try:
            tar.extractall(path=models_dir, filter="data")
        except TypeError:
            tar.extractall(path=models_dir)
    if not verify_zipformer(model_dir, skip_checksum):
        raise RuntimeError("Zipformer extraction failed verification (archive kept)")
    archive.unlink(missing_ok=True)
    print(f"Zipformer ready: {model_dir}")
    return model_dir


def _verify_whisper_dir(path: Path) -> list[str]:
    missing = []
    for name in model_manager.WHISPER_REQUIRED_FILES:
        candidate = path / name
        if not candidate.is_file() or candidate.stat().st_size <= 0:
            missing.append(name)
    if (
        not (path / "vocabulary.txt").is_file()
        and not (path / "vocabulary.json").is_file()
    ):
        missing.append("vocabulary.txt|vocabulary.json")
    return missing


def find_whisper_model_dir(model: str, target_root: Path | None) -> Path | None:
    roots: list[Path] = []
    if target_root is not None:
        roots.append(target_root)
    roots.append(model_manager.default_models_dir())
    roots.append(model_manager.hf_cache_dir())
    for root in roots:
        found = model_manager.find_local_whisper_dir(root, model)
        if found is None:
            continue
        if (found / "snapshots").is_dir():
            for snapshot in sorted((found / "snapshots").iterdir()):
                if snapshot.is_dir() and not _verify_whisper_dir(snapshot):
                    return snapshot
        elif not _verify_whisper_dir(found):
            return found
    return None


def verify_faster_whisper(model: str, target_root: Path | None) -> bool:
    found = find_whisper_model_dir(model, target_root)
    if found is None:
        print(
            f"faster-whisper model '{model}' is not cached/complete "
            f"(checked {target_root or model_manager.default_models_dir()} and "
            f"{model_manager.hf_cache_dir()})"
        )
        return False
    files = [p for p in found.rglob("*") if p.is_file()]
    size = sum(p.stat().st_size for p in files)
    print(
        f"faster-whisper verified: {found} ({size / 1048576:.1f} MB, {len(files)} files)"
    )
    model_bin = found / "model.bin"
    if model_bin.is_file():
        print(f"model.bin sha256={model_manager.sha256_file(model_bin)}")
    return True


def download_faster_whisper(
    model: str, target_root: Path | None, offline: bool = False
) -> Path:
    try:
        from huggingface_hub import snapshot_download
    except Exception as exc:  # pragma: no cover - env dependent
        raise RuntimeError(
            "huggingface_hub is required: pip install huggingface_hub"
        ) from exc
    repo_id = model_manager.whisper_repo_id(model)
    kwargs: dict[str, object] = {
        "repo_id": repo_id,
        "allow_patterns": ["*.bin", "*.json", "*.txt", "*.md"],
        "local_files_only": offline,
    }
    local_dir = None
    if target_root is not None:
        local_dir = target_root / f"faster-whisper-{model}"
        local_dir.mkdir(parents=True, exist_ok=True)
        kwargs["local_dir"] = str(local_dir)
    print(f"{'Checking offline' if offline else 'Downloading'} {repo_id} ...")
    try:
        local_path = snapshot_download(**kwargs)
    except Exception as exc:
        raise RuntimeError(
            f"faster-whisper download failed for {repo_id}: {type(exc).__name__}: {exc}. "
            "Use --offline to verify an existing cache."
        ) from exc
    path = Path(local_path)
    missing = _verify_whisper_dir(path)
    if missing:
        raise RuntimeError(
            f"faster-whisper model incomplete at {path}: missing {missing}"
        )
    files = [p for p in path.rglob("*") if p.is_file()]
    size = sum(p.stat().st_size for p in files)
    print(f"faster-whisper ready: {path} ({size / 1048576:.1f} MB, {len(files)} files)")
    print(f"model.bin sha256={model_manager.sha256_file(path / 'model.bin')}")
    if local_dir is not None:
        print(
            f"Set LOCAL_WHISPER_MODEL_DIR={target_root} (worker resolves faster-whisper-{model})"
        )
    return path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Download/verify local STT models for stt-worker"
    )
    parser.add_argument(
        "--provider",
        choices=["zipformer", "faster-whisper", "all"],
        default="zipformer",
    )
    parser.add_argument(
        "--model", default="small", help="faster-whisper model: base/small/medium"
    )
    parser.add_argument(
        "--models-dir",
        default="",
        help="model root directory (default: LAXIS_DATA_DIR/models or dev fallback backend/data/models)",
    )
    parser.add_argument(
        "--archive-sha256",
        default=os.getenv("STT_ZIPFORMER_ARCHIVE_SHA256", ""),
        help="optional expected SHA-256 of the Zipformer .tar.bz2 archive",
    )
    parser.add_argument(
        "--skip-checksum",
        action="store_true",
        help="skip Zipformer file SHA-256 verification",
    )
    parser.add_argument(
        "--offline",
        action="store_true",
        help="faster-whisper: only use the local HuggingFace cache (no network)",
    )
    parser.add_argument(
        "--verify-only", action="store_true", help="only verify models already present"
    )
    args = parser.parse_args(argv)

    explicit_root = (
        Path(args.models_dir).expanduser().resolve() if args.models_dir else None
    )
    models_root = explicit_root or model_manager.default_models_dir()
    env_sets_root = bool(
        args.models_dir
        or os.getenv("STT_WORKER_MODELS_DIR")
        or os.getenv("LAXIS_DATA_DIR")
    )
    whisper_root = models_root if env_sets_root else None
    archive_sha256 = args.archive_sha256.strip() or None
    providers = (
        ["zipformer", "faster-whisper"] if args.provider == "all" else [args.provider]
    )

    ok = True
    for provider in providers:
        try:
            if provider == "zipformer":
                if args.verify_only:
                    ok = (
                        verify_zipformer(
                            models_root / model_manager.DEFAULT_ZIPFORMER_MODEL,
                            args.skip_checksum,
                        )
                        and ok
                    )
                else:
                    download_zipformer(models_root, archive_sha256, args.skip_checksum)
            else:
                if args.verify_only:
                    ok = verify_faster_whisper(args.model, whisper_root) and ok
                else:
                    download_faster_whisper(args.model, whisper_root, args.offline)
        except RuntimeError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
