# Lumen Installer (v1.5.0)

**LUMENLANCE is closed sourced**

Linux users install the x86-64 compiler archive from the [Lumen releases page](https://github.com/JamesKnight0001/Lumen/releases). That archive includes user-local install and uninstall scripts. This Electron installer and its native backend remain Windows x64 only; the Linux compiler archive is maintained and packaged by the Lumen repository.

A fast, obsidian-emerald desktop installer for the [Lumen](https://github.com/JamesKnight0001/Lumen)
programming language. Electron + TypeScript, fully custom frameless UI.

## What's New in v1.5.0
- **Instant Startup & Split Environment Probe**: Separates local toolchain detection (`probeLocal`) from non-blocking GitHub release discovery (`fetchReleases`), so the UI opens immediately even when repositories are private or offline.
- **Parallel Keep-Alive Streaming & `bsdtar` Extraction**: Downloads compiler, `lumenlance` LSP, VS Code `.vsix`, and LLVM archive concurrently with live `MB/s` telemetry and extracts LLVM via Windows `tar.exe` (`Expand-Archive` fallback), with full cancellation and temp cleanup.
- **Obsidian-Emerald UI & CUDA / LSP Diagnostics**: Upgraded 6-pill live health matrix (`Compiler`, `LSP Server`, `LLVM Native`, `Driver (.sys)`, `CUDA GPU`, `VS Code`), private-repo graceful fallback banner (`local (workspace)`), ordered stage list, and interactive Toolchain Doctor matrix with one-click command copy & folder launch.

## What's New in v1.4.0
- **Live Toolchain Health Pills & Doctor Check**: Shows live detection of the installed Lumen compiler version (`Lumen 0.79.0`), LLVM native backend (`clang` + `ld.lld`), Windows `.sys` kernel driver linker (`lld-link`), and VS Code CLI, plus an interactive **Run Toolchain Doctor** check.
- **Local Workspace & Offline Install Mode (`local (workspace)`)**: Automatically detects sibling developer builds (`Lumen`, `Lumenlance`, `Lumen_lang`, and `lumen-llvm/dist`) and offers one-click local/offline installation alongside GitHub releases.
- **Driver Linker Provisioning**: Ensures `lld-link.exe` is provisioned in `%LOCALAPPDATA%\Lumen\llvm\bin` so `lumen build --kind freestanding --target x86_64-pc-windows-msvc` builds native Windows `.sys` kernel drivers out of the box.

It downloads `lumen.exe` and the `lumenlance.exe` language server, drops them in
`%LOCALAPPDATA%\Lumen\bin`, adds that to your user `PATH`, and can optionally
install the VS Code extension.

It can also optionally install the **native compiler** (an LLVM/clang + lld
toolchain) so `lumen build` produces native `.exe` files with no MSYS2 / winget /
scoop prerequisite. That toolchain is packaged as a separate ~80 MB download and
extracted to `%LOCALAPPDATA%\Lumen\llvm`, where the Lumen compiler auto-detects
it. See [`scripts/README-llvm.md`](scripts/README-llvm.md) for how the bundle is
built and published.

The installer ships as a single **portable** .exe. When launched it extracts
itself into a temporary folder under `%TEMP%`, runs from there, and - when you
close it - that temp folder is **deleted automatically by the portable launcher**
itself. No background scripts, no leftover files, nothing installed. -> To prevent bloat.

## Usage
Use it.

## Requirements

- Node.js 18+ and npm
- Windows x64

## Setup

```bash
npm install
```

## Run (dev)

```bash
npm start        # builds, then launches Electron
```

Or build + run separately:

```bash
npm run build    # tsc -> app/  (+ copies html/css)
npm run watch    # recompile on change
```

## Build the binary

```bash
npm run dist
```

Output: `dist\LumenInstaller.exe` - a single portable executable (~69 MB).
No install step; double-click to run, copy it anywhere.

> Unsigned build: Windows SmartScreen may warn on first run
> ("More info" -> "Run anyway"). Needs a code-signing cert to remove.

## Layout

```
src/
  main.ts            Electron main: window + IPC
  preload.ts         contextBridge API (window.lumen)
  install.ts         download / PATH / VS Code ext logic
  types.ts           shared IPC types
  renderer/
    index.html       UI markup
    styles.css       green theme, responsive
    renderer.ts      UI logic (non-module script)
    renderer-types.d.ts
scripts/copy-assets.js   copies html/css into app/
tsconfig.json            main process build
tsconfig.renderer.json   renderer build (plain browser script)
build/                   icons (icon.ico / icon.png)
```

## Notes
- Made ts to make it be more professional, and hot.
