interface VersionLists {
  lumen: string[];
  ext: string[];
}

interface LocalWorkspaceDetails {
  compiler: boolean;
  lance: boolean;
  ext: boolean;
  llvm: boolean;
}

interface DoctorReport {
  compilerVersion: string | null;
  lancePresent: boolean;
  llvmPresent: boolean;
  driverReady: boolean;
  cudaReady: boolean;
  onPath: boolean;
  hasCode: boolean;
  binDir: string;
}

interface LocalProbeResult {
  here: boolean;
  lancePresent: boolean;
  hasCode: boolean;
  llvmHere: boolean;
  driverReady: boolean;
  cudaReady: boolean;
  onPath: boolean;
  installedVersion: string | null;
  localWorkspace: boolean;
  localDetails: LocalWorkspaceDetails;
  binDir: string;
  platform?: string;
  arch?: string;
}

interface ReleaseInfo {
  versions: VersionLists;
  privateOrOffline: boolean;
  hasToken: boolean;
  llvmAvailableRemote: boolean;
}

interface ActionResult {
  ok: boolean;
  canceled?: boolean;
  message: string;
}

type StageStatus = 'pending' | 'active' | 'done' | 'skipped' | 'error';

interface InstallStage {
  id: string;
  label: string;
  detail?: string;
  status: StageStatus;
}

interface ProgressUpdate {
  status: string | null;
  progress: number | null;
  speedBps?: number | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  stages?: InstallStage[];
}

interface TauriGlobal {
  core: {
    invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  };
  event: {
    listen<T = unknown>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void>;
  };
  window: {
    getCurrentWindow(): {
      minimize(): Promise<void>;
      close(): Promise<void>;
      startDragging(): Promise<void>;
    };
  };
}

declare const __TAURI__: TauriGlobal | undefined;

