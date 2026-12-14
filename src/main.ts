import { app, BrowserWindow, ipcMain, shell } from 'electron';
import * as path from 'path';
import {
  cancelActiveInstall,
  cleanupChildProcesses,
  fetchReleases,
  install,
  openBinDir,
  probe,
  probeLocal,
  runDoctor,
  uninstall,
} from './install';
import type { ProgressUpdate } from './types';

let win: BrowserWindow | null = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 560,
    height: 700,
    minWidth: 500,
    minHeight: 620,
    resizable: true,
    frame: false,
    backgroundColor: '#070a08',
    show: false,
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win?.show());
  win.on('closed', () => {
    cancelActiveInstall();
    cleanupChildProcesses();
    win = null;
  });
}

function sendProgress(u: ProgressUpdate): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send('progress', u);
  }
}

app.whenReady().then(() => {
  createWindow();

  ipcMain.on('win:min', () => win?.minimize());
  ipcMain.on('win:close', () => {
    cancelActiveInstall();
    cleanupChildProcesses();
    win?.close();
  });

  ipcMain.handle('env:probeLocal', () => probeLocal());
  ipcMain.handle('env:fetchReleases', () => fetchReleases());
  ipcMain.handle('env:probe', () => probe());
  ipcMain.handle('env:doctor', () => runDoctor());

  ipcMain.on('open:url', (_, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
  });

  ipcMain.handle('open:folder', (_, target?: string) => openBinDir(target));

  ipcMain.handle(
    'action:install',
    async (_, args: { tag: string; extTag: string | null; withLlvm: boolean }) => {
      return install(args.tag, args.extTag, args.withLlvm, sendProgress);
    },
  );

  ipcMain.handle('action:cancel', () => {
    cancelActiveInstall();
  });

  ipcMain.handle('action:uninstall', async () => {
    return uninstall(sendProgress);
  });
});

app.on('before-quit', () => {
  cancelActiveInstall();
  cleanupChildProcesses();
});

app.on('window-all-closed', () => {
  cancelActiveInstall();
  cleanupChildProcesses();
  app.quit();
});
