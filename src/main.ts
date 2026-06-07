// Electron main process: frameless window + typed IPC bridge to install logic.
import { app, BrowserWindow, ipcMain, shell, IpcMainInvokeEvent } from 'electron';
import * as path from 'path';
import * as installer from './install';
import type { ProbeResult, ActionResult, ProgressUpdate } from './types';

let win: BrowserWindow | null = null;
// When true, the installer removes itself once the window is closed.
let pendingCleanup = false;

function createWindow(): void {
  win = new BrowserWindow({
    width: 480,
    height: 640,
    minWidth: 420,
    minHeight: 560,
    resizable: true,
    frame: false, // frameless: we draw our own title bar
    backgroundColor: '#0a0c0a',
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
  win.setMenuBarVisibility(false);
  win.on('closed', () => {
    win = null;
  });
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // If the user kept cleanup on, remove the installer itself now that the
  // window is gone. The detached NSIS uninstaller deletes the install dir
  // after this process exits.
  if (pendingCleanup) {
    try {
      installer.selfUninstall();
    } catch {
      /* best effort */
    }
  }
  app.quit();
});

// --- window controls --------------------------------------------------------
ipcMain.on('win:minimize', () => win?.minimize());
ipcMain.on('win:close', () => win?.close());

// --- environment probe (initial UI state) ----------------------------------
ipcMain.handle('env:probe', async (): Promise<ProbeResult> => {
  let versions = { lumen: ['latest'], ext: ['latest'] };
  try {
    versions = await installer.versionLists();
  } catch {
    /* offline: keep "latest" only */
  }
  return {
    here: installer.isHere(),
    hasCode: installer.hasCode(),
    canCleanup: installer.canSelfUninstall(),
    versions,
  };
});

// --- open external links ----------------------------------------------------
ipcMain.on('open:url', (_e, url: string) => {
  if (typeof url === 'string' && /^https:\/\//.test(url)) shell.openExternal(url);
});

// --- install / uninstall (stream progress back to the renderer) ------------
ipcMain.handle(
  'action:install',
  async (e: IpcMainInvokeEvent, args: { tag: string; extTag: string | null; cleanup?: boolean }): Promise<ActionResult> => {
    const send = (status: string | null, progress: number | null) =>
      e.sender.send('action:progress', { status, progress } as ProgressUpdate);
    try {
      const message = await installer.install({ tag: args.tag, extTag: args.extTag }, send);
      // Defer self-removal until the window closes; only if requested AND possible.
      pendingCleanup = !!args.cleanup && installer.canSelfUninstall();
      const note = pendingCleanup
        ? `${message}\nThis installer will remove itself after you close it.`
        : message;
      return { ok: true, message: note };
    } catch (err) {
      return { ok: false, message: `Failed: ${(err as Error).message}` };
    }
  }
);

ipcMain.handle('action:uninstall', async (e: IpcMainInvokeEvent): Promise<ActionResult> => {
  const send = (status: string | null, progress: number | null) =>
    e.sender.send('action:progress', { status, progress } as ProgressUpdate);
  try {
    const message = await installer.uninstall(send);
    return { ok: true, message };
  } catch (err) {
    return { ok: false, message: `Failed: ${(err as Error).message}` };
  }
});
