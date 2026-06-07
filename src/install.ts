// Install/uninstall logic for Lumen, in TypeScript (runs in Electron's main process).
// Mirrors the original Rust installer: download lumen.exe into
// %LOCALAPPDATA%\Lumen\bin, add it to the user PATH, optionally install the
// VS Code extension from its .vsix release asset.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import { execFile, execFileSync, spawn } from 'child_process';

const LUMEN_REPO = 'JamesKnight0001/Lumen';
const EXT_REPO = 'JamesKnight0001/Lumen_lang';
const UA = 'lumen-installer';
// NSIS appId from package.json build.appId; the uninstaller registers under it.
const APP_ID = 'dev.lumen.installer';

export interface VersionLists {
  lumen: string[];
  ext: string[];
}

/** (status, progress 0..1) - either may be null for "no change". */
export type Send = (status: string | null, progress: number | null) => void;

interface GithubAsset {
  name: string;
  browser_download_url: string;
}
interface GithubRelease {
  tag_name?: string;
  assets?: GithubAsset[];
}

export function binDir(): string {
  const base = process.env.LOCALAPPDATA || os.homedir();
  return path.join(base, 'Lumen', 'bin');
}
export function exePath(): string {
  return path.join(binDir(), 'lumen.exe');
}
export function isHere(): boolean {
  return fs.existsSync(exePath());
}

// Resolve VS Code's code.cmd: known install dirs first, then PATH.
let codeCmd: string | null | undefined; // undefined = not probed yet

function findCode(): string | null {
  if (codeCmd !== undefined) return codeCmd;
  const la = process.env.LOCALAPPDATA || '';
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const cands = [
    path.join(la, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join(pf, 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join(la, 'Programs', 'Microsoft VS Code Insiders', 'bin', 'code-insiders.cmd'),
  ];
  for (const c of cands) {
    if (fs.existsSync(c)) return (codeCmd = c);
  }
  // last resort: rely on PATH (shell needed to resolve .cmd)
  for (const c of ['code.cmd', 'code']) {
    try {
      execFileSync(c, ['--version'], { stdio: 'ignore', windowsHide: true, shell: true });
      return (codeCmd = c);
    } catch {
      /* next */
    }
  }
  return (codeCmd = null);
}

/** Is the VS Code CLI available? Gates the extension option. */
export function hasCode(): boolean {
  return findCode() !== null;
}

// --- HTTP helpers -----------------------------------------------------------

function getJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' } }, (res) => {
        const code = res.statusCode ?? 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          resolve(getJson<T>(res.headers.location));
          return;
        }
        if (code !== 200) {
          res.resume();
          reject(new Error(`GitHub API ${code} for ${url}`));
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body) as T);
          } catch (e) {
            reject(e as Error);
          }
        });
      })
      .on('error', reject);
  });
}

function download(url: string, onProgress?: (p: number) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': UA } }, (res) => {
        const code = res.statusCode ?? 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          resolve(download(res.headers.location, onProgress));
          return;
        }
        if (code !== 200) {
          res.resume();
          reject(new Error(`download ${code}: ${url}`));
          return;
        }
        const total = parseInt((res.headers['content-length'] as string) || '0', 10);
        const chunks: Buffer[] = [];
        let got = 0;
        res.on('data', (c: Buffer) => {
          chunks.push(c);
          got += c.length;
          if (total > 0 && onProgress) onProgress(got / total);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

// --- release discovery ------------------------------------------------------

async function releases(repo: string): Promise<string[]> {
  try {
    const arr = await getJson<GithubRelease[]>(
      `https://api.github.com/repos/${repo}/releases?per_page=30`
    );
    if (Array.isArray(arr)) {
      return arr.map((r) => r.tag_name).filter((t): t is string => Boolean(t));
    }
  } catch {
    /* offline / rate-limited */
  }
  return [];
}

export async function versionLists(): Promise<VersionLists> {
  const [a, b] = await Promise.all([releases(LUMEN_REPO), releases(EXT_REPO)]);
  return { lumen: ['latest', ...a], ext: ['latest', ...b] };
}

async function assetUrl(
  repo: string,
  tag: string,
  predicate: (a: GithubAsset) => boolean
): Promise<string | null> {
  const api =
    !tag || tag === 'latest'
      ? `https://api.github.com/repos/${repo}/releases/latest`
      : `https://api.github.com/repos/${repo}/releases/tags/${tag}`;
  const rel = await getJson<GithubRelease>(api);
  const hit = (rel.assets ?? []).find(predicate);
  return hit ? hit.browser_download_url : null;
}

// --- Windows PATH (HKCU\Environment) ---------------------------------------

function readUserPath(): string {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', 'Path'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/REG_(?:EXPAND_)?SZ\s+(.*)$/);
      if (m) return m[1].trim();
    }
  } catch {
    /* key may not exist yet */
  }
  return '';
}

function writeUserPath(val: string): void {
  execFileSync(
    'reg',
    ['add', 'HKCU\\Environment', '/v', 'Path', '/t', 'REG_EXPAND_SZ', '/d', val, '/f'],
    { windowsHide: true }
  );
  broadcastEnv();
}

