import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import * as os from 'os';
import * as crypto from 'crypto';
import { ChildProcess, execFile, spawn } from 'child_process';
import { shell } from 'electron';
import type {
  ActionResult,
  DoctorReport,
  InstallStage,
  LocalProbeResult,
  LocalWorkspaceDetails,
  ProgressUpdate,
  ProbeResult,
  ReleaseInfo,
  VersionLists,
} from './types';

export const LUMEN_REPO = 'JamesKnight0001/Lumen';
export const EXT_REPO = 'JamesKnight0001/Lumen_lang';
export const LLVM_REPO = 'JamesKnight0001/lumen-llvm';
export const LLVM_TAG = 'llvm-21.1.6-lumen';
export function llvmAssetName(): string {
  if (process.platform === 'win32') return 'lumen-llvm-x86_64-windows-gnu.zip';
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'lumen-llvm-aarch64-darwin.tar.gz' : 'lumen-llvm-x86_64-darwin.tar.gz';
  }
  return process.arch === 'arm64'
    ? 'lumen-llvm-aarch64-linux-gnu.tar.gz'
    : 'lumen-llvm-x86_64-linux-gnu.tar.gz';
}
export const LLVM_ASSET = llvmAssetName();
export const LOCAL_TAG = 'local (workspace)';

const TLS_AGENT = new https.Agent({
  keepAlive: true,
  maxSockets: 6,
  keepAliveMsecs: 15_000,
});

interface CancelToken {
  readonly aborted: boolean;
  onAbort(fn: () => void): () => void;
  throwIfAborted(): void;
}

class InstallCanceledError extends Error {
  constructor() {
    super('Installation cancelled by user.');
    this.name = 'InstallCanceledError';
  }
}

class CancelSource {
  private _aborted = false;
  private listeners = new Set<() => void>();
  readonly token: CancelToken;

  constructor() {
    const self = this;
    this.token = {
      get aborted() {
        return self._aborted;
      },
      onAbort: (fn: () => void) => {
        if (this._aborted) {
          fn();
          return () => {};
        }
        this.listeners.add(fn);
        return () => {
          this.listeners.delete(fn);
        };
      },
      throwIfAborted: () => {
        if (this._aborted) throw new InstallCanceledError();
      },
    };
  }

  get aborted(): boolean {
    return this._aborted;
  }

  abort(): void {
    if (this._aborted) return;
    this._aborted = true;
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore listener cleanup errors
      }
    }
    this.listeners.clear();
  }
}

let activeCancel: CancelSource | null = null;
const activeChildren = new Set<ChildProcess>();

function killProcessTree(pid: number | undefined): void {
  if (!pid || !Number.isFinite(pid)) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        detached: true,
      });
      killer.unref();
    } catch {
      // ignore
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

export function cleanupChildProcesses(): void {
  for (const child of Array.from(activeChildren)) {
    killProcessTree(child.pid);
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
  activeChildren.clear();
}

export async function stopLumenProcesses(): Promise<void> {
  const root = rootDir();
  if (process.platform === 'win32') {
    const ps = `
$root = [System.IO.Path]::GetFullPath($env:LUMEN_STOP_ROOT).TrimEnd('\\') + '\\'
Get-CimInstance Win32_Process -Filter "Name='lumen.exe' OR Name='lumenlance.exe' OR Name='clang.exe'" |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
`;
    await new Promise<void>((resolve) => {
      const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        windowsHide: true,
        env: { ...process.env, LUMEN_STOP_ROOT: root },
      });
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 4000);
      child.on('error', () => {
        clearTimeout(timer);
        resolve();
      });
      child.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    // Brief poll to ensure Windows releases executable locks inside rootDir().
    const pollPs = `
$root = [System.IO.Path]::GetFullPath($env:LUMEN_STOP_ROOT).TrimEnd('\\') + '\\'
$alive = Get-CimInstance Win32_Process -Filter "Name='lumen.exe' OR Name='lumenlance.exe'" |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) }
if ($alive) { exit 0 } else { exit 1 }
`;
    for (let i = 0; i < 6; i++) {
      const alive = await new Promise<boolean>((resolve) => {
        const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', pollPs], {
          windowsHide: true,
          env: { ...process.env, LUMEN_STOP_ROOT: root },
        });
        child.on('error', () => resolve(false));
        child.on('close', (code) => resolve(code === 0));
      });
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    return;
  }

  // POSIX: stop only processes whose command/executable path starts inside rootDir().
  const psRes = await runCommandAsync('ps', ['-eo', 'pid=,args='], 2500);
  if (psRes.ok && psRes.stdout) {
    const normRoot = path.resolve(root) + path.sep;
    for (const line of psRes.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const cmdline = m[2];
      if (!Number.isFinite(pid) || pid === process.pid) continue;
      if (cmdline.includes(normRoot) && /(?:^|\/)(?:lumen|lumenlance|clang)(?:\s|$)/.test(cmdline)) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
    }
  }
}

export function cancelActiveInstall(): void {
  if (activeCancel) activeCancel.abort();
}

