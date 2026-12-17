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

const CLI_ARGS = process.argv.slice(1);
const IS_SILENT = CLI_ARGS.includes('--silent');
const IS_UNINSTALL = CLI_ARGS.includes('--uninstall');

function cliFlagValue(flag: string): string | null {
  const idx = CLI_ARGS.indexOf(flag);
  if (idx !== -1 && idx + 1 < CLI_ARGS.length) return CLI_ARGS[idx + 1];
  const eq = CLI_ARGS.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : null;
}

const gotLock = IS_SILENT || IS_UNINSTALL ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else if (!IS_SILENT && !IS_UNINSTALL) {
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
    icon: path.join(
      __dirname,
      '..',
      'build',
      process.platform === 'win32' ? 'icon.ico' : 'icon.png',
    ),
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

app.whenReady().then(async () => {
  if (IS_UNINSTALL || IS_SILENT) {
    const logCli = (u: ProgressUpdate) => {
      if (u.status) {
        const pct = u.progress != null ? `[${Math.round(u.progress)}%] ` : '';
        process.stdout.write(`${pct}${u.status}\n`);
      }
    };
    try {
      if (IS_UNINSTALL) {
        const res = await uninstall(logCli);
        process.stdout.write(`${res.message}\n`);
        app.exit(res.ok ? 0 : 1);
      } else {
        const tag = cliFlagValue('--tag') || 'latest';
        const extArg = cliFlagValue('--ext');
        const extTag = extArg === 'none' ? null : extArg || 'latest';
        const withLlvm = !CLI_ARGS.includes('--no-llvm');
        const res = await install(tag, extTag, withLlvm, logCli);
        process.stdout.write(`${res.message}\n`);
        app.exit(res.ok ? 0 : 1);
      }
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      app.exit(1);
    }
    return;
  }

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
