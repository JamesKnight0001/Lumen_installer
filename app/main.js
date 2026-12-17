"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const path = __importStar(require("path"));
const install_1 = require("./install");
let win = null;
const CLI_ARGS = process.argv.slice(1);
const IS_SILENT = CLI_ARGS.includes('--silent');
const IS_UNINSTALL = CLI_ARGS.includes('--uninstall');
function cliFlagValue(flag) {
    const idx = CLI_ARGS.indexOf(flag);
    if (idx !== -1 && idx + 1 < CLI_ARGS.length)
        return CLI_ARGS[idx + 1];
    const eq = CLI_ARGS.find((a) => a.startsWith(`${flag}=`));
    return eq ? eq.slice(flag.length + 1) : null;
}
const gotLock = IS_SILENT || IS_UNINSTALL ? true : electron_1.app.requestSingleInstanceLock();
if (!gotLock) {
    electron_1.app.quit();
}
else if (!IS_SILENT && !IS_UNINSTALL) {
    electron_1.app.on('second-instance', () => {
        if (win) {
            if (win.isMinimized())
                win.restore();
            win.focus();
        }
    });
}
function createWindow() {
    win = new electron_1.BrowserWindow({
        width: 560,
        height: 700,
        minWidth: 500,
        minHeight: 620,
        resizable: true,
        frame: false,
        backgroundColor: '#070a08',
        show: false,
        icon: path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    win.once('ready-to-show', () => win?.show());
    win.on('closed', () => {
        (0, install_1.cancelActiveInstall)();
        (0, install_1.cleanupChildProcesses)();
        win = null;
    });
}
function sendProgress(u) {
    if (win && !win.isDestroyed()) {
        win.webContents.send('progress', u);
    }
}
electron_1.app.whenReady().then(async () => {
    if (IS_UNINSTALL || IS_SILENT) {
        const logCli = (u) => {
            if (u.status) {
                const pct = u.progress != null ? `[${Math.round(u.progress)}%] ` : '';
                process.stdout.write(`${pct}${u.status}\n`);
            }
        };
        try {
            if (IS_UNINSTALL) {
                const res = await (0, install_1.uninstall)(logCli);
                process.stdout.write(`${res.message}\n`);
                electron_1.app.exit(res.ok ? 0 : 1);
            }
            else {
                const tag = cliFlagValue('--tag') || 'latest';
                const extArg = cliFlagValue('--ext');
                const extTag = extArg === 'none' ? null : extArg || 'latest';
                const withLlvm = !CLI_ARGS.includes('--no-llvm');
                const res = await (0, install_1.install)(tag, extTag, withLlvm, logCli);
                process.stdout.write(`${res.message}\n`);
                electron_1.app.exit(res.ok ? 0 : 1);
            }
        }
        catch (err) {
            process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
            electron_1.app.exit(1);
        }
        return;
    }
    createWindow();
    electron_1.ipcMain.on('win:min', () => win?.minimize());
    electron_1.ipcMain.on('win:close', () => {
        (0, install_1.cancelActiveInstall)();
        (0, install_1.cleanupChildProcesses)();
        win?.close();
    });
    electron_1.ipcMain.handle('env:probeLocal', () => (0, install_1.probeLocal)());
    electron_1.ipcMain.handle('env:fetchReleases', () => (0, install_1.fetchReleases)());
    electron_1.ipcMain.handle('env:probe', () => (0, install_1.probe)());
    electron_1.ipcMain.handle('env:doctor', () => (0, install_1.runDoctor)());
    electron_1.ipcMain.on('open:url', (_, url) => {
        if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
            electron_1.shell.openExternal(url);
        }
    });
    electron_1.ipcMain.handle('open:folder', (_, target) => (0, install_1.openBinDir)(target));
    electron_1.ipcMain.handle('action:install', async (_, args) => {
        return (0, install_1.install)(args.tag, args.extTag, args.withLlvm, sendProgress);
    });
    electron_1.ipcMain.handle('action:cancel', () => {
        (0, install_1.cancelActiveInstall)();
    });
    electron_1.ipcMain.handle('action:uninstall', async () => {
        return (0, install_1.uninstall)(sendProgress);
    });
});
electron_1.app.on('before-quit', () => {
    (0, install_1.cancelActiveInstall)();
    (0, install_1.cleanupChildProcesses)();
});
electron_1.app.on('window-all-closed', () => {
    (0, install_1.cancelActiveInstall)();
    (0, install_1.cleanupChildProcesses)();
    electron_1.app.quit();
});