(() => {
  const tauri = (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
  if (!tauri) {
    throw new Error('Tauri global API unavailable');
  }

  const api = {
    minimize: () => void tauri.window.getCurrentWindow().minimize(),
    close: () => void tauri.window.getCurrentWindow().close(),
    startDrag: () => void tauri.window.getCurrentWindow().startDragging(),
    probeLocal: () => tauri.core.invoke<LocalProbeResult>('probe_local'),
    fetchReleases: () => tauri.core.invoke<ReleaseInfo>('fetch_releases'),
    doctor: () => tauri.core.invoke<DoctorReport>('run_doctor'),
    openUrl: (url: string) => void tauri.core.invoke('open_url', { url }),
    openFolder: (target?: string) =>
      tauri.core.invoke<boolean>('open_folder', { target: target ?? null }),
    install: (tag: string, extTag: string | null, withLlvm: boolean) =>
      tauri.core.invoke<ActionResult>('install', { tag, extTag, withLlvm }),
    cancel: () => tauri.core.invoke<void>('cancel_install'),
    uninstall: () => tauri.core.invoke<ActionResult>('uninstall'),
    onProgress: (cb: (u: ProgressUpdate) => void) => {
      void tauri.event.listen<ProgressUpdate>('progress', (ev) => cb(ev.payload));
    },
  };

  const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`Missing element #${id}`);
    return el as T;
  };

  const LOCAL_TAG = 'local (workspace)';

  const main = document.querySelector('main')!;
  const root = document.documentElement;
  const lumen = $<HTMLSelectElement>('selLumen');
  const ext = $<HTMLSelectElement>('selExt');
  const llvmToggle = $<HTMLInputElement>('chkLlvm');
  const extToggle = $<HTMLInputElement>('chkExt');
  const refresh = $<HTMLButtonElement>('btnRefresh');
  const cancel = $<HTMLButtonElement>('btnCancel');
  let localState: LocalProbeResult | null = null;
  let scanId = 0;
  let userTouchedLlvm = false;
  let userTouchedExt = false;

  mountSky(document.querySelector('aside')!);

  const setButtonHint = (id: string, hint: string) => {
    $(id).title = hint;
    $(id).setAttribute('aria-label', hint);
  };

  const setTheme = (theme: string) => {
    root.dataset.theme = theme;
    setButtonHint('btnTheme', theme === 'dark' ? 'Use light theme' : 'Use dark theme');
  };
  setTheme(localStorage.getItem('lumen-theme') === 'light' ? 'light' : 'dark');
  $('btnTheme').addEventListener('click', () => {
    setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark');
    localStorage.setItem('lumen-theme', root.dataset.theme!);
  });

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const setMotion = () => {
    const paused = reduced.matches || localStorage.getItem('pause-motion') === 'true';
    root.classList.toggle('paused', paused);
    $('btnMotion').hidden = reduced.matches;
    setButtonHint('btnMotion', paused ? 'Resume animations' : 'Pause animations');
  };
  setMotion();
  reduced.addEventListener('change', setMotion);
  $('btnMotion').addEventListener('click', () => {
    localStorage.setItem('pause-motion', String(!root.classList.contains('paused')));
    setMotion();
  });

  const setView = (mode: 'idle' | 'busy' | 'done') => {
    main.dataset.view = mode;
    $('viewIdle').hidden = mode !== 'idle';
    $('viewBusy').hidden = mode !== 'busy';
    $('viewDone').hidden = mode !== 'done';
    refresh.disabled = refresh.classList.contains('scanning') || mode === 'busy';
    main.scrollTop = 0;
    const section = main.querySelector<HTMLElement>('section:not([hidden])')!;
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
  };

  const setHealthPill = (id: string, state: 'ok' | 'miss' | 'warn', detail: string) => {
    const pill = $(id);
    pill.dataset.state = state;
    pill.dataset.detail = detail;
    pill.tabIndex = 0;
    pill.setAttribute('role', 'img');
    pill.setAttribute('aria-label', pill.textContent + ' · ' + detail);
  };

  const shortVer = (ver: string | null): string => {
    if (!ver) return 'Missing';
    const m = ver.match(/\d+\.\d+\.\d+(?:-[^\s]+)?/);
    return m ? `v${m[0]}` : ver;
  };

  const formatBytes = (bytes: number | null | undefined): string => {
    if (!bytes || bytes <= 0) return '0 MB';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const formatSpeed = (bps: number | null | undefined): string => {
    if (!bps || bps <= 0) return '';
    return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  };

  const populate = (select: HTMLSelectElement, choices: string[]) => {
    const current = select.value;
    select.replaceChildren(...choices.map(tag => {
      const label = tag === LOCAL_TAG ? 'Local workspace' : tag;
      return new Option(label, tag);
    }));
    if (choices.includes(current)) select.value = current;
    select.disabled = choices.length === 0;
    if (!choices.length) select.add(new Option('Unavailable', ''));
  };

  // Keep existing rows and their animations alive between download ticks.
  const renderStages = (stages: InstallStage[]) => {
    const list = $('stageList');
    stages.forEach((stage, index) => {
      let row = list.children[index] as HTMLElement | undefined;
      if (!row) {
        row = document.createElement('li');
        row.style.setProperty('--index', String(index));
        row.append(document.createElement('span'), document.createElement('small'));
        list.append(row);
      }
      if (row.dataset.status !== stage.status) row.dataset.status = stage.status;
      const [label, detail] = [row.firstElementChild!, row.lastElementChild!];
      if (label.textContent !== stage.label) label.textContent = stage.label;
      if (detail.textContent !== (stage.detail || '')) {
        detail.textContent = stage.detail || '';
        detail.setAttribute('title', detail.textContent);
      }
      row.setAttribute('aria-label', [stage.label, stage.status, stage.detail].filter(Boolean).join(', '));
    });
    while (list.children.length > stages.length) list.lastElementChild!.remove();
  };

  const applyLocalProbe = (p: LocalProbeResult) => {
    localState = p;
    const isWin = !p.platform || p.platform === 'win32';

    setHealthPill(
      'pillCompiler',
      p.here ? 'ok' : 'miss',
      p.installedVersion ? shortVer(p.installedVersion) : p.here ? 'Installed' : 'Missing',
    );
    setHealthPill('pillLsp', p.lancePresent ? 'ok' : 'miss', p.lancePresent ? 'Lumenlance' : 'Missing');
    setHealthPill('pillLlvm', p.llvmHere ? 'ok' : 'miss', p.llvmHere ? 'clang + lld' : 'Missing');
    setHealthPill(
      'pillDriver',
      p.driverReady ? 'ok' : 'miss',
      p.driverReady ? (isWin ? 'lld-link' : 'ld.lld') : 'Missing',
    );
    setHealthPill(
      'pillCuda',
      p.cudaReady ? 'ok' : 'warn',
      p.cudaReady ? (isWin ? 'nvcuda ready' : 'libcuda ready') : 'CPU / No CUDA',
    );
    setHealthPill(
      'pillCode',
      p.hasCode ? 'ok' : 'miss',
      p.hasCode ? 'CLI ready' : 'Not on PATH',
    );

    const os = isWin ? 'Windows' : p.platform === 'darwin' ? 'macOS' : 'Linux';
    $('footPlatform').textContent = `${os} ${p.arch || 'x86_64'}`;
    if (!isWin) {
      $('llvmOptTitle').textContent = 'Native LLVM toolchain';
      $('llvmOptDesc').textContent = 'Build native binaries with clang and lld.';
    }

    $('destPath').textContent = $('destPath').title = p.binDir;
    $('btnUninstall').hidden = !p.here && !p.llvmHere && !p.lancePresent;
    $('verb').textContent = p.here ? 'Manage' : 'Install';
    $('installLabel').textContent = p.here ? 'Update or repair' : 'Install Lumen';
    $('chipLlvm').hidden = !p.llvmHere;
    if (!userTouchedLlvm) llvmToggle.checked = !p.llvmHere;
    if (!userTouchedExt) {
      extToggle.checked = p.hasCode;
      $('extPickerWrap').hidden = !p.hasCode;
    } else {
      $('extPickerWrap').hidden = !extToggle.checked;
    }
  };

  const refreshAll = async () => {
    const id = ++scanId;
    refresh.disabled = true;
    refresh.classList.add('scanning');
    const notice = $('envNotice');
    notice.hidden = true;
    const install = $<HTMLButtonElement>('btnInstall');
    install.disabled = llvmToggle.disabled = extToggle.disabled = true;

    // Local builds can be used while release discovery is still in flight.
    const enableOptions = () => {
      llvmToggle.disabled = extToggle.disabled = false;
      install.disabled = !lumen.value;
    };
    const probe = api.probeLocal().then(p => {
      if (id !== scanId) return;
      applyLocalProbe(p);
      if (p.localWorkspace) {
        populate(lumen, [LOCAL_TAG, 'latest']);
        populate(ext, p.localDetails.ext ? [LOCAL_TAG, 'latest'] : ['latest']);
        enableOptions();
      }
    });
    const [local, remote] = await Promise.allSettled([probe, api.fetchReleases()]);
    if (id !== scanId) return;
    let warning = '';
    if (remote.status === 'fulfilled') {
      const r = remote.value;
      populate(lumen, r.versions.lumen);
      populate(ext, r.versions.ext);
      if (r.privateOrOffline && !r.hasToken) {
        warning = localState?.localWorkspace
          ? 'Some releases are unavailable. Local builds are available.'
          : 'Some releases are private or offline. Refresh to try again.';
      }
    } else {
      warning = 'Could not load releases. Check your connection and refresh.';
      if (!localState?.localWorkspace) {
        populate(lumen, []);
        populate(ext, []);
      }
    }
    if (local.status === 'rejected') warning = 'Could not check installed tools. Refresh to try again.';
    notice.textContent = warning;
    notice.hidden = !warning;
    refresh.disabled = main.dataset.view === 'busy';
    refresh.classList.remove('scanning');
    enableOptions();
  };

  const showDoneScreen = (opts: {
    kind: 'ok' | 'err' | 'warn';
    title: string;
    message: string;
    doctor?: DoctorReport;
    removed?: boolean;
  }) => {
    $('doneIcon').dataset.kind = opts.kind;
    $('doneMark').setAttribute('d', {
      ok: 'M5 13l4 4L19 7', warn: 'M12 6v7M12 17v.5', err: 'M6 6l12 12M18 6L6 18',
    }[opts.kind]);
    $('doneTitle').textContent = opts.title;
    $('doneMsg').textContent = opts.message;
    $('cmdBox').hidden = $('btnDoneFolder').hidden = Boolean(opts.removed);
    $('cmdText').textContent = opts.doctor ? 'lumen doctor' : 'lumen --version';
    $('btnCopyCmd').textContent = 'Copy';

    const matrix = $('doctorMatrix');
    if (opts.doctor) {
      matrix.hidden = false;
      const isWin = !localState?.platform || localState.platform === 'win32';
      const rows: Array<[string, string, boolean]> = [
        ['Lumen Compiler', opts.doctor.compilerVersion || 'Not installed', Boolean(opts.doctor.compilerVersion)],
        ['Lumenlance LSP', opts.doctor.lancePresent ? 'Installed' : 'Missing', opts.doctor.lancePresent],
        ['LLVM Native (clang + lld)', opts.doctor.llvmPresent ? 'Ready' : 'Missing', opts.doctor.llvmPresent],
        [
          isWin ? 'Kernel Linker (lld-link)' : 'ELF Linker (ld.lld)',
          opts.doctor.driverReady ? (isWin ? 'Ready (.sys)' : 'Ready') : 'Missing',
          opts.doctor.driverReady,
        ],
        [
          'CUDA GPU Runtime',
          opts.doctor.cudaReady ? (isWin ? 'Detected (nvcuda.dll)' : 'Detected (libcuda.so)') : 'Not detected',
          opts.doctor.cudaReady,
        ],
        ['User PATH', opts.doctor.onPath ? 'Configured' : 'Not on PATH', opts.doctor.onPath],
        ['VS Code CLI', opts.doctor.hasCode ? 'Available' : 'Missing', opts.doctor.hasCode],
      ];
      matrix.innerHTML = '';
      for (const [k, v, ok] of rows) {
        const r = document.createElement('div');
        r.className = 'doc-row';
        const ke = document.createElement('span');
        ke.className = 'k';
        ke.textContent = k;
        const ve = document.createElement('span');
        ve.className = `v ${ok ? 'ok' : 'miss'}`;
        ve.textContent = v;
        r.appendChild(ke);
        r.appendChild(ve);
        r.style.setProperty('--index', String(matrix.childElementCount));
        matrix.appendChild(r);
      }
    } else {
      matrix.hidden = true;
    }

    setView('done');
  };

  // Wire controls
  const titlebar = document.querySelector('.titlebar');
  if (titlebar) {
    titlebar.addEventListener('mousedown', (e) => {
      const me = e as MouseEvent;
      if (me.button !== 0) return;
      const target = me.target as HTMLElement | null;
      if (target && target.closest('button, .win-controls, input, select')) return;
      api.startDrag();
    });
  }
  $('btnMin').addEventListener('click', () => api.minimize());
  $('btnClose').addEventListener('click', () => api.close());
  $('btnRefresh').addEventListener('click', () => {
    void refreshAll();
  });

  llvmToggle.addEventListener('change', () => {
    userTouchedLlvm = true;
  });

  extToggle.addEventListener('change', () => {
    userTouchedExt = true;
    $('extPickerWrap').hidden = !extToggle.checked;
  });

  $('btnOpenFolderIdle').addEventListener('click', () => {
    void api.openFolder(localState?.binDir);
  });

  $('btnDoneFolder').addEventListener('click', () => {
    void api.openFolder(localState?.binDir);
  });

  $('btnCopyCmd').addEventListener('click', async () => {
    const btn = $('btnCopyCmd');
    try {
      await navigator.clipboard.writeText($('cmdText').textContent!);
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = 'Copy';
      }, 1500);
    } catch {
      const range = document.createRange();
      range.selectNodeContents($('cmdText'));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      btn.textContent = 'Selected';
    }
  });

  const updateProgress = (value: number) => {
    const pct = Math.min(100, Math.max(0, Math.round(value)));
    $('busyPct').textContent = `${pct}%`;
    $('progressFill').style.transform = `scaleX(${pct / 100})`;
    $('progressFill').parentElement!.setAttribute('aria-valuenow', String(pct));
  };

  const showBusy = (verb: string, status: string, canCancel = false) => {
    cancel.hidden = !canCancel;
    cancel.disabled = false;
    $('busyVerb').textContent = verb;
    $('busyStatus').textContent = status;
    updateProgress(0);
    $('busyBytes').textContent = $('busySpeed').textContent = '';
    $('stageList').replaceChildren();
    setView('busy');
  };

  const startAction = async (remove: boolean) => {
    if (main.dataset.view === 'busy') return;
    if (remove) showBusy('Removing', 'Uninstalling Lumen…');
    else showBusy('Installing', 'Preparing installation…', true);
    try {
      const result = remove ? await api.uninstall() : await api.install(
        lumen.value, extToggle.checked ? ext.value || 'latest' : null, llvmToggle.checked,
      );
      showDoneScreen({
        kind: result.canceled ? 'warn' : result.ok ? 'ok' : 'err',
        title: result.canceled ? 'Installation canceled'
          : remove ? (result.ok ? 'Lumen removed.' : 'Uninstall failed')
          : result.ok ? 'Lumen is ready.' : 'Installation failed',
        removed: remove && result.ok,
        message: result.message,
      });
      void refreshAll();
    } catch (err) {
      showDoneScreen({
        kind: 'err',
        title: remove ? 'Uninstall failed' : 'Installation failed',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  $('btnInstall').addEventListener('click', () => void startAction(false));
  $('btnUninstall').addEventListener('click', () => void startAction(true));
  cancel.addEventListener('click', () => {
    cancel.disabled = true;
    $('busyStatus').textContent = 'Canceling and cleaning up…';
    void api.cancel();
  });

  $('btnDoctor').addEventListener('click', async () => {
    if (main.dataset.view === 'busy') return;
    showBusy('Checking', 'Checking installed tools…');
    try {
      const d = await api.doctor();
      const healthy = Boolean(d.compilerVersion && d.onPath);
      showDoneScreen({
        kind: healthy ? 'ok' : 'warn',
        title: 'Toolchain Doctor',
        message: healthy
          ? 'Lumen is installed and on your PATH.'
          : 'Check that Lumen is installed and on your PATH.',
        doctor: d,
      });
    } catch (err) {
      showDoneScreen({ kind: 'err', title: 'Check failed', message: String(err) });
    }
  });

  $('btnDoneBack').addEventListener('click', () => setView('idle'));
  $('btnDoneClose').addEventListener('click', () => api.close());

  $('lnkRepo').addEventListener('click', () =>
    api.openUrl('https://github.com/JamesKnight0001/Lumen'),
  );
  $('lnkReleases').addEventListener('click', () =>
    api.openUrl('https://github.com/JamesKnight0001/Lumen/releases'),
  );

  api.onProgress((u) => {
    if (main.dataset.view !== 'busy' || cancel.disabled) return;
    if (u.status) $('busyStatus').textContent = u.status;
    if (typeof u.progress === 'number') updateProgress(u.progress);
    if (u.downloadedBytes) {
      $('busyBytes').textContent = u.totalBytes
        ? `${formatBytes(u.downloadedBytes)} / ${formatBytes(u.totalBytes)}`
        : `${formatBytes(u.downloadedBytes)} downloaded`;
    }
    $('busySpeed').textContent = formatSpeed(u.speedBps);
    if (u.stages) renderStages(u.stages);
  });

  void refreshAll();
})();
