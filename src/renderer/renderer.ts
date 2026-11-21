// Renderer: wires the custom UI to the main process via window.lumen.

const api = window.lumen;
const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

// selected version per dropdown id
const selected: Record<string, string> = { 'sel-lumen': 'latest', 'sel-ext': 'latest' };

// ---- window controls -------------------------------------------------------
$('min-btn').addEventListener('click', () => api.minimize());
$('close-btn').addEventListener('click', () => api.close());
$('close2-btn').addEventListener('click', () => api.close());

// ---- external links --------------------------------------------------------
document.querySelectorAll<HTMLAnchorElement>('.links a').forEach((a) => {
  a.addEventListener('click', () => api.openUrl(a.dataset.url ?? ''));
});

// ---- dropdown
function buildDropdown(sel: HTMLElement): void {
  const items: string[] = JSON.parse(sel.dataset.items || '["latest"]');
  const optsBox = sel.querySelector<HTMLElement>('.options')!;
  const curEl = sel.querySelector<HTMLElement>('.cur')!;
  optsBox.innerHTML = '';
  const current =
    selected[sel.id] && items.includes(selected[sel.id]) ? selected[sel.id] : items[0];
  selected[sel.id] = current;
  curEl.textContent = current;
  items.forEach((v) => {
    const o = document.createElement('div');
    o.className = 'opt' + (v === current ? ' sel' : '');
    o.innerHTML = `<span class="v"></span><span class="check">\u2713</span>`;
    o.querySelector('.v')!.textContent = v;
    o.addEventListener('click', (e) => {
      e.stopPropagation();
      optsBox.querySelectorAll('.opt').forEach((x) => x.classList.remove('sel'));
      o.classList.add('sel');
      curEl.textContent = v;
      selected[sel.id] = v;
      sel.classList.remove('open');
    });
    optsBox.appendChild(o);
  });
}

document.querySelectorAll<HTMLElement>('.select').forEach((sel) => {
  buildDropdown(sel);
  sel.querySelector('.select-btn')!.addEventListener('click', (e) => {
    e.stopPropagation();
    document.querySelectorAll('.select').forEach((s) => {
      if (s !== sel) s.classList.remove('open');
    });
    sel.classList.toggle('open');
  });
});
document.addEventListener('click', () =>
  document.querySelectorAll('.select').forEach((s) => s.classList.remove('open'))
);

// ---- toggle (collapses the ext version field) ------------------------------
const tog = $('tog');
const extField = $('ext-field');
let extEnabled = true;

function syncExt(): void {
  const on = tog.classList.contains('on') && extEnabled;
  if (on) {
    // Expand: clip during the height animation, then release the clip and the
    // fixed max-height so an opened dropdown inside can overflow the field.
    extField.classList.add('animating');
    extField.classList.remove('collapsed');
    extField.style.maxHeight = extField.scrollHeight + 'px';
    const done = () => {
      extField.classList.remove('animating');
      extField.style.maxHeight = 'none';
      extField.removeEventListener('transitionend', done);
    };
    extField.addEventListener('transitionend', done);
  } else {
    // Collapse: clip, fix the start height, then animate to 0 next frame.
    extField.classList.add('animating');
    extField.style.maxHeight = extField.scrollHeight + 'px';
    requestAnimationFrame(() => {
      extField.classList.add('collapsed');
      extField.style.maxHeight = '0px';
    });
  }
}
tog.addEventListener('click', () => {
  if (!extEnabled) return;
  tog.classList.toggle('on');
  syncExt();
});

// ---- native compiler (LLVM) toggle: simple on/off, no version field --------
const togLlvm = $('tog-llvm');
togLlvm.addEventListener('click', () => {
  if (togLlvm.classList.contains('disabled')) return;
  togLlvm.classList.toggle('on');
});

// ---- state machine ---------------------------------------------------------
function show(state: 'idle' | 'busy' | 'done'): void {
  (['idle', 'busy', 'done'] as const).forEach((s) => $('state-' + s).classList.add('hidden'));
  $('state-' + state).classList.remove('hidden');
}

api.onProgress(({ status, progress }) => {
  if (typeof status === 'string') $('busy-msg').textContent = status;
  if (typeof progress === 'number') {
    const pct = Math.round(progress * 100);
    $('fill').style.width = pct + '%';
    $('pct').textContent = pct + '%';
  }
});

function renderDone(ok: boolean, message: string): void {
  const head = $('done-head');
  head.className = 'status-row ' + (ok ? 'good' : 'bad');
  head.querySelector('.ico')!.textContent = ok ? '\u2713' : '\u2715';
  head.querySelector('.label')!.textContent = ok ? 'All done' : 'Something went wrong';
  const list = $('done-details');
  list.innerHTML = '';
  const checkSvg =
    '<svg class="d-ico" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17l-5-5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  message
    .split('\n')
    .filter((l) => l.trim())
    .forEach((line) => {
      const d = document.createElement('div');
      d.className = 'detail';
      const html = line.replace(
        /(run: )?(lumen\b|[A-Za-z]:\\[^\s]+)/g,
        (_m, pre: string | undefined, tok: string) => (pre || '') + `<code>${tok}</code>`
      );
      d.innerHTML = (ok ? checkSvg : '') + '<span>' + html + '</span>';
      list.appendChild(d);
    });
  show('done');
}

