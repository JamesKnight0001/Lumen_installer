import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import { execFile, execFileSync } from 'child_process';

const LUMEN_REPO = 'JamesKnight0001/Lumen';
const EXT_REPO = 'JamesKnight0001/Lumen_lang';
const UA = 'lumen-installer';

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
  draft?: boolean;
  prerelease?: boolean;
  assets?: GithubAsset[];
}

export function binDir(): string {
  const base = process.env.LOCALAPPDATA || os.homedir();
  return path.join(base, 'Lumen', 'bin');
}
export function exePath(): string {
  return path.join(binDir(), 'lumen.exe');
}
export function lancePath(): string {
  return path.join(binDir(), 'lumenlance.exe');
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

function getJson<T>(url: string, hops = 0): Promise<T> {
  return new Promise((resolve, reject) => {
    if (hops > 5) {
      reject(new Error(`too many redirects for ${url}`));
      return;
    }
    https
      .get(url, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' } }, (res) => {
        const code = res.statusCode ?? 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          resolve(getJson<T>(res.headers.location, hops + 1));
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

function download(url: string, onProgress?: (p: number) => void, hops = 0): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (hops > 5) {
      reject(new Error(`too many redirects for ${url}`));
      return;
    }
    https
      .get(url, { headers: { 'User-Agent': UA } }, (res) => {
        const code = res.statusCode ?? 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          resolve(download(res.headers.location, onProgress, hops + 1));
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
      return arr
        .filter((r) => !r.draft) // drafts have no public download -> would 404
        .map((r) => r.tag_name)
        .filter((t): t is string => Boolean(t));
    }
  } catch {
    /* offline / rate-limited */
  }
  return [];
}

export async function versionLists(): Promise<VersionLists> {
  const [a, b] = await Promise.all([releases(LUMEN_REPO), releases(EXT_REPO)]);
  // De-dupe against the synthetic 'latest' entry in case a repo literally tags a
  // release "latest" (otherwise it'd appear twice in the dropdown).
  const withLatest = (tags: string[]): string[] => [
    'latest',
    ...tags.filter((t) => t !== 'latest'),
  ];
  return { lumen: withLatest(a), ext: withLatest(b) };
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
  const isLatest = !tag || tag === 'latest';
  send('Finding release\u2026', 0);
  // For a specific tag we must install THAT version: a missing asset is an
  // error, never a silent fall-through to latest (which would install the wrong
  // version while telling the user they got the one they picked). The bare
  // /releases/latest/download URL is only a valid fallback when latest was asked.
  let url = await assetUrl(LUMEN_REPO, tag, (a) => a.name === 'lumen.exe');
  if (!url) {
    if (isLatest) {
      url = `https://github.com/${LUMEN_REPO}/releases/latest/download/lumen.exe`;
    } else {
      throw new Error(`release ${tag} has no lumen.exe asset`);
    }
  }

  send('Downloading lumen.exe\u2026', 0.02);
  const bytes = await download(url, (p) => send(null, p * 0.55));
  if (!bytes || bytes.length === 0) throw new Error('empty download');

  // Lumenlance LSP server. Lives in the extension repo; tracks extTag when set.
  const lanceTag = opts.extTag ?? 'latest';
  const lanceIsLatest = !lanceTag || lanceTag === 'latest';
  send('Downloading lumenlance.exe\u2026', 0.57);
  let lance: Buffer | null = null;
  try {
    let lanceUrl = await assetUrl(EXT_REPO, lanceTag, (a) => a.name === 'lumenlance.exe');
    // Only fall back to the latest-download URL when latest was requested;
    // a specific tag with no server asset just skips (the vsix bundles one).
    if (!lanceUrl && lanceIsLatest) {
      lanceUrl = `https://github.com/${EXT_REPO}/releases/latest/download/lumenlance.exe`;
    }
    if (lanceUrl) {
      lance = await download(lanceUrl, (p) => send(null, 0.57 + p * 0.28));
    }
  } catch {
    /* server is optional: the vsix bundles its own copy */
  }

  send('Installing\u2026', 0.88);
  const dir = binDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(exePath(), bytes);
  if (lance && lance.length > 0) fs.writeFileSync(lancePath(), lance);

  send('Adding to PATH\u2026', 0.92);
  pathAdd(dir);

  const lines = [`Installed to ${dir}`, 'Restart your terminal, then run: lumen'];
  if (lance && lance.length > 0) lines.push('Lumenlance server installed');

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
    // code.cmd lives under "Microsoft VS Code" (a path with spaces). Run it via
    // `cmd /c call <code.cmd> ...` with shell:false, so Node quotes each argv
    // item for CreateProcess and `call` tolerates the quoted, spaced .cmd path.
    const cmd = process.env.ComSpec || 'cmd.exe';
    execFile(
      cmd,
      ['/d', '/s', '/c', 'call', code, '--install-extension', vsix, '--force'],
      { windowsHide: true },
      (err, _stdout, stderr) =>
        err ? reject(new Error((stderr || err.message).trim().split('\n')[0])) : resolve()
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
