import { app, BrowserWindow, ipcMain, Menu, session, shell } from 'electron';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const isPackaged = app.isPackaged;
const workspaceRoot = path.resolve(__dirname, '..', '..');
const dataDir = process.env.LAXIS_DATA_DIR || path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'LaxisAssistant');
const logsDir = path.join(dataDir, 'logs');
const logFile = path.join(logsDir, 'desktop.log');
const children: ChildProcess[] = [];
let mainWindow: BrowserWindow | null = null;
let apiBaseUrl = 'http://127.0.0.1:8000';

function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.mkdirSync(logsDir, { recursive: true });
    fs.appendFileSync(logFile, line, 'utf8');
  } catch {
    // ignore log file errors
  }
}

function resourcePath(...parts: string[]): string {
  return isPackaged
    ? path.join(process.resourcesPath, ...parts)
    : path.join(workspaceRoot, ...parts);
}

function readDotEnv(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  try {
    if (!fs.existsSync(file)) return values;
    for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const idx = line.indexOf('=');
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (key) values[key] = value;
    }
  } catch (error) {
    log(`readDotEnv failed: ${String(error)}`);
  }
  return values;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function httpOk(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 1500 }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 400);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForHttp(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await httpOk(url)) return true;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return false;
}

function startChild(label: string, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess | null {
  try {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.push(child);
    child.stdout?.on('data', (chunk: Buffer) => log(`[${label}] ${chunk.toString('utf8').trimEnd()}`));
    child.stderr?.on('data', (chunk: Buffer) => log(`[${label}:err] ${chunk.toString('utf8').trimEnd()}`));
    child.on('exit', (code, signal) => log(`[${label}] exited code=${String(code)} signal=${String(signal)}`));
    child.on('error', (error) => log(`[${label}] spawn error: ${String(error)}`));
    return child;
  } catch (error) {
    log(`[${label}] failed to start: ${String(error)}`);
    return null;
  }
}

function killChild(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

function stopChildren(): void {
  for (const child of children.splice(0)) killChild(child);
}

const ENV_KEYS_TO_MIGRATE = ['GROQ_API_KEY', 'OPENAI_API_KEY'] as const;

function ensureEnvKeysFromLegacy(targetEnvPath: string, currentValues: Record<string, string>): void {
  const missingKeys = ENV_KEYS_TO_MIGRATE.filter((key) => !currentValues[key]);
  if (missingKeys.length === 0) return;

  const candidates = [
    process.env.LAXIS_LEGACY_ENV,
    path.join(workspaceRoot, 'backend', '.env'),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const toAppend: Array<[string, string]> = [];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const legacyValues = readDotEnv(candidate);
    for (const key of missingKeys) {
      if (currentValues[key]) continue;
      const value = legacyValues[key];
      if (value) {
        currentValues[key] = value;
        toAppend.push([key, value]);
      }
    }
    if (toAppend.length === missingKeys.length) break;
  }

  if (toAppend.length === 0) return;

  try {
    let prefix = '';
    if (fs.existsSync(targetEnvPath)) {
      const existing = fs.readFileSync(targetEnvPath, 'utf8');
      if (existing.length > 0 && !existing.endsWith('\n')) {
        prefix = '\n';
      }
    }
    const block = toAppend.map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
    fs.appendFileSync(targetEnvPath, `${prefix}${block}`, 'utf8');
    log(`migrated missing env keys to ${targetEnvPath}: ${toAppend.map(([key]) => key).join(', ')}`);
  } catch (error) {
    log(`failed to write migrated env keys: ${String(error)}`);
  }
}

async function startServices(): Promise<{ apiPort: number; uiPort: number }> {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const targetEnvPath = path.join(dataDir, '.env');
  const envFileValues = readDotEnv(targetEnvPath);
  ensureEnvKeysFromLegacy(targetEnvPath, envFileValues);
  for (const [key, value] of Object.entries(envFileValues)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }

  const apiPort = await freePort();
  const uiPort = await freePort();
  const workerPort = await freePort();
  apiBaseUrl = `http://127.0.0.1:${apiPort}`;
  const nodeExe = isPackaged
    ? resourcePath('runtime', 'node.exe')
    : process.env.LAXIS_NODE_EXE || 'node';
  const serverEntry = resourcePath('server', 'dist', 'index.js');
  const serverCwd = resourcePath('server');
  const frontendEntry = resourcePath('frontend', 'server.js');
  const frontendCwd = resourcePath('frontend');
  const workerExe = resourcePath('stt-worker', 'stt-worker.exe');
  const modelsDir = resourcePath('models');

  const workerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    STT_WORKER_HOST: '127.0.0.1',
    STT_WORKER_PORT: String(workerPort),
    STT_WORKER_MODELS_DIR: modelsDir,
    STT_WORKER_PROVIDER_ORDER: process.env.STT_WORKER_PROVIDER_ORDER || 'local_whisper,local_zipformer',
    LOCAL_WHISPER_MODEL: process.env.LOCAL_WHISPER_MODEL || 'small',
    LOCAL_WHISPER_DEVICE: process.env.LOCAL_WHISPER_DEVICE || 'cpu',
    LOCAL_WHISPER_COMPUTE_TYPE: process.env.LOCAL_WHISPER_COMPUTE_TYPE || 'int8',
  };
  if (fs.existsSync(workerExe)) {
    startChild('stt-worker', workerExe, ['--port', String(workerPort)], path.dirname(workerExe), workerEnv);
  } else {
    log(`stt-worker not found at ${workerExe}; local STT unavailable`);
  }

  const bundledFfmpeg = resourcePath('ffmpeg', 'ffmpeg.exe');
  const bundledFfprobe = resourcePath('ffmpeg', 'ffprobe.exe');
  const serverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    LAXIS_DATA_DIR: dataDir,
    LOCAL_WORKER_URL: `http://127.0.0.1:${workerPort}`,
    FRONTEND_ORIGINS: `http://127.0.0.1:${uiPort},http://localhost:${uiPort},http://localhost:3000,http://127.0.0.1:3000`,
    STT_PROVIDER_ORDER: process.env.STT_PROVIDER_ORDER || 'local_worker,groq',
    LAXIS_LOCAL_TOKEN: '',
    LOG_LEVEL: 'info',
    ...(fs.existsSync(bundledFfmpeg) && !process.env.FFMPEG_PATH ? { FFMPEG_PATH: bundledFfmpeg } : {}),
    ...(fs.existsSync(bundledFfprobe) && !process.env.FFPROBE_PATH ? { FFPROBE_PATH: bundledFfprobe } : {}),
  };
  startChild('server', nodeExe, [serverEntry], serverCwd, serverEnv);

  const frontendEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    HOSTNAME: '127.0.0.1',
    PORT: String(uiPort),
  };
  startChild('frontend', nodeExe, [frontendEntry], frontendCwd, frontendEnv);

  const serverReady = await waitForHttp(`${apiBaseUrl}/health`, 30000);
  const frontendReady = await waitForHttp(`http://127.0.0.1:${uiPort}`, 30000);
  log(`services ready server=${serverReady} frontend=${frontendReady} api=${apiPort} ui=${uiPort} worker=${workerPort}`);
  if (!serverReady || !frontendReady) {
    throw new Error(`Backend/frontend did not become ready (server=${serverReady}, frontend=${frontendReady}). Xem log: ${logFile}`);
  }
  try {
    fs.writeFileSync(
      path.join(dataDir, 'last-run.json'),
      JSON.stringify({ apiBaseUrl, uiUrl: `http://127.0.0.1:${uiPort}`, workerUrl: `http://127.0.0.1:${workerPort}`, pid: process.pid }, null, 2),
      'utf8',
    );
  } catch {
    // ignore
  }
  return { apiPort, uiPort };
}