export function localAppData(): string {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

export function rootDir(): string {
  if (process.platform === 'win32') {
    return path.join(localAppData(), 'Lumen');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'lumen');
}

export function binDir(): string {
  return path.join(rootDir(), 'bin');
}

export function exePath(): string {
  return path.join(binDir(), process.platform === 'win32' ? 'lumen.exe' : 'lumen');
}

export function lancePath(): string {
  return path.join(binDir(), process.platform === 'win32' ? 'lumenlance.exe' : 'lumenlance');
}

export function llvmDir(): string {
  return path.join(rootDir(), 'llvm');
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function existsSyncFast(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function workspaceRoots(): string[] {
  const candidates = [
    path.resolve(__dirname, '..', '..'),
    path.resolve(__dirname, '..', '..', '..'),
    process.cwd(),
    path.dirname(process.cwd()),
  ];
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const c of candidates) {
    const norm = path.resolve(c);
    if (seen.has(norm)) continue;
    seen.add(norm);
    if (
      existsSyncFast(path.join(norm, 'Lumen')) ||
      existsSyncFast(path.join(norm, 'Lumenlance')) ||
      existsSyncFast(path.join(norm, 'Lumen_lang'))
    ) {
      valid.push(norm);
    }
  }
  return valid;
}

function parseVsixVersion(filename: string): [number, number, number] {
  const m = filename.match(/lumen-lang-(\d+)\.(\d+)\.(\d+)\.vsix$/i);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareVsixDesc(a: string, b: string): number {
  const va = parseVsixVersion(a);
  const vb = parseVsixVersion(b);
  for (let i = 0; i < 3; i++) {
    if (vb[i] !== va[i]) return vb[i] - va[i];
  }
  return b.localeCompare(a);
}

export function localBinDir(): string {
  return path.join(os.homedir(), '.local', 'bin');
}

function exeExt(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

function findPosixTool(names: string[]): string | null {
  if (process.platform === 'win32') return null;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const d of dirs) {
      const cand = path.join(d, name);
      if (existsSyncFast(cand)) return cand;
    }
  }
  return null;
}

function findSystemClang(): string | null {
  if (process.platform === 'win32') return null;
  const fromPath = findPosixTool([
    'clang',
    'clang-21',
    'clang-20',
    'clang-19',
    'clang-18',
    'clang-17',
    'clang-16',
  ]);
  if (fromPath) return fromPath;
  for (const ver of ['21', '20', '19', '18', '17', '16']) {
    const cand = `/usr/lib/llvm-${ver}/bin/clang`;
    if (existsSyncFast(cand)) return cand;
  }
  return null;
}

function findSystemLld(): string | null {
  if (process.platform === 'win32') return null;
  const fromPath = findPosixTool(['ld.lld', 'lld', 'ld']);
  if (fromPath) return fromPath;
  for (const ver of ['21', '20', '19', '18', '17', '16']) {
    const cand = `/usr/lib/llvm-${ver}/bin/ld.lld`;
    if (existsSyncFast(cand)) return cand;
  }
  return null;
}

export function localLumenExe(): string | null {
  for (const root of workspaceRoots()) {
    for (const profile of ['release', 'debug']) {
      const p = path.join(root, 'Lumen', 'compiler', 'target', profile, exeExt('lumen'));
      if (existsSyncFast(p)) return p;
    }
  }
  return null;
}

export function localLanceExe(): string | null {
  for (const root of workspaceRoots()) {
    for (const profile of ['release', 'debug']) {
      const p = path.join(root, 'Lumenlance', 'server', 'target', profile, exeExt('lumenlance'));
      if (existsSyncFast(p)) return p;
    }
  }
  return null;
}

export function localExtVsix(): string | null {
  for (const root of workspaceRoots()) {
    const dir = path.join(root, 'Lumen_lang');
    try {
      const files = fs
        .readdirSync(dir)
        .filter((f) => /^lumen-lang-.*\.vsix$/i.test(f))
        .sort(compareVsixDesc);
      if (files.length > 0) return path.join(dir, files[0]);
    } catch {
      // ignore unreadable directory
    }
  }
  return null;
}

export function localLlvmSource(): { kind: 'zip' | 'dir'; path: string } | null {
  const clangName = exeExt('clang');
  for (const root of workspaceRoots()) {
    const zip = path.join(root, 'lumen-llvm', 'dist', llvmAssetName());
    if (existsSyncFast(zip)) return { kind: 'zip', path: zip };
    const dir = path.join(root, 'lumen-llvm', 'dist', 'lumen-llvm');
    if (existsSyncFast(path.join(dir, 'bin', clangName))) return { kind: 'dir', path: dir };
  }
  return null;
}

export function localWorkspaceDetails(): LocalWorkspaceDetails {
  return {
    compiler: Boolean(localLumenExe()),
    lance: Boolean(localLanceExe()),
    ext: Boolean(localExtVsix()),
    llvm: Boolean(localLlvmSource()),
  };
}

export function hasLocalWorkspace(): boolean {
  const d = localWorkspaceDetails();
  return d.compiler || d.lance || d.ext || d.llvm;
}

export async function llvmHere(): Promise<boolean> {
  const b = path.join(llvmDir(), 'bin');
  if (process.platform === 'win32') {
    const [hasClang, hasLld, hasLdLld] = await Promise.all([
      exists(path.join(b, 'clang.exe')),
      exists(path.join(b, 'lld.exe')),
      exists(path.join(b, 'ld.lld.exe')),
    ]);
    return hasClang && (hasLld || hasLdLld);
  }
  if (await exists(path.join(b, 'clang'))) return true;
  return Boolean(findSystemClang());
}

export async function driverReady(): Promise<boolean> {
  if (process.platform === 'win32') {
    return exists(path.join(llvmDir(), 'bin', 'lld-link.exe'));
  }
  const b = path.join(llvmDir(), 'bin');
  if ((await exists(path.join(b, 'ld.lld'))) || (await exists(path.join(b, 'lld')))) {
    return true;
  }
  return Boolean(findSystemLld());
}

export async function cudaReady(): Promise<boolean> {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    return exists(path.join(sysRoot, 'System32', 'nvcuda.dll'));
  }
  for (const p of [
    '/usr/lib/x86_64-linux-gnu/libcuda.so.1',
    '/usr/lib/aarch64-linux-gnu/libcuda.so.1',
    '/usr/lib64/libcuda.so.1',
    '/usr/lib/libcuda.so.1',
  ]) {
    if (await exists(p)) return true;
  }
  return false;
}

function runCommandAsync(
  cmd: string,
  args: string[],
  timeoutMs = 3000,
  token?: CancelToken,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    if (token?.aborted) {
      resolve({ ok: false, stdout: '', stderr: 'cancelled', code: null });
      return;
    }

    const child = spawn(cmd, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.add(child);

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (ok: boolean, code: number | null) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      clearTimeout(timer);
      unsub();
      resolve({ ok, stdout, stderr, code });
    };

    const timer = setTimeout(() => {
      killProcessTree(child.pid);
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(false, null);
    }, timeoutMs);

    const unsub = token
      ? token.onAbort(() => {
          killProcessTree(child.pid);
          try {
            child.kill();
          } catch {
            // ignore
          }
          finish(false, null);
        })
      : () => {};

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish(false, null));
    child.on('close', (code) => finish(code === 0, code));
  });
}