function resetProgress(): void {
  $('busy-msg').textContent = 'Starting\u2026';
  $('fill').style.width = '0%';
  $('pct').textContent = '0%';
}

async function runInstall(): Promise<void> {
  show('busy');
  resetProgress();
  const tag = selected['sel-lumen'];
  const extTag = tog.classList.contains('on') && extEnabled ? selected['sel-ext'] : null;
  const withLlvm = togLlvm.classList.contains('on') && !togLlvm.classList.contains('disabled');
  const res: ActionResult = await api.install(tag, extTag, withLlvm);
  renderDone(res.ok, res.message);
}

async function runUninstall(): Promise<void> {
  show('busy');
  resetProgress();
  const res: ActionResult = await api.uninstall();
  renderDone(res.ok, res.message);
}

async function runDoctor(): Promise<void> {
  const doc = await api.doctor();
  const lines = [
    `Compiler: ${doc.compilerVersion ?? 'not installed'}`,
    `Lumenlance LSP server: ${doc.lancePresent ? 'installed' : 'not installed'}`,
    `LLVM + LLD native backend: ${doc.llvmPresent ? 'installed' : 'not installed'}`,
    `Windows .sys driver linker (lld-link): ${doc.driverReady ? 'ready' : 'not installed'}`,
    `User PATH entry: ${doc.onPath ? 'configured' : 'missing'}`,
  ];
  renderDone(Boolean(doc.compilerVersion), lines.join('\n'));
}

function updatePills(env: ProbeResult): void {
  const setPill = (id: string, ok: boolean, label: string) => {
    const el = $(id);
    el.textContent = label;
    el.classList.toggle('ok', ok);
  };
  setPill('pill-compiler', env.here, env.installedVersion || (env.here ? 'Compiler ✓' : 'Compiler'));
  setPill('pill-llvm', env.llvmHere, env.llvmHere ? 'LLVM ✓' : 'LLVM');
  setPill('pill-driver', env.driverReady, env.driverReady ? 'Driver .sys ✓' : 'Driver .sys');
  setPill('pill-code', env.hasCode, env.hasCode ? 'VS Code ✓' : 'VS Code');
}

$('primary-btn').addEventListener('click', runInstall);
$('uninstall-btn').addEventListener('click', runUninstall);
$('doctor-btn').addEventListener('click', runDoctor);

// ---- initial probe ---------------------------------------------------------
(async () => {
  let env: ProbeResult;
  try {
    env = await api.probe();
  } catch {
    env = {
      here: false,
      hasCode: false,
      llvmHere: false,
      driverReady: false,
      installedVersion: null,
      localWorkspace: false,
      versions: { lumen: ['latest'], ext: ['latest'] },
    };
  }

  updatePills(env);

  const selL = $('sel-lumen');
  selL.dataset.items = JSON.stringify(env.versions.lumen.length ? env.versions.lumen : ['latest']);
  buildDropdown(selL);
  const selE = $('sel-ext');
  selE.dataset.items = JSON.stringify(env.versions.ext.length ? env.versions.ext : ['latest']);
  buildDropdown(selE);

  if (env.here) {
    $('fresh-copy').classList.add('hidden');
    $('installed-copy').classList.remove('hidden');
    if (env.installedVersion) {
      $('installed-copy').querySelector('.label')!.textContent = `${env.installedVersion} is installed`;
    }
    $('primary-label').textContent = 'Update Lumen';
    $('uninstall-btn').classList.remove('hidden');
  }

  extEnabled = !!env.hasCode;
  if (!extEnabled) {
    tog.classList.remove('on');
    tog.classList.add('disabled');
    $('ext-text').classList.add('dim');
    $('ext-sub').textContent = "VS Code not detected (the 'code' command isn't on PATH).";
  }

  // Native compiler toggle: if the bundled toolchain is already present, show it
  // as installed (on + relabelled); otherwise default OFF (it's a big download).
  if (env.llvmHere) {
    togLlvm.classList.add('on', 'disabled');
    $('llvm-text').classList.add('dim');
    $('llvm-sub').innerHTML = 'Already installed - <code>lumen build</code> is ready.';
  }

  extField.classList.remove('collapsed');
  if (tog.classList.contains('on') && extEnabled) {
    // Expanded and not animating: no fixed cap, no clip, so the dropdown can
    // overflow the field freely.
    extField.classList.remove('animating');
    extField.style.maxHeight = 'none';
  } else {
    extField.classList.add('collapsed');
    extField.style.maxHeight = '0px';
  }
})();
