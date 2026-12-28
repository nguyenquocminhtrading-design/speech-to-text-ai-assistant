import os
import sys
import tempfile
from pathlib import Path

import pytest
import dotenv


TEST_ROOT = Path(tempfile.mkdtemp(prefix="speech-to-text-phase1-"))
os.environ["DATABASE_URL"] = f"sqlite:///{(TEST_ROOT / 'test.db').as_posix()}"
os.environ["AUDIO_STORAGE_PATH"] = str(TEST_ROOT / "audio")
os.environ.setdefault("WORKER_POLL_SECONDS", "0.1")

# main imports stt_service, whose production module calls load_dotenv at import.
# Tests must not inspect the real .env; environment above is the complete test config.
dotenv.load_dotenv = lambda *_args, **_kwargs: False

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


@pytest.fixture
def audio_tmp_path():
    path = TEST_ROOT / "fixture-audio"
    path.mkdir(exist_ok=True)
    return path