export async function installedVersion(): Promise<string | null> {
  if (!(await exists(exePath()))) return null;
  const r = await runCommandAsync(exePath(), ['--version'], 1800);
  if (!r.ok) return null;
  const line = r.stdout.trim().split(/\r?\n/)[0];
  return line || null;
}

export function findCodeCmd(): string | null {
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const localApp = localAppData();
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      path.join(localApp, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
      path.join(pf, 'Microsoft VS Code', 'bin', 'code.cmd'),
      path.join(pf86, 'Microsoft VS Code', 'bin', 'code.cmd'),
    );
    for (const dir of (process.env.PATH || '').split(';').filter(Boolean)) {
      candidates.push(path.join(dir.trim(), 'code.cmd'));
      candidates.push(path.join(dir.trim(), 'code.exe'));
    }
  } else {
    candidates.push('/usr/bin/code', '/usr/local/bin/code', '/snap/bin/code');
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      candidates.push(path.join(dir.trim(), 'code'));
    }
  }
  for (const c of candidates) {
    if (existsSyncFast(c)) return c;
  }
  return null;
}

export async function hasCode(): Promise<boolean> {
  if (findCodeCmd()) return true;
  if (process.platform === 'win32') {
    const r = await runCommandAsync('cmd.exe', ['/c', 'code', '--version'], 2000);
    return r.ok;
  }
  const r = await runCommandAsync('code', ['--version'], 2000);
  return r.ok;
}

function readUserPathAsync(): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['query', 'HKCU\\Environment', '/v', 'Path'],
      { windowsHide: true, timeout: 1500 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(process.env.PATH || '');
          return;
        }
        const m = stdout.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/m);
        resolve(m ? m[1].trim() : process.env.PATH || '');
      },
    );
  });
}

export async function isOnPath(): Promise<boolean> {
  if (process.platform !== 'win32') {
    const entries = (process.env.PATH || '').split(path.delimiter);
    return entries.includes(binDir()) || entries.includes(localBinDir());
  }
  const target = binDir().toLowerCase();
  const userPath = await readUserPathAsync();
  return userPath
    .split(';')
    .map((s) => s.trim().toLowerCase())
    .includes(target);
}

function setUserPath(nextPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ps = `
[Environment]::SetEnvironmentVariable('Path', $env:LUMEN_NEW_PATH, 'User')
Add-Type -Namespace Win32 -Name Native -MemberDefinition '[DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
$r = [UIntPtr]::Zero
[Win32.Native]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 2000, [ref]$r) | Out-Null
`;
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      env: { ...process.env, LUMEN_NEW_PATH: nextPath },
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`PATH update failed (exit ${code})`));
    });
  });
}

function posixShellProfiles(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.profile'),
    path.join(home, '.bashrc'),
    path.join(home, '.zshrc'),
  ];
}

async function addToPath(): Promise<void> {
  const target = binDir();
  if (process.platform !== 'win32') {
    const exportLine = `export PATH="${target}:$PATH"`;
    const marker = '# Added by Lumen installer';
    for (const rc of posixShellProfiles()) {
      let cur = '';
      try {
        cur = await fsp.readFile(rc, 'utf8');
      } catch {
        // only touch .profile if file does not exist
        if (!rc.endsWith('.profile')) continue;
      }
      if (!cur.includes(target)) {
        const sep = cur.length && !cur.endsWith('\n') ? '\n' : '';
        await fsp.writeFile(rc, `${cur}${sep}${marker}\n${exportLine}\n`, 'utf8');
      }
    }
    return;
  }
  const current = await readUserPathAsync();
  const entries = current
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!entries.some((e) => e.toLowerCase() === target.toLowerCase())) {
    await setUserPath([...entries, target].join(';'));
  }
}

async function removeFromPath(): Promise<void> {
  const target = binDir();
  if (process.platform !== 'win32') {
    for (const rc of posixShellProfiles()) {
      let cur: string;
      try {
        cur = await fsp.readFile(rc, 'utf8');
      } catch {
        continue;
      }
      if (!cur.includes(target)) continue;
      const lines = cur.split(/\r?\n/).filter((l) => !l.includes(target) && l.trim() !== '# Added by Lumen installer');
      await fsp.writeFile(rc, lines.join('\n'), 'utf8');
    }
    return;
  }
  const current = await readUserPathAsync();
  const entries = current
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const targetLower = target.toLowerCase();
  const next = entries.filter((e) => e.toLowerCase() !== targetLower);
  if (next.length !== entries.length) {
    await setUserPath(next.join(';'));
  }
}

function getGithubToken(): string | null {
  const tok = (process.env.LUMEN_GITHUB_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  return tok.length > 0 ? tok : null;
}

function buildGithubHeaders(accept = 'application/vnd.github+json'): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'LumenInstaller/1.7.0',
    Accept: accept,
  };
  const tok = getGithubToken();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  return headers;
}

class HttpStatusError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly url: string,
  ) {
    super(`HTTP ${statusCode}`);
    this.name = 'HttpStatusError';
  }
}

function requestWithRedirects(
  url: string,
  accept: string,
  timeoutMs: number,
  token?: CancelToken,
  maxRedirects = 5,
): Promise<{ res: http.IncomingMessage; cleanup: () => void }> {
  return new Promise((resolve, reject) => {
    if (token?.aborted) {
      reject(new InstallCanceledError());
      return;
    }

    const isGithubHost = /^https:\/\/(api\.github\.com|github\.com|objects\.githubusercontent\.com)\//i.test(
      url,
    );
    const headers: Record<string, string> = isGithubHost
      ? buildGithubHeaders(accept)
      : { 'User-Agent': 'LumenInstaller/1.7.0', Accept: accept };

    const client = url.startsWith('http://') ? http : https;
    const req = client.get(
      url,
      {
        headers,
        agent: client === https ? TLS_AGENT : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        const code = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && maxRedirects > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          unsub();
          requestWithRedirects(nextUrl, accept, timeoutMs, token, maxRedirects - 1).then(
            resolve,
            reject,
          );
          return;
        }
        if (code !== 200) {
          res.resume();
          unsub();
          reject(new HttpStatusError(code, url));
          return;
        }
        resolve({ res, cleanup: unsub });
      },
    );

    const unsub = token
      ? token.onAbort(() => {
          req.destroy(new InstallCanceledError());
        })
      : () => {};

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      unsub();
      reject(err);
    });
  });
}

