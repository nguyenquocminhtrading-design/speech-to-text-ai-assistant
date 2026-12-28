import { contextBridge, ipcRenderer } from 'electron';

const apiArg = process.argv.find((arg) => arg.startsWith('--laxis-api-base='));
const apiBaseUrl = apiArg ? apiArg.split('=').slice(1).join('=') : 'http://127.0.0.1:8000';

contextBridge.exposeInMainWorld('__LAXIS__', {
  apiBaseUrl,
  isElectron: true,
  version: process.env.LAXIS_APP_VERSION || '',
  openDataDir: (): Promise<void> => ipcRenderer.invoke('laxis:open-data-dir'),
  getInfo: (): Promise<{ version: string; dataDir: string; platform: string }> => ipcRenderer.invoke('laxis:get-info'),
});
