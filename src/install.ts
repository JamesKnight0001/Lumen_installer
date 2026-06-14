import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import { execFile, execFileSync } from 'child_process';

const LUMEN_REPO = 'JamesKnight0001/Lumen';
const EXT_REPO = 'JamesKnight0001/Lumen_lang';
// The LLVM/clang toolchain lives in its own fork repo and versions on its own
// cadence (LLVM releases, not Lumen releases), so it has a dedicated repo +
// release tag rather than tracking the compiler's tag.
const LLVM_REPO = 'JamesKnight0001/lumen-llvm';
const LLVM_TAG = 'llvm-21.1.6-lumen';
const UA = 'lumen-installer';

// The packaged LLVM/clang toolchain (built by scripts/pack-llvm.sh, uploaded as
// a Lumen release asset). Extracted to %LOCALAPPDATA%\Lumen\llvm, whose bin/ the
// Lumen compiler auto-detects (see compiler/src/llvm.rs), so `lumen build` works
// with no MSYS2 / winget / scoop prerequisite.
const LLVM_ASSET = 'lumen-llvm-x86_64-windows-gnu.zip';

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

// --- bundled LLVM toolchain -------------------------------------------------

/** %LOCALAPPDATA%\Lumen\llvm - the dir the compiler scans for clang/lld. */
export function llvmDir(): string {
  const base = process.env.LOCALAPPDATA || os.homedir();
  return path.join(base, 'Lumen', 'llvm');
}
/** True once the bundled toolchain is present (clang.exe is the entry point). */
export function llvmHere(): boolean {
  return fs.existsSync(path.join(llvmDir(), 'bin', 'clang.exe'));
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

// --- LLVM toolchain install -------------------------------------------------

/**
 * Download + extract the packaged LLVM/clang toolchain into %LOCALAPPDATA%\Lumen\llvm.
 * Progress is reported over `send` on the [p0, p1] slice of the overall bar so
 * it composes with the lumen.exe download. Returns a one-line status line.
 */
export async function installLlvm(tag: string, send: Send, p0 = 0, p1 = 1): Promise<string> {
  void tag; // the toolchain versions independently of the compiler tag
  const span = p1 - p0;
  send('Finding native compiler\u2026', p0);
  // Resolve the toolchain asset from its own repo/release. Match the asset by
  // suffix so a versioned filename (e.g. lumen-llvm-<llvmver>-x86_64-...zip)
  // still resolves; fall back to the tagged download URL, then latest.
  let url = await assetUrl(LLVM_REPO, LLVM_TAG, (a) => a.name === LLVM_ASSET || a.name.endsWith('-x86_64-windows-gnu.zip'));
  if (!url) url = `https://github.com/${LLVM_REPO}/releases/download/${LLVM_TAG}/${LLVM_ASSET}`;

  send('Downloading native compiler (~80 MB)\u2026', p0 + span * 0.02);
  const bytes = await download(url, (p) => send(null, p0 + span * (0.02 + p * 0.78)));
  if (!bytes || bytes.length === 0) throw new Error('empty LLVM download');

  // Stage zip -> extract to temp -> atomically swap into place, so a failed
  // extraction never leaves a half-populated toolchain the compiler would try.
  send('Extracting toolchain\u2026', p0 + span * 0.82);
  const stamp = Date.now();
  const tmpZip = path.join(os.tmpdir(), `lumen-llvm-${stamp}.zip`);
  const tmpOut = path.join(os.tmpdir(), `lumen-llvm-${stamp}-x`);
  fs.writeFileSync(tmpZip, bytes);
  try {
    extractZip(tmpZip, tmpOut);
    // The zip has one top-level folder whose name carries the LLVM version
    // (e.g. lumen-llvm-llvmorg-21.1.6-x86_64-windows-gnu), so don't assume a
    // fixed name: find wherever bin/clang.exe actually landed and treat its
    // grandparent as the toolchain root. Falls back to tmpOut if the zip has
    // no wrapper folder.
    const root = findLlvmRoot(tmpOut) ?? tmpOut;
    const dest = llvmDir();
    send('Installing toolchain\u2026', p0 + span * 0.95);
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(root, dest);
  } finally {
    try {
      fs.rmSync(tmpZip, { force: true });
      fs.rmSync(tmpOut, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }

  if (!llvmHere()) throw new Error('toolchain extracted but clang.exe is missing');
  send(null, p1);
  return 'Native compiler installed (lumen build works offline)';
}

/** Extract a .zip to outDir via PowerShell Expand-Archive (always present on
 *  Windows 10+): no third-party dependency, no bundled unzip binary. */
function extractZip(zip: string, outDir: string): void {
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${outDir}' -Force`,
    ],
    { windowsHide: true, stdio: 'ignore' }
  );
}

/** Locate the toolchain root inside a freshly-extracted dir by finding
 *  bin/clang.exe (the zip wraps everything in one version-named folder, so we
 *  can't assume a fixed name). Returns the dir that directly contains bin/, or
 *  null if no clang.exe is found within two levels. */
function findLlvmRoot(base: string): string | null {
  const hasClang = (d: string) => fs.existsSync(path.join(d, 'bin', 'clang.exe'));
  if (hasClang(base)) return base;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(base);
  } catch {
    return null;
  }
  for (const name of entries) {
    const child = path.join(base, name);
    try {
      if (fs.statSync(child).isDirectory() && hasClang(child)) return child;
    } catch {
      /* skip */
    }
  }
  return null;
}

