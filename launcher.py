"""Start the local API and Next.js UI inside a native WebView2 window."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

APP_TITLE = "Laxis - AI Meeting Intelligence"
API_URL = "http://127.0.0.1:8000"
UI_URL = "http://127.0.0.1:3000"
IS_FROZEN = bool(getattr(sys, "frozen", False))
RESOURCE_DIR = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
PROJECT_DIR = (
    Path(sys.executable).resolve().parent
    if IS_FROZEN
    else Path(__file__).resolve().parent
)
APP_DATA = (
    Path(os.getenv("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    / "LaxisAssistant"
)
LOG_DIR = APP_DATA / "logs"
CHILDREN: list[subprocess.Popen] = []
LOG_HANDLES = []


def read_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        key = key.strip()
        value = value.strip().strip("\"'")
        if key:
            values[key] = value
    return values


def child_environment() -> dict[str, str]:
    env = os.environ.copy()
    env_file = PROJECT_DIR / ".env"
    if not IS_FROZEN:
        backend_env = PROJECT_DIR / "backend" / ".env"
        if backend_env.is_file():
            env_file = backend_env
    for key, value in read_env_file(env_file).items():
        env.setdefault(key, value)

    APP_DATA.mkdir(parents=True, exist_ok=True)
    audio_dir = APP_DATA / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    env["LAXIS_DATA_DIR"] = str(APP_DATA)
    env["DATABASE_URL"] = f"sqlite:///{(APP_DATA / 'database.db').as_posix()}"
    env["AUDIO_STORAGE_PATH"] = str(audio_dir)
    env["FRONTEND_ORIGINS"] = "http://127.0.0.1:3000,http://localhost:3000"
    env["PYTHONUNBUFFERED"] = "1"
    env["PORT"] = "3000"
    env["HOSTNAME"] = "127.0.0.1"
    if IS_FROZEN:
        runtime_dir = RESOURCE_DIR / "runtime"
        env["PATH"] = str(runtime_dir) + os.pathsep + env.get("PATH", "")
    return env


def is_healthy(url: str) -> bool:
    try:
        request = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
        with urllib.request.urlopen(request, timeout=1.5) as response:
            return 200 <= response.status < 400
    except (OSError, urllib.error.URLError):
        return False


def wait_for_service(
    url: str, process: subprocess.Popen | None, label: str, timeout: int = 75
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if is_healthy(url):
            return
        if process is not None and process.poll() is not None:
            raise RuntimeError(
                f"{label} exited during startup (code {process.returncode}). See {LOG_DIR}."
            )
        time.sleep(0.4)
    raise TimeoutError(f"{label} did not become ready at {url}. See {LOG_DIR}.")


def start_hidden(
    command: list[str], cwd: Path, env: dict[str, str], log_name: str
) -> subprocess.Popen:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log_handle = (LOG_DIR / log_name).open("ab", buffering=0)
    LOG_HANDLES.append(log_handle)
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(
        subprocess, "CREATE_NEW_PROCESS_GROUP", 0
    )
    process = subprocess.Popen(
        command,
        cwd=str(cwd),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=log_handle,
        stderr=subprocess.STDOUT,
        creationflags=flags,
    )
    CHILDREN.append(process)
    return process


def start_backend(env: dict[str, str]) -> None:
    if is_healthy(f"{API_URL}/health"):
        return
    if IS_FROZEN:
        backend_exe = RESOURCE_DIR / "backend" / "backend-service.exe"
        if not backend_exe.is_file():
            raise FileNotFoundError("Bundled backend service was not found.")
        process = start_hidden([str(backend_exe)], APP_DATA, env, "backend.log")
    else:
        backend_dir = PROJECT_DIR / "backend"
        python = sys.executable
        process = start_hidden(
            [
                python,
                "-m",
                "uvicorn",
                "main:app",
                "--host",
                "127.0.0.1",
                "--port",
                "8000",
            ],
            backend_dir,
            env,
            "backend.log",
        )
    wait_for_service(f"{API_URL}/health", process, "Backend")


def start_frontend(env: dict[str, str]) -> None:
    if is_healthy(UI_URL):
        return
    if IS_FROZEN:
        node = RESOURCE_DIR / "runtime" / "node.exe"
        server = RESOURCE_DIR / "frontend" / "server.js"
        if not node.is_file() or not server.is_file():
            raise FileNotFoundError(
                "Bundled Next.js server or Node runtime was not found."
            )
        process = start_hidden(
            [str(node), str(server)], server.parent, env, "frontend.log"
        )
    else:
        frontend_dir = PROJECT_DIR / "frontend_v2"
        npm = shutil.which("npm.cmd") or shutil.which("npm")
        if not npm:
            raise FileNotFoundError(
                "Node.js and npm are required. Install Node.js 20 or newer."
            )
        command = [
            os.getenv("COMSPEC", "cmd.exe"),
            "/d",
            "/c",
            npm,
            "run",
            "dev",
            "--",
            "--hostname",
            "127.0.0.1",
            "--port",
            "3000",
        ]
        process = start_hidden(command, frontend_dir, env, "frontend.log")
    wait_for_service(UI_URL, process, "Frontend")


def stop_owned_processes() -> None:
    for process in reversed(CHILDREN):
        if process.poll() is not None:
            continue
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    timeout=10,
                )
            else:
                process.terminate()
            process.wait(timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            try:
                process.kill()
            except OSError:
                pass
    for handle in LOG_HANDLES:
        try:
            handle.close()
        except OSError:
            pass


def find_edge_browser() -> str | None:
    paths = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe"),
    ]
    for p in paths:
        if os.path.isfile(p):
            return p
    return shutil.which("msedge.exe") or shutil.which("msedge")


def main() -> int:
    APP_DATA.mkdir(parents=True, exist_ok=True)
    try:
        env = child_environment()
        start_backend(env)
        start_frontend(env)

        # 1. Try PyWebView first if available
        try:
            import webview

            window = webview.create_window(
                APP_TITLE,
                UI_URL,
                width=1366,
                height=850,
                min_size=(900, 600),
                text_select=True,
            )
            window.events.closed += lambda: stop_owned_processes()
            webview.start(debug=False)
            return 0
        except ImportError:
            pass

        # 2. Fallback to Microsoft Edge App Mode (Native standalone window)
        edge_exe = find_edge_browser()
        if edge_exe:
            edge_cmd = [
                edge_exe,
                f"--app={UI_URL}",
                "--window-size=1366,850",
                f"--user-data-dir={APP_DATA / 'EdgeProfile'}",
            ]
            edge_proc = subprocess.Popen(edge_cmd)
            CHILDREN.append(edge_proc)
            edge_proc.wait()
            return 0

        # 3. Last fallback: open in default browser
        import webbrowser

        webbrowser.open(UI_URL)
        print("Laxis running at", UI_URL, "- Press Ctrl+C to exit")
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            return 0

    except Exception as exc:
        stop_owned_processes()
        try:
            import ctypes

            ctypes.windll.user32.MessageBoxW(
                None, f"{exc}\n\nLogs: {LOG_DIR}", APP_TITLE, 0x10
            )
        except Exception:
            print(f"{APP_TITLE}: {exc}", file=sys.stderr)
        return 1
    finally:
        stop_owned_processes()


if __name__ == "__main__":
    raise SystemExit(main())
