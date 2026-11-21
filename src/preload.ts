// Preload: expose a minimal, typed API to the renderer over contextBridge.
import { contextBridge, ipcRenderer } from 'electron';
import type { ProbeResult, DoctorReport, ActionResult, ProgressUpdate, LumenApi } from './types';

const api: LumenApi = {
  minimize: () => ipcRenderer.send('win:minimize'),
  close: () => ipcRenderer.send('win:close'),
  probe: () => ipcRenderer.invoke('env:probe') as Promise<ProbeResult>,
  doctor: () => ipcRenderer.invoke('env:doctor') as Promise<DoctorReport>,
  openUrl: (url: string) => ipcRenderer.send('open:url', url),
  install: (tag: string, extTag: string | null, withLlvm: boolean) =>
    ipcRenderer.invoke('action:install', { tag, extTag, withLlvm }) as Promise<ActionResult>,
  uninstall: () => ipcRenderer.invoke('action:uninstall') as Promise<ActionResult>,
  onProgress: (cb: (u: ProgressUpdate) => void) => {
    const handler = (_e: unknown, data: ProgressUpdate) => cb(data);
    ipcRenderer.on('action:progress', handler);
    return () => ipcRenderer.removeListener('action:progress', handler);
  },
};

contextBridge.exposeInMainWorld('lumen', api);