async function getJson<T>(url: string, timeoutMs = 4500): Promise<T> {
  const { res, cleanup } = await requestWithRedirects(
    url,
    'application/vnd.github+json',
    timeoutMs,
  );
  return new Promise((resolve, reject) => {
    let raw = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      raw += chunk;
    });
    res.on('end', () => {
      cleanup();
      try {
        resolve(JSON.parse(raw) as T);
      } catch (e) {
        reject(e);
      }
    });
    res.on('error', (err) => {
      cleanup();
      reject(err);
    });
  });
}

interface GithubRelease {
  tag_name?: string;
  assets?: Array<{ name?: string; browser_download_url?: string; url?: string; size?: number }>;
}

async function fetchRepoTags(repo: string): Promise<{ tags: string[]; privateOrOffline: boolean }> {
  try {
    const list = await getJson<Array<{ tag_name?: string }>>(
      `https://api.github.com/repos/${repo}/releases?per_page=15`,
      4500,
    );
    const tags = list.map((r) => r.tag_name).filter((t): t is string => Boolean(t));
    return { tags, privateOrOffline: false };
  } catch (err) {
    const isPrivateOrMissing =
      err instanceof HttpStatusError && [401, 403, 404].includes(err.statusCode);
    return {
      tags: [],
      privateOrOffline: isPrivateOrMissing || !(err instanceof HttpStatusError),
    };
  }
}

async function checkLlvmRemote(): Promise<boolean> {
  try {
    const rel = await getJson<GithubRelease>(
      `https://api.github.com/repos/${LLVM_REPO}/releases/tags/${encodeURIComponent(LLVM_TAG)}`,
      4500,
    );
    return Boolean(rel.assets?.some((a) => a.name === LLVM_ASSET));
  } catch {
    return false;
  }
}

export async function probeLocal(): Promise<LocalProbeResult> {
  const details = localWorkspaceDetails();
  const [
    here,
    lancePresent,
    vscodePresent,
    hasLlvm,
    hasDriver,
    hasCuda,
    pathReady,
    ver,
  ] = await Promise.all([
    exists(exePath()),
    exists(lancePath()),
    hasCode(),
    llvmHere(),
    driverReady(),
    cudaReady(),
    isOnPath(),
    installedVersion(),
  ]);

  return {
    here,
    lancePresent,
    hasCode: vscodePresent,
    llvmHere: hasLlvm,
    driverReady: hasDriver,
    cudaReady: hasCuda,
    onPath: pathReady,
    installedVersion: ver,
    localWorkspace: details.compiler || details.lance || details.ext || details.llvm,
    localDetails: details,
    binDir: binDir(),
    platform: process.platform,
  };
}

export async function fetchReleases(): Promise<ReleaseInfo> {
  const hasLocal = hasLocalWorkspace();
  const [lumenRes, extRes, llvmAvail] = await Promise.all([
    fetchRepoTags(LUMEN_REPO),
    fetchRepoTags(EXT_REPO),
    checkLlvmRemote(),
  ]);

  const lumenTags = [...lumenRes.tags];
  const extTags = [...extRes.tags];

  const privateOrOffline =
    (lumenTags.length === 0 && lumenRes.privateOrOffline) ||
    (extTags.length === 0 && extRes.privateOrOffline);

  if (lumenTags.length === 0) lumenTags.push('latest');
  if (extTags.length === 0) extTags.push('latest');

  if (hasLocal) {
    lumenTags.unshift(LOCAL_TAG);
    extTags.unshift(LOCAL_TAG);
  }

  return {
    versions: { lumen: lumenTags, ext: extTags },
    privateOrOffline,
    hasToken: Boolean(getGithubToken()),
    llvmAvailableRemote: llvmAvail || Boolean(localLlvmSource()),
  };
}

export async function probe(): Promise<ProbeResult> {
  const [local, rel] = await Promise.all([probeLocal(), fetchReleases()]);
  return {
    ...local,
    versions: rel.versions,
    privateOrOffline: rel.privateOrOffline,
    hasToken: rel.hasToken,
  };
}

interface ResolvedAsset {
  url: string;
  name: string;
  size?: number;
  expectedSha256?: string;
}

function parseSha256Sums(body: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of body.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) {
      const hash = m[1].toLowerCase();
      const file = path.basename(m[2].trim()).toLowerCase();
      map.set(file, hash);
    }
  }
  return map;
}

async function fetchReleaseText(url: string, timeoutMs = 6000): Promise<string> {
  const { res, cleanup } = await requestWithRedirects(url, 'application/octet-stream', timeoutMs);
  return new Promise((resolve, reject) => {
    let raw = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (raw += c));
    res.on('end', () => {
      cleanup();
      resolve(raw);
    });
    res.on('error', (err) => {
      cleanup();
      reject(err);
    });
  });
}

async function fileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const s = fs.createReadStream(filePath);
    s.on('data', (chunk) => hash.update(chunk));
    s.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    s.on('error', reject);
  });
}

async function verifySha256IfKnown(filePath: string, expected?: string): Promise<void> {
  if (!expected) return;
  const actual = await fileSha256(filePath);
  if (actual !== expected.toLowerCase()) {
    try {
      await fsp.rm(filePath, { force: true });
    } catch {
      // ignore
    }
    throw new Error(
      `SHA-256 verification failed for ${path.basename(filePath)} (expected ${expected}, got ${actual}).`,
    );
  }
}