async function createWindow(uiPort: number): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 850,
    minWidth: 1024,
    minHeight: 680,
    title: 'Laxis - AI Meeting Intelligence',
    backgroundColor: '#f8fafc',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: [`--laxis-api-base=${apiBaseUrl}`],
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  await mainWindow.loadURL(`http://127.0.0.1:${uiPort}`);
}

app.on('before-quit', () => stopChildren());

void app.whenReady().then(async () => {
  app.on('window-all-closed', () => {
    stopChildren();
    app.quit();
  });
  log(`starting Laxis desktop packaged=${String(isPackaged)} dataDir=${dataDir}`);
  process.env.LAXIS_APP_VERSION = app.getVersion();
  try {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media' || permission === 'clipboard-read' || permission === 'clipboard-sanitized-write');
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
      return permission === 'media' || permission === 'clipboard-read' || permission === 'clipboard-sanitized-write';
    });
    ipcMain.handle('laxis:open-data-dir', async () => {
      await shell.openPath(dataDir);
    });
    ipcMain.handle('laxis:get-info', () => ({
      version: app.getVersion(),
      dataDir,
      platform: process.platform,
    }));
    Menu.setApplicationMenu(null);
    const { uiPort } = await startServices();
    await createWindow(uiPort);
  } catch (error) {
    log(`startup failed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    stopChildren();
    app.quit();
  }
});
