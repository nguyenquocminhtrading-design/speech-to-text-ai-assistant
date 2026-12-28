@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

echo ============================================================
echo  Laxis Speech-to-Text - Push project to GitHub
echo ============================================================
echo.

where git >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Git is not installed or not in PATH.
  pause
  exit /b 1
)

if not exist ".git" (
  echo [1/5] Initializing a NEW standalone git repository in this folder...
  git init
  git checkout -B main >nul 2>&1
) else (
  echo [1/5] Using existing local git repository in this folder.
  git checkout -B main >nul 2>&1
)

REM Local git identity (required for commit)
for /f "delims=" %%i in ('git config user.name 2^>nul') do set "GIT_NAME=%%i"
if "!GIT_NAME!"=="" set /p "GIT_NAME=Your Git user.name (e.g. Nguyen Van A): "
if not "!GIT_NAME!"=="" git config user.name "!GIT_NAME!"

for /f "delims=" %%i in ('git config user.email 2^>nul') do set "GIT_EMAIL=%%i"
if "!GIT_EMAIL!"=="" set /p "GIT_EMAIL=Your Git user.email: "
if not "!GIT_EMAIL!"=="" git config user.email "!GIT_EMAIL!"

REM Remote setup
set "HAS_ORIGIN="
git remote get-url origin >nul 2>nul && set "HAS_ORIGIN=1"
if not defined HAS_ORIGIN (
  set /p "REPO_NAME=GitHub repository name [speech-to-text-ai-assistant]: "
  if "!REPO_NAME!"=="" set "REPO_NAME=speech-to-text-ai-assistant"
  set /p "IS_PUBLIC=Public repository? (y/N): "

  where gh >nul 2>nul
  if not errorlevel 1 (
    gh auth status >nul 2>&1
    if errorlevel 1 (
      echo [INFO] GitHub CLI not logged in. Launching: gh auth login
      gh auth login
      if errorlevel 1 goto :abort
    )
    if /i "!IS_PUBLIC!"=="y" (
      echo [2/5] Creating PUBLIC GitHub repo "!REPO_NAME!"...
      gh repo create "!REPO_NAME!" --public --source=. --remote=origin
    ) else (
      echo [2/5] Creating PRIVATE GitHub repo "!REPO_NAME!"...
      gh repo create "!REPO_NAME!" --private --source=. --remote=origin
    )
    if errorlevel 1 (
      echo [ERROR] Could not create GitHub repo. If it already exists, add remote manually:
      echo         git remote add origin https://github.com/YOUR_USER/!REPO_NAME!.git
      goto :abort
    )
  ) else (
    set /p "REMOTE_URL=GitHub repo URL (https://github.com/USER/REPO.git): "
    if "!REMOTE_URL!"=="" goto :abort
    git remote add origin "!REMOTE_URL!"
  )
) else (
  echo [2/5] Remote origin already exists:
  git remote -v
)

echo.
REM Ensure git can use GitHub CLI credentials for HTTPS push
where gh >nul 2>nul
if not errorlevel 1 (
  gh auth status >nul 2>&1
  if not errorlevel 1 gh auth setup-git >nul 2>&1
)

echo [3/5] Staging project files (respecting .gitignore)...
git add -A
if errorlevel 1 goto :abort

powershell -NoProfile -Command "$bad = git diff --cached --name-only | Where-Object { $_ -match '(^|/)(\.env|\.env\.local)$' -or $_ -match '\.(db|sqlite3|pem|key)$' }; if ($bad) { Write-Host '[BLOCK] Forbidden file staged:'; $bad; exit 1 }"
if errorlevel 1 goto :abort

powershell -NoProfile -Command "$hits = git grep --cached -I -E 'gsk_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----' 2>$null; if ($hits) { Write-Host '[BLOCK] Secret-like content detected in staged files. Aborting.'; exit 1 }"
if errorlevel 1 goto :abort

powershell -NoProfile -Command "$big = git diff --cached --name-only | ForEach-Object { if (Test-Path -LiteralPath $_) { $f = Get-Item -LiteralPath $_; if ($f.Length -gt 26214400) { '{0:N1} MB  {1}' -f ($f.Length/1MB), $_ } } }; if ($big) { Write-Host '[BLOCK] Large file staged (>25MB):'; $big; exit 1 }"
if errorlevel 1 goto :abort

git diff --cached --quiet
if errorlevel 1 (
  git commit -m "chore: update Laxis Speech-to-Text project"
  if errorlevel 1 goto :abort
) else (
  echo [INFO] No new changes to commit.
)

echo.
echo [4/5] Pushing to GitHub (origin/main)...
git push -u origin main
if errorlevel 1 (
  echo [ERROR] Push failed. If remote is not empty, resolve history first (or use a NEW empty repo).
  goto :abort
)

echo.
echo [5/5] DONE! Repository pushed successfully.
git remote -v
echo.
pause
exit /b 0

:abort
echo.
echo [ABORTED] Nothing was pushed. Fix the issue above and run this file again.
pause
exit /b 1