// --- install / uninstall ----------------------------------------------------

export async function install(
  opts: { tag?: string; extTag?: string | null; withLlvm?: boolean },
  send: Send
): Promise<string> {
  const tag = opts.tag ?? 'latest';
  const isLatest = !tag || tag === 'latest';
  // When the native toolchain is also requested it dominates the download
  // (~80 MB vs ~a few MB), so the compiler+server share the first 0.30 of the
  // bar and LLVM gets [0.30, 0.92]. Without it, the compiler+server use the
  // historical [0, 0.88] layout unchanged.
  const llvm = !!opts.withLlvm;
  const pExe = llvm ? 0.18 : 0.55; // end of lumen.exe download slice
  const pLance0 = llvm ? 0.19 : 0.57;
  const pLance1 = llvm ? 0.28 : 0.85;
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
  const bytes = await download(url, (p) => send(null, p * pExe));
  if (!bytes || bytes.length === 0) throw new Error('empty download');

  // Lumenlance LSP server. Lives in the extension repo; tracks extTag when set.
  const lanceTag = opts.extTag ?? 'latest';
  const lanceIsLatest = !lanceTag || lanceTag === 'latest';
  send('Downloading lumenlance.exe\u2026', pLance0);
  let lance: Buffer | null = null;
  try {
    let lanceUrl = await assetUrl(EXT_REPO, lanceTag, (a) => a.name === 'lumenlance.exe');
    // Only fall back to the latest-download URL when latest was requested;
    // a specific tag with no server asset just skips (the vsix bundles one).
    if (!lanceUrl && lanceIsLatest) {
      lanceUrl = `https://github.com/${EXT_REPO}/releases/latest/download/lumenlance.exe`;
    }
    if (lanceUrl) {
      lance = await download(lanceUrl, (p) => send(null, pLance0 + p * (pLance1 - pLance0)));
    }
  } catch {
    /* server is optional: the vsix bundles its own copy */
  }

  send('Installing\u2026', pLance1);
  const dir = binDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(exePath(), bytes);
  if (lance && lance.length > 0) fs.writeFileSync(lancePath(), lance);

  send('Adding to PATH\u2026', pLance1 + 0.01);
  pathAdd(dir);

  const lines = [`Installed to ${dir}`, 'Restart your terminal, then run: lumen'];
  if (lance && lance.length > 0) lines.push('Lumenlance server installed');

  // Optional: the bundled LLVM/clang toolchain, so `lumen build` (native, the
  // default backend) works with no MSYS2/winget/scoop prerequisite.
  if (llvm) {
    try {
      const msg = await installLlvm(tag, send, 0.3, 0.92);
      lines.push(msg);
    } catch (e) {
      lines.push(`Native compiler skipped: ${(e as Error).message}`);
    }
  }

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
  // Also remove the bundled LLVM toolchain (a sibling of bin/ under Lumen\).
  const llvm = llvmDir();
  if (fs.existsSync(llvm)) {
    send('Removing native compiler\u2026', 0.8);
    fs.rmSync(llvm, { recursive: true, force: true });
  }
  // Drop the now-empty Lumen\ parent if nothing else lives there.
  try {
    const parent = path.dirname(dir);
    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  } catch {
    /* best effort */
  }
  send(null, 1);
  return 'Lumen has been uninstalled.';
}
