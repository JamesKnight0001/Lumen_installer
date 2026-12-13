import { contextBridge, ipcRenderer } from 'electron';
import type { LumenApi, ProgressUpdate } from './types';

const api: LumenApi = {
  minimize: () => ipcRenderer.send('win:min'),
  close: () => ipcRenderer.send('win:close'),
  probeLocal: () => ipcRenderer.invoke('env:probeLocal'),
  fetchReleases: () => ipcRenderer.invoke('env:fetchReleases'),
  probe: () => ipcRenderer.invoke('env:probe'),
  doctor: () => ipcRenderer.invoke('env:doctor'),
  openUrl: (url: string) => ipcRenderer.send('open:url', url),
  openFolder: (target?: string) => ipcRenderer.invoke('open:folder', target),
  install: (tag: string, extTag: string | null, withLlvm: boolean) =>
    ipcRenderer.invoke('action:install', { tag, extTag, withLlvm }),
  cancel: () => ipcRenderer.invoke('action:cancel'),
  uninstall: () => ipcRenderer.invoke('action:uninstall'),
  onProgress: (cb: (u: ProgressUpdate) => void) => {
    const h = (_: Electron.IpcRendererEvent, u: ProgressUpdate) => cb(u);
    ipcRenderer.on('progress', h);
    return () => {
      ipcRenderer.removeListener('progress', h);
    };
  },
};

contextBridge.exposeInMainWorld('lumen', api);