async function resolveAssetUrl(
  repo: string,
  tag: string,
  match: (name: string) => boolean,
): Promise<ResolvedAsset> {
  const endpoint =
    tag === 'latest'
      ? `https://api.github.com/repos/${repo}/releases/latest`
      : `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;

  let rel: GithubRelease;
  try {
    rel = await getJson<GithubRelease>(endpoint, 6000);
  } catch (err) {
    if (err instanceof HttpStatusError && [401, 403, 404].includes(err.statusCode)) {
      throw new Error(
        `GitHub repository ${repo} (${tag}) is currently private or unavailable (HTTP ${err.statusCode}). Select "${LOCAL_TAG}" or set LUMEN_GITHUB_TOKEN.`,
      );
    }
    throw err;
  }

  const asset = rel.assets?.find((a) => a.name && match(a.name));
  if (!asset || (!asset.browser_download_url && !asset.url)) {
    throw new Error(`Asset not found in ${repo} (${tag}).`);
  }

  let expectedSha256: string | undefined;
  const sumsAsset = rel.assets?.find(
    (a) => a.name && /^sha256sums(?:\.txt)?$/i.test(a.name),
  );
  if (sumsAsset && (sumsAsset.browser_download_url || sumsAsset.url)) {
    try {
      const sumsUrl =
        getGithubToken() && sumsAsset.url
          ? sumsAsset.url
          : sumsAsset.browser_download_url || sumsAsset.url!;
      const sumsBody = await fetchReleaseText(sumsUrl, 6000);
      expectedSha256 = parseSha256Sums(sumsBody).get(asset.name!.toLowerCase());
    } catch {
      // Older or custom releases without accessible SHA256SUMS still work.
    }
  }
  if (!expectedSha256) {
    const sidecarName = `${asset.name}.sha256`.toLowerCase();
    const sidecar = rel.assets?.find(
      (a) => a.name && a.name.toLowerCase() === sidecarName,
    );
    if (sidecar && (sidecar.browser_download_url || sidecar.url)) {
      try {
        const sidecarUrl =
          getGithubToken() && sidecar.url
            ? sidecar.url
            : sidecar.browser_download_url || sidecar.url!;
        const sidecarBody = await fetchReleaseText(sidecarUrl, 6000);
        expectedSha256 = parseSha256Sums(sidecarBody).get(asset.name!.toLowerCase());
      } catch {
        // Companion .sha256 missing or unreadable.
      }
    }
  }

  return {
    // Private repo assets work reliably through API `url` with `Accept: application/octet-stream` when authenticated,
    // and public assets stream cleanly through `browser_download_url`.
    url: getGithubToken() && asset.url ? asset.url : asset.browser_download_url || asset.url!,
    name: asset.name!,
    size: asset.size,
    expectedSha256,
  };
}

interface DownloadStats {
  downloaded: number;
  total: number;
}

async function streamDownload(
  url: string,
  destPath: string,
  token: CancelToken,
  onDelta: (downloaded: number, totalKnown: number, prevTotal: number) => void,
): Promise<void> {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part`;
  const { res, cleanup } = await requestWithRedirects(url, 'application/octet-stream', 30_000, token);

  const totalKnown = Number(res.headers['content-length'] || 0);
  let downloaded = 0;

  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmpPath);
    let settled = false;

    const fail = async (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      unsub();
      out.destroy();
      try {
        await fsp.rm(tmpPath, { force: true });
      } catch {
        // ignore
      }
      reject(err);
    };

    const unsub = token.onAbort(() => {
      res.destroy(new InstallCanceledError());
      fail(new InstallCanceledError());
    });

    res.on('data', (chunk: Buffer) => {
      downloaded += chunk.length;
      onDelta(chunk.length, totalKnown, downloaded);
    });

    res.on('error', (err) => fail(err));
    out.on('error', (err) => fail(err));
    out.on('finish', async () => {
      if (settled) return;
      settled = true;
      cleanup();
      unsub();
      try {
        await fsp.rename(tmpPath, destPath);
        resolve();
      } catch (err) {
        reject(err);
      }
    });

    res.pipe(out);
  });
}

async function copyFileStreaming(src: string, dest: string, token: CancelToken): Promise<void> {
  token.throwIfAborted();
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp`;
  await fsp.copyFile(src, tmp);
  token.throwIfAborted();
  await fsp.rename(tmp, dest);
}

async function copyDirRecursive(src: string, dest: string, token: CancelToken): Promise<void> {
  token.throwIfAborted();
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    token.throwIfAborted();
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(s, d, token);
    } else {
      await fsp.copyFile(s, d);
    }
  }
}

async function extractZipFast(zipPath: string, outDir: string, token: CancelToken): Promise<void> {
  token.throwIfAborted();
  await fsp.mkdir(outDir, { recursive: true });

  if (process.platform !== 'win32') {
    const r = await runCommandAsync('tar', ['-xf', zipPath, '-C', outDir], 180_000, token);
    token.throwIfAborted();
    if (r.ok) return;
    throw new Error(r.stderr.trim() || 'Failed to extract LLVM toolchain archive with tar.');
  }

  // Built-in Windows bsdtar (Windows 10 1803+ / Windows 11) is 5-10x faster than PowerShell Expand-Archive.
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const tarExe = path.join(sysRoot, 'System32', 'tar.exe');
  if (await exists(tarExe)) {
    const r = await runCommandAsync(tarExe, ['-xf', zipPath, '-C', outDir], 180_000, token);
    token.throwIfAborted();
    if (r.ok) return;
  }

  // Fallback: PowerShell Expand-Archive
  const r = await runCommandAsync(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`,
    ],
    240_000,
    token,
  );
  token.throwIfAborted();
  if (!r.ok) {
    throw new Error(r.stderr.trim() || 'Failed to extract LLVM toolchain archive.');
  }
}

async function normalizeLlvmExtract(stageDir: string, targetDir: string, token: CancelToken): Promise<void> {
  token.throwIfAborted();
  const clangName = exeExt('clang');
  let sourceRoot = stageDir;
  if (!(await exists(path.join(sourceRoot, 'bin', clangName)))) {
    const entries = await fsp.readdir(stageDir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory() && (await exists(path.join(stageDir, e.name, 'bin', clangName)))) {
        sourceRoot = path.join(stageDir, e.name);
        break;
      }
    }
  }
  await fsp.rm(targetDir, { recursive: true, force: true });
  await fsp.mkdir(path.dirname(targetDir), { recursive: true });
  try {
    await fsp.rename(sourceRoot, targetDir);
  } catch {
    await copyDirRecursive(sourceRoot, targetDir, token);
  }
}

