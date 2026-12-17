"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const api = {
    minimize: () => electron_1.ipcRenderer.send('win:min'),
    close: () => electron_1.ipcRenderer.send('win:close'),
    probeLocal: () => electron_1.ipcRenderer.invoke('env:probeLocal'),
    fetchReleases: () => electron_1.ipcRenderer.invoke('env:fetchReleases'),
    probe: () => electron_1.ipcRenderer.invoke('env:probe'),
    doctor: () => electron_1.ipcRenderer.invoke('env:doctor'),
    openUrl: (url) => electron_1.ipcRenderer.send('open:url', url),
    openFolder: (target) => electron_1.ipcRenderer.invoke('open:folder', target),
    install: (tag, extTag, withLlvm) => electron_1.ipcRenderer.invoke('action:install', { tag, extTag, withLlvm }),
    cancel: () => electron_1.ipcRenderer.invoke('action:cancel'),
    uninstall: () => electron_1.ipcRenderer.invoke('action:uninstall'),
    onProgress: (cb) => {
        const h = (_, u) => cb(u);
        electron_1.ipcRenderer.on('progress', h);
        return () => {
            electron_1.ipcRenderer.removeListener('progress', h);
        };
    },
};
electron_1.contextBridge.exposeInMainWorld('lumen', api);