function broadcastEnv(): void {
  const ps =
    "$s='[DllImport(\"user32.dll\",SetLastError=true)]public static extern System.IntPtr " +
    'SendMessageTimeout(System.IntPtr hWnd,uint Msg,System.IntPtr wParam,string lParam,uint flags,uint timeout,out System.IntPtr res);\';' +
    "$t=Add-Type -MemberDefinition $s -Name Env -Namespace W -PassThru;$r=[System.IntPtr]::Zero;" +
    "[void]$t::SendMessageTimeout([System.IntPtr]0xffff,0x1A,[System.IntPtr]::Zero,'Environment',2,5000,[ref]$r)";
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
  } catch {
    /* best effort */
  }
}

function pathAdd(dir: string): void {
  const cur = readUserPath();
  if (cur.split(';').some((p) => p.trim().toLowerCase() === dir.toLowerCase())) return;
  const next = cur ? `${cur.replace(/;+$/, '')};${dir}` : dir;
  writeUserPath(next);
}

function pathDel(dir: string): void {
  const cur = readUserPath();
  const kept = cur.split(';').filter((p) => p && p.trim().toLowerCase() !== dir.toLowerCase());
  writeUserPath(kept.join(';'));
}

// --- install / uninstall ----------------------------------------------------

export async function install(
  opts: { tag?: string; extTag?: string | null },
  send: Send
): Promise<string> {
  const tag = opts.tag ?? 'latest';
  send('Finding release\u2026', 0);
  const url =
    (await assetUrl(LUMEN_REPO, tag, (a) => a.name === 'lumen.exe')) ??
    `https://github.com/${LUMEN_REPO}/releases/latest/download/lumen.exe`;

  send('Downloading lumen.exe\u2026', 0.02);
  const bytes = await download(url, (p) => send(null, p * 0.85));
  if (!bytes || bytes.length === 0) throw new Error('empty download');

  send('Installing\u2026', 0.88);
  const dir = binDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(exePath(), bytes);

  send('Adding to PATH\u2026', 0.92);
  pathAdd(dir);

  const lines = [`Installed to ${dir}`, 'Restart your terminal, then run: lumen'];

  if (opts.extTag) {
    send('Installing VS Code extension\u2026', 0.95);
    try {
      await installExt(opts.extTag, send);
      lines.push('VS Code extension installed');
    } catch (e) {
      lines.push(`Extension skipped: ${(e as Error).message}`);
    }
  }

  send(null, 1);
  return lines.join('\n');
}

async function installExt(tag: string, send: Send): Promise<void> {
  const code = findCode();
  if (!code) throw new Error('VS Code CLI not found');
  const url = await assetUrl(EXT_REPO, tag, (a) => a.name.endsWith('.vsix'));
  if (!url) throw new Error('no .vsix asset in that release');
  const bytes = await download(url, (p) => send(null, 0.95 + p * 0.04));
  const vsix = path.join(os.tmpdir(), 'lumen-lang.vsix');
  fs.writeFileSync(vsix, bytes);
  await new Promise<void>((resolve, reject) => {
    execFile(
      code,
      ['--install-extension', vsix, '--force'],
      { windowsHide: true, shell: true },
      (err) => (err ? reject(new Error('install-extension failed')) : resolve())
    );
  });
}

export async function uninstall(send: Send): Promise<string> {
  const dir = binDir();
  send('Removing from PATH\u2026', 0.2);
  try {
    pathDel(dir);
  } catch {
    /* ignore */
  }
  send('Deleting files\u2026', 0.6);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  send(null, 1);
  return 'Lumen has been uninstalled.';
}

// --- self-uninstall (remove the installer app itself) -----------------------

// Read a single value from an HKCU uninstall key; null if missing.
function regVal(key: string, name: string): string | null {
  try {
    const out = execFileSync('reg', ['query', key, '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
    });
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(new RegExp(`${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.*)$`, 'i'));
      if (m) return m[1].trim();
    }
  } catch {
    /* key/value not present */
  }
  return null;
}

// Locate this installer's own NSIS uninstaller .exe, if it was installed via
// the one-click NSIS package. Returns null when running unpacked/dev.
export function selfUninstallerPath(): string | null {
  // electron-builder registers per-user uninstall info under the appId GUID.
  const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_ID}`;
  // Prefer an explicit uninstaller path; fall back to parsing the command.
  const direct = regVal(key, 'UninstallerPath');
  if (direct && fs.existsSync(direct)) return direct;
  for (const name of ['QuietUninstallString', 'UninstallString']) {
    const cmd = regVal(key, name);
    if (!cmd) continue;
    // Command looks like: "C:\...\Uninstall Lumen Installer.exe" /S
    const m = cmd.match(/^"?(.+?\.exe)"?/i);
    if (m && fs.existsSync(m[1])) return m[1];
  }
  return null;
}

/** True when the installer was installed (so it can remove itself). */
export function canSelfUninstall(): boolean {
  return selfUninstallerPath() !== null;
}

// Spawn the NSIS uninstaller silently and detached so it outlives this process.
// `/S` is the NSIS silent flag. We deliberately do NOT pass `_?=<dir>` so the
// uninstaller copies itself to %TEMP% and can delete its own install dir once
// this process has exited.
export function selfUninstall(): boolean {
  const un = selfUninstallerPath();
  if (!un) return false;
  try {
    const child = spawn(un, ['/S'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
