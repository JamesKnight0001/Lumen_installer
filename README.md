# Lumen Installer

A small, modern desktop installer for the [Lumen](https://github.com/JamesKnight0001/Lumen)
programming language. Electron + TypeScript, fully custom frameless UI.

It downloads `lumen.exe`, drops it in `%LOCALAPPDATA%\Lumen\bin`, adds that to your
user `PATH`, and can optionally install the VS Code extension.

After a successful install it can also remove **itself** (the installer app):
the **"Remove this installer when finished"** toggle (the *cleanup* option) is
**on by default**. When on, closing the installer triggers its own NSIS
uninstaller silently, so nothing is left behind. Turn it off to keep the
installer around for later (e.g. to update or uninstall Lumen again). The toggle
is disabled automatically for dev/unpacked runs, where there's no uninstaller to
run. -> To prevent bloat.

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
