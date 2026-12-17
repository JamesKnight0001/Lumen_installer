"use strict";
(() => {
    const $ = (id) => {
        const el = document.getElementById(id);
        if (!el)
            throw new Error(`Missing element #${id}`);
        return el;
    };
    const LOCAL_TAG = 'local (workspace)';
    let localState = null;
    let releaseStateData = null;
    let chosenLumen = '';
    let chosenExt = '';
    let lastCmd = 'lumen doctor --json';
    const setView = (mode) => {
        $('viewIdle').hidden = mode !== 'idle';
        $('viewBusy').hidden = mode !== 'busy';
        $('viewDone').hidden = mode !== 'done';
    };
    const setHealthPill = (id, state, text) => {
        const el = $(id);
        el.setAttribute('data-state', state);
        const val = el.querySelector('.val');
        if (val)
            val.textContent = text;
    };
    const shortVer = (ver) => {
        if (!ver)
            return 'Missing';
        const m = ver.match(/\d+\.\d+\.\d+(?:-[^\s]+)?/);
        return m ? `v${m[0]}` : ver;
    };
    const formatBytes = (bytes) => {
        if (!bytes || bytes <= 0)
            return '0 MB';
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    };
    const formatSpeed = (bps) => {
        if (!bps || bps <= 0)
            return '';
        return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
    };
    const closeAllMenus = () => {
        document.querySelectorAll('.select.open').forEach((s) => {
            s.classList.remove('open');
            s.setAttribute('aria-expanded', 'false');
        });
    };
    const populateSelect = (wrapId, items, current, onPick) => {
        const wrap = $(wrapId);
        const valEl = wrap.querySelector('.select-val');
        const menu = wrap.querySelector('.select-menu');
        menu.innerHTML = '';
        const active = items.includes(current) ? current : items[0] || '';
        valEl.textContent = active || 'Unavailable';
        items.forEach((item) => {
            const row = document.createElement('div');
            row.className = `select-opt${item === active ? ' active' : ''}`;
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', String(item === active));
            const name = document.createElement('span');
            name.textContent = item;
            row.appendChild(name);
            if (item === LOCAL_TAG) {
                const badge = document.createElement('span');
                badge.className = 'opt-tag';
                badge.textContent = 'DEV';
                row.appendChild(badge);
            }
            row.addEventListener('click', (ev) => {
                ev.stopPropagation();
                valEl.textContent = item;
                menu.querySelectorAll('.select-opt').forEach((o) => o.classList.remove('active'));
                row.classList.add('active');
                closeAllMenus();
                onPick(item);
            });
            menu.appendChild(row);
        });
    };
    const bindSelect = (wrapId) => {
        const wrap = $(wrapId);
        const toggle = () => {
            const wasOpen = wrap.classList.contains('open');
            closeAllMenus();
            if (!wasOpen) {
                wrap.classList.add('open');
                wrap.setAttribute('aria-expanded', 'true');
            }
        };
        wrap.addEventListener('click', (e) => {
            e.stopPropagation();
            toggle();
        });
        wrap.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggle();
            }
            else if (e.key === 'Escape') {
                closeAllMenus();
            }
        });
    };
    const renderStages = (stages) => {
        const list = $('stageList');
        if (!stages || stages.length === 0)
            return;
        list.innerHTML = '';
        for (const s of stages) {
            const li = document.createElement('li');
            li.className = 'stage-item';
            li.setAttribute('data-status', s.status);
            const left = document.createElement('div');
            left.className = 'stage-left';
            const dot = document.createElement('span');
            dot.className = 'stage-dot';
            left.appendChild(dot);
            const lbl = document.createElement('span');
            lbl.textContent = s.label;
            left.appendChild(lbl);
            li.appendChild(left);
            if (s.detail) {
                const det = document.createElement('span');
                det.className = 'stage-detail';
                det.textContent = s.detail;
                li.appendChild(det);
            }
            list.appendChild(li);
        }
    };
    const applyLocalProbe = (p) => {
        localState = p;
        const isWin = !p.platform || p.platform === 'win32';
        setHealthPill('pillCompiler', p.here ? 'ok' : 'miss', p.installedVersion ? shortVer(p.installedVersion) : p.here ? 'Installed' : 'Missing');
        setHealthPill('pillLsp', p.lancePresent ? 'ok' : 'miss', p.lancePresent ? 'Lumenlance' : 'Missing');
        setHealthPill('pillLlvm', p.llvmHere ? 'ok' : 'miss', p.llvmHere ? 'clang + lld' : 'Missing');
        setHealthPill('pillDriver', p.driverReady ? 'ok' : 'miss', p.driverReady ? (isWin ? 'lld-link' : 'ld.lld') : 'Missing');
        setHealthPill('pillCuda', p.cudaReady ? 'ok' : 'warn', p.cudaReady ? (isWin ? 'nvcuda ready' : 'libcuda ready') : 'CPU / No CUDA');
        setHealthPill('pillCode', p.hasCode ? 'ok' : 'miss', p.hasCode ? 'CLI ready' : 'Not on PATH');
        const llvmTitle = document.getElementById('llvmOptTitle');
        const llvmDesc = document.getElementById('llvmOptDesc');
        const footPlat = document.getElementById('footPlatform');
        if (!isWin) {
            if (llvmTitle) {
                const chip = $('chipLlvm');
                llvmTitle.firstChild.textContent = 'Native LLVM Toolchain ';
                if (chip)
                    llvmTitle.appendChild(chip);
            }
            if (llvmDesc) {
                llvmDesc.innerHTML =
                    'Uses system <code>clang</code> (or bundled LLVM) for native ELF &amp; <code>.so</code> builds.';
            }
            if (footPlat) {
                footPlat.textContent = p.platform === 'darwin' ? 'macOS Toolchain' : 'Linux Toolchain';
            }
        }
        $('destPath').textContent = p.binDir;
        $('btnUninstall').hidden = !p.here && !p.llvmHere && !p.lancePresent;
        $('btnInstall').textContent = p.here ? 'Update / Repair Toolchain' : 'Install Lumen';
        const chipLlvm = $('chipLlvm');
        chipLlvm.hidden = !p.llvmHere;
        chipLlvm.className = p.llvmHere ? 'chip ok' : 'chip';
        const chkLlvm = $('chkLlvm');
        // Default ON if LLVM is missing, OFF if already installed (user can still toggle ON to repair)
        chkLlvm.checked = !p.llvmHere;
        const chkExt = $('chkExt');
        chkExt.checked = p.hasCode;
        $('extPickerWrap').hidden = !chkExt.checked;
        const pill = $('sourcePill');
        if (p.localWorkspace) {
            pill.hidden = false;
            pill.className = 'source-pill';
            pill.textContent = 'LOCAL DEV';
            if (!chosenLumen)
                chosenLumen = LOCAL_TAG;
            if (!chosenExt && p.localDetails.ext)
                chosenExt = LOCAL_TAG;
            populateSelect('selLumen', [LOCAL_TAG, 'latest'], chosenLumen, (v) => {
                chosenLumen = v;
                updateActionAvailability();
            });
            populateSelect('selExt', [LOCAL_TAG, 'latest'], chosenExt || LOCAL_TAG, (v) => {
                chosenExt = v;
            });
        }
    };
    const applyReleaseInfo = (r) => {
        releaseStateData = r;
        const notice = $('envNotice');
        const noticeText = $('envNoticeText');
        const pill = $('sourcePill');
        if (r.privateOrOffline && !r.hasToken) {
            $('releaseState').textContent = localState?.localWorkspace
                ? 'Private / offline fallback -> Workspace'
                : 'GitHub repos private or offline';
            notice.hidden = false;
            noticeText.textContent = localState?.localWorkspace
                ? 'GitHub repos are private. Using local workspace builds automatically.'
                : 'GitHub repos are currently private (or offline). Select local workspace or retry once public.';
            if (!localState?.localWorkspace) {
                pill.hidden = false;
                pill.className = 'source-pill warn';
                pill.textContent = 'PRIVATE';
            }
        }
        else {
            $('releaseState').textContent = `${r.versions.lumen.length} source(s) available`;
            notice.hidden = true;
        }
        if (!r.versions.lumen.includes(chosenLumen)) {
            chosenLumen = r.versions.lumen[0] || LOCAL_TAG;
        }
        if (!r.versions.ext.includes(chosenExt)) {
            chosenExt = r.versions.ext[0] || 'latest';
        }
        populateSelect('selLumen', r.versions.lumen, chosenLumen, (v) => {
            chosenLumen = v;
            updateActionAvailability();
        });
        populateSelect('selExt', r.versions.ext, chosenExt, (v) => {
            chosenExt = v;
        });
        updateActionAvailability();
    };
    const updateActionAvailability = () => {
        const canInstall = Boolean(chosenLumen);
        $('btnInstall').disabled = !canInstall;
    };
    const refreshAll = async () => {
        $('releaseState').textContent = 'Checking GitHub...';
        const localPromise = window.lumen.probeLocal().then(applyLocalProbe);
        const remotePromise = window.lumen.fetchReleases().then(applyReleaseInfo);
        await Promise.allSettled([localPromise, remotePromise]);
    };
    const showDoneScreen = (opts) => {
        const icon = $('doneIcon');
        icon.setAttribute('data-kind', opts.kind);
        if (opts.kind === 'ok') {
            icon.innerHTML =
                '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7" /></svg>';
        }
        else if (opts.kind === 'warn') {
            icon.innerHTML =
                '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 8v5" /><circle cx="12" cy="16.5" r="0.8" fill="currentColor" /></svg>';
        }
        else {
            icon.innerHTML =
                '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>';
        }
        $('doneTitle').textContent = opts.title;
        $('doneMsg').textContent = opts.message;
        const matrix = $('doctorMatrix');
        if (opts.doctor) {
            matrix.hidden = false;
            const isWin = !localState?.platform || localState.platform === 'win32';
            const rows = [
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
                matrix.appendChild(r);
            }
        }
        else {
            matrix.hidden = true;
        }
        lastCmd = opts.cmd || 'lumen doctor --json';
        $('cmdText').textContent = lastCmd;
        setView('done');
    };
    // Wire controls
    const titlebar = document.querySelector('.titlebar');
    if (titlebar) {
        titlebar.addEventListener('mousedown', (e) => {
            const me = e;
            if (me.button !== 0)
                return;
            const target = me.target;
            if (target && target.closest('button, .win-controls, input, select'))
                return;
            window.lumen.startDrag?.();
        });
    }
    $('btnMin').addEventListener('click', () => window.lumen.minimize());
    $('btnClose').addEventListener('click', () => window.lumen.close());
    $('btnRefresh').addEventListener('click', () => {
        void refreshAll();
    });
    bindSelect('selLumen');
    bindSelect('selExt');
    document.addEventListener('click', closeAllMenus);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape')
            closeAllMenus();
    });
    $('chkExt').addEventListener('change', (e) => {
        const checked = e.target.checked;
        $('extPickerWrap').hidden = !checked;
    });
    $('btnOpenFolderIdle').addEventListener('click', () => {
        void window.lumen.openFolder(localState?.binDir);
    });
    $('btnDoneFolder').addEventListener('click', () => {
        void window.lumen.openFolder(localState?.binDir);
    });
    $('btnCopyCmd').addEventListener('click', async () => {
        const btn = $('btnCopyCmd');
        try {
            await navigator.clipboard.writeText(lastCmd);
            btn.textContent = 'Copied!';
            setTimeout(() => {
                btn.textContent = 'Copy';
            }, 1500);
        }
        catch {
            btn.textContent = 'Select';
        }
    });
    $('btnInstall').addEventListener('click', async () => {
        $('btnCancel').removeAttribute('disabled');
        const tag = chosenLumen || LOCAL_TAG;
        const extEnabled = $('chkExt').checked;
        const extTag = extEnabled ? chosenExt || releaseStateData?.versions.ext[0] || 'latest' : null;
        const withLlvm = $('chkLlvm').checked;
        $('busyStatus').textContent = 'Starting installation...';
        $('busyPct').textContent = '0%';
        $('progressFill').style.width = '0%';
        $('busyBytes').textContent = 'Initializing...';
        $('busySpeed').textContent = '';
        $('stageList').innerHTML = '';
        setView('busy');
        const res = await window.lumen.install(tag, extTag, withLlvm);
        await refreshAll();
        if (res.canceled) {
            showDoneScreen({
                kind: 'warn',
                title: 'Installation Cancelled',
                message: res.message,
            });
        }
        else if (res.ok) {
            showDoneScreen({
                kind: 'ok',
                title: 'Lumen Toolchain Ready',
                message: res.message,
                cmd: 'lumen doctor --json',
            });
        }
        else {
            showDoneScreen({
                kind: 'err',
                title: 'Installation Issue',
                message: res.message,
                cmd: 'lumen doctor --json',
            });
        }
    });
    $('btnCancel').addEventListener('click', () => {
        $('btnCancel').setAttribute('disabled', 'true');
        $('busyStatus').textContent = 'Cancelling & cleaning temporary files...';
        void window.lumen.cancel();
    });
    $('btnDoctor').addEventListener('click', async () => {
        const d = await window.lumen.doctor();
        const healthy = Boolean(d.compilerVersion && d.onPath);
        showDoneScreen({
            kind: healthy ? 'ok' : 'warn',
            title: healthy ? 'Toolchain Doctor: Healthy' : 'Toolchain Doctor: Attention Needed',
            message: healthy
                ? `Lumen CLI and environment checks completed (${d.binDir}).`
                : 'Some optional or core toolchain components are not currently active.',
            cmd: 'lumen doctor --json',
            doctor: d,
        });
    });
    $('btnUninstall').addEventListener('click', async () => {
        $('busyStatus').textContent = 'Uninstalling Lumen...';
        $('busyPct').textContent = '25%';
        $('progressFill').style.width = '25%';
        $('stageList').innerHTML = '';
        setView('busy');
        const res = await window.lumen.uninstall();
        await refreshAll();
        showDoneScreen({
            kind: res.ok ? 'ok' : 'err',
            title: res.ok ? 'Uninstalled' : 'Uninstall Failed',
            message: res.message,
            cmd: 'echo Removed Lumen toolchain',
        });
    });
    $('btnDoneBack').addEventListener('click', () => {
        $('btnCancel').removeAttribute('disabled');
        setView('idle');
    });
    $('btnDoneClose').addEventListener('click', () => window.lumen.close());
    $('lnkRepo').addEventListener('click', () => window.lumen.openUrl('https://github.com/JamesKnight0001/Lumen'));
    $('lnkReleases').addEventListener('click', () => window.lumen.openUrl('https://github.com/JamesKnight0001/Lumen/releases'));
    window.lumen.onProgress((u) => {
        if (u.status)
            $('busyStatus').textContent = u.status;
        if (typeof u.progress === 'number') {
            const pct = Math.min(100, Math.max(0, Math.round(u.progress)));
            $('busyPct').textContent = `${pct}%`;
            $('progressFill').style.width = `${pct}%`;
            const track = document.querySelector('.progress-track');
            if (track)
                track.setAttribute('aria-valuenow', String(pct));
        }
        if (u.downloadedBytes) {
            $('busyBytes').textContent = u.totalBytes
                ? `${formatBytes(u.downloadedBytes)} / ${formatBytes(u.totalBytes)}`
                : `${formatBytes(u.downloadedBytes)} downloaded`;
        }
        $('busySpeed').textContent = formatSpeed(u.speedBps);
        if (u.stages)
            renderStages(u.stages);
    });
    // Boot: immediate local probe, parallel background GitHub check
    void refreshAll();
})();