async function syncPosixSymlinks(): Promise<void> {
  if (process.platform === 'win32') return;
  const linkDir = localBinDir();
  await fsp.mkdir(linkDir, { recursive: true });
  for (const target of [exePath(), lancePath()]) {
    if (!(await exists(target))) continue;
    const linkPath = path.join(linkDir, path.basename(target));
    try {
      await fsp.rm(linkPath, { force: true });
      await fsp.symlink(target, linkPath);
    } catch {
      // ignore if user owns a custom non-removable file
    }
  }
}

async function removePosixSymlinks(): Promise<void> {
  if (process.platform === 'win32') return;
  const linkDir = localBinDir();
  for (const name of ['lumen', 'lumenlance']) {
    const linkPath = path.join(linkDir, name);
    try {
      const st = await fsp.lstat(linkPath);
      if (st.isSymbolicLink()) {
        await fsp.rm(linkPath, { force: true });
      }
    } catch {
      // ignore missing symlink
    }
  }
}

export async function install(
  tag: string,
  extTag: string | null,
  withLlvm: boolean,
  emit: (u: ProgressUpdate) => void,
): Promise<ActionResult> {
  cancelActiveInstall();
  const source = new CancelSource();
  activeCancel = source;
  const token = source.token;

  const tmpRoot = path.join(os.tmpdir(), `lumen-install-${Date.now()}`);
  const useLocalCore = tag === LOCAL_TAG;
  const useLocalExt = extTag === LOCAL_TAG;

  const stages: InstallStage[] = [
    { id: 'prep', label: 'Resolving artifacts', status: 'active' },
    {
      id: 'core',
      label: useLocalCore ? 'Staging local Compiler & LSP' : 'Downloading Compiler & LSP',
      status: 'pending',
    },
    ...(withLlvm
      ? [
          {
            id: 'llvm',
            label:
              useLocalCore && localLlvmSource()
                ? 'Installing local LLVM + lld-link'
                : 'Installing LLVM native toolchain',
            status: 'pending' as const,
          },
        ]
      : []),
    ...(extTag
      ? [{ id: 'ext', label: 'Installing VS Code extension', status: 'pending' as const }]
      : []),
    { id: 'env', label: 'Registering PATH & verifying', status: 'pending' },
  ];

  const stats: DownloadStats = { downloaded: 0, total: 0 };
  const startMs = Date.now();
  let lastEmitMs = 0;

  const setStage = (
    id: string,
    status: InstallStage['status'],
    detail?: string,
  ): void => {
    const s = stages.find((x) => x.id === id);
    if (s) {
      s.status = status;
      if (detail !== undefined) s.detail = detail;
    }
  };

  const pushProgress = (statusText: string, pct: number, force = false): void => {
    const now = Date.now();
    if (!force && now - lastEmitMs < 85) return;
    lastEmitMs = now;
    const elapsedSec = Math.max(0.25, (now - startMs) / 1000);
    const speedBps = stats.downloaded > 0 ? Math.round(stats.downloaded / elapsedSec) : null;
    emit({
      status: statusText,
      progress: Math.min(100, Math.max(0, Math.round(pct))),
      speedBps,
      downloadedBytes: stats.downloaded || null,
      totalBytes: stats.total || null,
      stages: stages.map((x) => ({ ...x })),
    });
  };

  try {
    pushProgress('Preparing installation...', 4, true);
    await Promise.all([
      fsp.mkdir(binDir(), { recursive: true }),
      fsp.mkdir(tmpRoot, { recursive: true }),
    ]);
    token.throwIfAborted();

    // 1. Resolve all needed URLs / local artifacts in parallel
    let lumenRemote: ResolvedAsset | null = null;
    let lanceRemote: ResolvedAsset | null = null;
    let extRemote: ResolvedAsset | null = null;
    let llvmRemote: ResolvedAsset | null = null;
    let llvmFallbackReason: string | null = null;
    let usedSystemLlvm = false;

    const matchLumenAsset = (n: string): boolean => {
      const l = n.toLowerCase();
      if (process.platform === 'win32') return l === 'lumen.exe' || l === 'lumen-windows-x86_64.exe';
      if (process.platform === 'darwin') return l === 'lumen-macos-universal' || l === `lumen-darwin-${process.arch}` || l === 'lumen';
      return l === `lumen-linux-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}` || l === 'lumen';
    };
    const matchLanceAsset = (n: string): boolean => {
      const l = n.toLowerCase();
      if (process.platform === 'win32') return l === 'lumenlance.exe';
      if (process.platform === 'darwin') return l === 'lumenlance-macos-universal' || l === 'lumenlance';
      return l === `lumenlance-linux-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}` || l === 'lumenlance';
    };

    const localLumen = useLocalCore ? localLumenExe() : null;
    const localLance = useLocalCore ? localLanceExe() : null;
    const localVsix = useLocalExt ? localExtVsix() : null;
    const localLlvm = useLocalCore ? localLlvmSource() : null;

    if (useLocalCore && !localLumen) {
      throw new Error(
        `No local lumen build found in workspace. Build Lumen or choose a GitHub tag.`,
      );
    }
    if (useLocalExt && !localVsix) {
      throw new Error(`No local lumen-lang-*.vsix found in Lumen_lang/.`);
    }

    const resolveTasks: Array<Promise<void>> = [];
    if (!useLocalCore) {
      resolveTasks.push(
        resolveAssetUrl(LUMEN_REPO, tag, matchLumenAsset).then((r) => {
          lumenRemote = r;
          if (r.size) stats.total += r.size;
        }),
      );
      const lanceExtTag = extTag && extTag !== LOCAL_TAG ? extTag : 'latest';
      resolveTasks.push(
        resolveAssetUrl(EXT_REPO, lanceExtTag, matchLanceAsset)
          .catch(() => resolveAssetUrl(LUMEN_REPO, tag, matchLanceAsset))
          .then((r) => {
            lanceRemote = r;
            if (r.size) stats.total += r.size;
          })
          .catch(() => {
            // Optional fallback: if tag omitted standalone lumenlance, try workspace/bundled
            lanceRemote = null;
          }),
      );
    }

    if (withLlvm && !(useLocalCore && localLlvm)) {
      const p = resolveAssetUrl(LLVM_REPO, LLVM_TAG, (n) => n === LLVM_ASSET).then((r) => {
        llvmRemote = r;
        if (r.size) stats.total += r.size;
      });
      resolveTasks.push(
        process.platform === 'win32'
          ? p
          : p.catch(() => {
              llvmRemote = null;
              const sysClang = findSystemClang();
              if (sysClang) {
                usedSystemLlvm = true;
                llvmFallbackReason = `Using system ${path.basename(sysClang)}`;
              } else {
                llvmFallbackReason = 'Bundle unavailable (install clang + lld)';
              }
            }),
      );
    }

    if (extTag && !useLocalExt) {
      resolveTasks.push(
        resolveAssetUrl(EXT_REPO, extTag, (n) => n.toLowerCase().endsWith('.vsix')).then((r) => {
          extRemote = r;
          if (r.size) stats.total += r.size;
        }),
      );
    }

    await Promise.all(resolveTasks);
    token.throwIfAborted();
    setStage('prep', 'done', useLocalCore ? 'Workspace ready' : 'Release resolved');
    await stopLumenProcesses();
    setStage('core', 'active');
    if (withLlvm) setStage('llvm', 'active');
    if (extTag) setStage('ext', 'active');
    pushProgress('Streaming artifacts in parallel...', 12, true);

    const onDownloadDelta = (delta: number) => {
      stats.downloaded += delta;
      const ratio = stats.total > 0 ? Math.min(1, stats.downloaded / stats.total) : 0.45;
      pushProgress('Downloading toolchain...', 12 + ratio * 58);
    };

    const parallelOps: Array<Promise<void>> = [];
    let vsixToInstall: string | null = null;
    let llvmZipToExtract: string | null = null;

    // Compiler
    if (localLumen) {
      parallelOps.push(
        copyFileStreaming(localLumen, exePath(), token).then(async () => {
          if (process.platform !== 'win32') await fsp.chmod(exePath(), 0o755);
          setStage('core', localLance ? 'active' : 'done', `${path.basename(exePath())} staged`);
        }),
      );
    } else if (lumenRemote) {
      const r: ResolvedAsset = lumenRemote;
      parallelOps.push(
        streamDownload(r.url, exePath(), token, (d) => onDownloadDelta(d)).then(async () => {
          await verifySha256IfKnown(exePath(), r.expectedSha256);
          if (process.platform !== 'win32') await fsp.chmod(exePath(), 0o755);
        }),
      );
    }

    // LSP (lumenlance)
    if (localLance) {
      parallelOps.push(
        copyFileStreaming(localLance, lancePath(), token).then(async () => {
          if (process.platform !== 'win32') await fsp.chmod(lancePath(), 0o755);
        }),
      );
    } else if (lanceRemote) {
      const r: ResolvedAsset = lanceRemote;
      parallelOps.push(
        streamDownload(r.url, lancePath(), token, (d) => onDownloadDelta(d)).then(async () => {
          await verifySha256IfKnown(lancePath(), r.expectedSha256);
          if (process.platform !== 'win32') await fsp.chmod(lancePath(), 0o755);
        }),
      );
    } else if (localLanceExe()) {
      parallelOps.push(
        copyFileStreaming(localLanceExe()!, lancePath(), token).then(async () => {
          if (process.platform !== 'win32') await fsp.chmod(lancePath(), 0o755);
        }),
      );
    }

    // VS Code extension download
    if (extTag) {
      if (localVsix) {
        vsixToInstall = localVsix;
      } else if (extRemote) {
        const r: ResolvedAsset = extRemote;
        const dest = path.join(tmpRoot, r.name);
        vsixToInstall = dest;
        parallelOps.push(
          streamDownload(r.url, dest, token, (d) => onDownloadDelta(d)).then(() =>
            verifySha256IfKnown(dest, r.expectedSha256),
          ),
        );
      }
    }

    // LLVM download or direct local copy
    if (withLlvm) {
      if (useLocalCore && localLlvm) {
        if (localLlvm.kind === 'zip') {
          llvmZipToExtract = localLlvm.path;
        } else {
          parallelOps.push(
            copyDirRecursive(localLlvm.path, llvmDir(), token).then(() => {
              setStage('llvm', 'done', 'Local directory copied');
            }),
          );
        }
      } else if (llvmRemote) {
        const r: ResolvedAsset = llvmRemote;
        const zipDest = path.join(tmpRoot, LLVM_ASSET);
        llvmZipToExtract = zipDest;
        const dl = streamDownload(r.url, zipDest, token, (d) => onDownloadDelta(d)).then(() =>
          verifySha256IfKnown(zipDest, r.expectedSha256),
        );
        parallelOps.push(
          process.platform === 'win32'
            ? dl
            : dl.catch(async (err) => {
                if (err instanceof InstallCanceledError || token.aborted) throw err;
                llvmZipToExtract = null;
                try {
                  await fsp.rm(zipDest, { force: true });
                } catch {
                  // ignore
                }
                const sysClang = findSystemClang();
                if (sysClang) {
                  usedSystemLlvm = true;
                  llvmFallbackReason = `Using system ${path.basename(sysClang)}`;
                } else {
                  llvmFallbackReason = 'Download failed (install clang + lld)';
                }
              }),
        );
      }
    }

    await Promise.all(parallelOps);
    token.throwIfAborted();
    setStage('core', 'done', lanceRemote || localLance || (await exists(lancePath())) ? 'Compiler + LSP' : 'Compiler');
    pushProgress('Extracting & integrating components...', 74, true);

    // 2. Post-download steps: Extract LLVM + Install VSIX + Update PATH in parallel!
    const postOps: Array<Promise<void>> = [];

    if (withLlvm && llvmZipToExtract) {
      const zipFile = llvmZipToExtract;
      postOps.push(
        (async () => {
          const extractStage = path.join(tmpRoot, 'llvm-extract');
          setStage(
            'llvm',
            'active',
            process.platform === 'win32' ? 'Extracting with bsdtar...' : 'Extracting with tar...',
          );
          pushProgress('Extracting LLVM native backend...', 78, true);
          try {
            await extractZipFast(zipFile, extractStage, token);
            await normalizeLlvmExtract(extractStage, llvmDir(), token);
            setStage(
              'llvm',
              'done',
              process.platform === 'win32' && (await driverReady()) ? 'clang + lld-link' : 'clang + ld.lld',
            );
          } catch (err) {
            if (process.platform === 'win32' || err instanceof InstallCanceledError || token.aborted) {
              throw err;
            }
            const sysClang = findSystemClang();
            if (sysClang) {
              usedSystemLlvm = true;
              llvmFallbackReason = `Using system ${path.basename(sysClang)}`;
              setStage('llvm', 'done', llvmFallbackReason);
            } else {
              llvmFallbackReason = 'Extract failed (install clang + lld)';
              setStage('llvm', 'skipped', llvmFallbackReason);
            }
          }
        })(),
      );
    } else if (withLlvm && !(useLocalCore && localLlvm)) {
      if (usedSystemLlvm) {
        setStage('llvm', 'done', llvmFallbackReason || 'Using system clang');
      } else if (llvmFallbackReason) {
        setStage('llvm', 'skipped', llvmFallbackReason);
      } else {
        setStage('llvm', 'done');
      }
    } else if (withLlvm) {
      setStage('llvm', 'done');
    }

    if (extTag && vsixToInstall) {
      const vsixFile = vsixToInstall;
      postOps.push(
        (async () => {
          setStage('ext', 'active', path.basename(vsixFile));
          const codeBin = findCodeCmd() || 'code';
          const cmd =
            process.platform === 'win32'
              ? { bin: 'cmd.exe', args: ['/c', codeBin, '--install-extension', vsixFile, '--force'] }
              : { bin: codeBin, args: ['--install-extension', vsixFile, '--force'] };
          const r = await runCommandAsync(cmd.bin, cmd.args, 60_000, token);
          if (r.ok) {
            setStage('ext', 'done', path.basename(vsixFile));
          } else {
            setStage('ext', 'skipped', 'VS Code CLI unavailable');
          }
        })(),
      );
    }

    setStage('env', 'active', 'Updating User PATH');
    postOps.push(addToPath());
    postOps.push(syncPosixSymlinks());

    await Promise.all(postOps);
    token.throwIfAborted();

    const ver = await installedVersion();
    setStage('env', 'done', ver || 'Ready');
    pushProgress('Installation complete', 100, true);

    const installedItems = [
      ver || 'Lumen compiler',
      (await exists(lancePath())) ? 'Lumenlance LSP' : null,
      withLlvm && (await llvmHere())
        ? usedSystemLlvm
          ? 'system LLVM'
          : 'LLVM native backend'
        : null,
      extTag ? `VS Code ext` : null,
    ].filter(Boolean);

    const llvmNote =
      withLlvm && llvmFallbackReason && !usedSystemLlvm
        ? ' Note: bundled LLVM was unavailable; install clang & lld via your package manager for native builds.'
        : '';

    return {
      ok: true,
      message: `Installed ${installedItems.join(' · ')} to ${binDir()}. Open a new terminal to run \`lumen\`.${llvmNote}`,
    };
  } catch (err) {
    if (err instanceof InstallCanceledError || token.aborted) {
      return {
        ok: false,
        canceled: true,
        message: 'Installation cancelled.',
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: msg,
    };
  } finally {
    activeCancel = null;
    try {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

export async function runDoctor(): Promise<DoctorReport> {
  const [ver, lancePresent, llvmPresent, driver, cuda, onPath, codeOk] = await Promise.all([
    installedVersion(),
    exists(lancePath()),
    llvmHere(),
    driverReady(),
    cudaReady(),
    isOnPath(),
    hasCode(),
  ]);

  return {
    compilerVersion: ver,
    lancePresent,
    llvmPresent,
    driverReady: driver,
    cudaReady: cuda,
    onPath,
    hasCode: codeOk,
    binDir: binDir(),
  };
}

export async function uninstall(emit: (u: ProgressUpdate) => void): Promise<ActionResult> {
  const stages: InstallStage[] = [
    { id: 'stop', label: 'Stopping running Lumen processes', status: 'active' },
    { id: 'ext', label: 'Removing VS Code extension', status: 'pending' },
    { id: 'env', label: 'Removing from User PATH', status: 'pending' },
    { id: 'files', label: 'Removing Lumen toolchain files', status: 'pending' },
  ];
  emit({ status: 'Stopping Lumen & Lumenlance processes...', progress: 15, stages: [...stages] });
  try {
    await stopLumenProcesses();
    stages[0].status = 'done';
    stages[1].status = 'active';
    emit({ status: 'Uninstalling VS Code extension...', progress: 35, stages: [...stages] });

    const codeCmd = findCodeCmd();
    if (codeCmd) {
      if (process.platform === 'win32') {
        await runCommandAsync('cmd.exe', ['/c', codeCmd, '--uninstall-extension', 'JamesKnight0001.lumen-lang'], 15_000);
      } else {
        await runCommandAsync(codeCmd, ['--uninstall-extension', 'JamesKnight0001.lumen-lang'], 15_000);
      }
      await stopLumenProcesses();
      stages[1].status = 'done';
    } else {
      stages[1].status = 'skipped';
      stages[1].detail = 'VS Code CLI unavailable';
    }

    stages[2].status = 'active';
    emit({ status: 'Cleaning User PATH...', progress: 55, stages: [...stages] });
    await removeFromPath();
    await removePosixSymlinks();
    stages[2].status = 'done';
    stages[3].status = 'active';
    emit({ status: `Removing files from ${rootDir()}...`, progress: 78, stages: [...stages] });
    await fsp.rm(rootDir(), { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
    stages[3].status = 'done';
    emit({ status: 'Uninstall complete', progress: 100, stages: [...stages] });
    return {
      ok: true,
      message: `Stopped running Lumen processes, removed ${rootDir()}, and cleaned your User PATH.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: msg,
    };
  }
}

export async function openBinDir(target?: string): Promise<boolean> {
  const fallback = process.platform === 'win32' ? localAppData() : os.homedir();
  const dir = target && (await exists(target)) ? target : (await exists(binDir())) ? binDir() : fallback;
  const err = await shell.openPath(dir);
  return err === '';
}
