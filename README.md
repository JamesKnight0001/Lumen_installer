# Lumen Installer

A Tauri desktop installer for the [Lumen](https://github.com/JamesKnight0001/Lumen) programming language. Lumenlance is closed source.

## Desktop setup

Use the release picker above **Install Lumen** to choose a build. Select the optional LLVM toolchain and VS Code extension, then click **Install Lumen**. If Lumen is already installed, the installer offers **Update or repair**. Hover over a component or focus it with Tab to see its status, or open **Toolchain Doctor** for the full report.

The title bar includes theme, animation and refresh controls. Theme and motion preferences persist between sessions. System reduced motion turns animations off automatically. The logo, Inter and JetBrains Mono fonts, and animated moonlit wolf scene ship with the UI and work offline. The illustration sits beside the options in wide windows and moves into the setup banner below 800 pixels.

On Windows, setup downloads `lumen.exe` and the `lumenlance.exe` language server, drops them in
`%LOCALAPPDATA%\Lumen\bin`, adds that to your user `PATH`, and can optionally
install the VS Code extension.

It can also optionally install the **native compiler** (an LLVM/clang + lld
toolchain) so `lumen build` produces native `.exe` files with no MSYS2 / winget /
scoop prerequisite. That toolchain is packaged as a separate ~80 MB download and
extracted to `%LOCALAPPDATA%\Lumen\llvm`, where the Lumen compiler auto-detects
it.

## Development

Use Node.js, npm, Rust and the Tauri 2 build prerequisites for your platform.

```sh
npm ci
npm run dev
```

Edit the interface in `ui/`. TypeScript compiles `aurora.ts` and `renderer.ts` into a single `renderer.js`. Native commands and installation logic live in `src-tauri/src/`.

### Check the interface

With Playwright and Chromium available locally, run the browser check below. The test uses a simulated Tauri bridge, so it never modifies your toolchain. Set `PREVIEW=1` to save screenshots under `dist/`.

```sh
npm run build:ui
node scripts/check-ui.cjs
```

### Build

```sh
npm run build:exe   # standalone binary
npm run build       # binary and platform bundles
```

On Windows, the executable is `src-tauri/target/release/LumenInstaller.exe`. Bundles go under `src-tauri/target/release/bundle/`.

## What's New in v1.5.0
- **Instant Startup & Split Environment Probe**: Separates local toolchain detection (`probeLocal`) from non-blocking GitHub release discovery (`fetchReleases`), so the UI opens immediately even when repositories are private or offline.
- **Parallel Keep-Alive Streaming & `bsdtar` Extraction**: Downloads compiler, `lumenlance` LSP, VS Code `.vsix`, and LLVM archive concurrently with live `MB/s` telemetry and extracts LLVM via Windows `tar.exe` (`Expand-Archive` fallback), with full cancellation and temp cleanup.
- **Obsidian-Emerald UI & CUDA / LSP Diagnostics**: Upgraded 6-pill live health matrix (`Compiler`, `LSP Server`, `LLVM Native`, `Driver (.sys)`, `CUDA GPU`, `VS Code`), private-repo graceful fallback banner (`local (workspace)`), ordered stage list, and interactive Toolchain Doctor matrix with one-click command copy & folder launch.

## What's New in v1.4.0
- **Live Toolchain Health Pills & Doctor Check**: Shows live detection of the installed Lumen compiler version (`Lumen 0.79.0`), LLVM native backend (`clang` + `ld.lld`), Windows `.sys` kernel driver linker (`lld-link`), and VS Code CLI, plus an interactive **Run Toolchain Doctor** check.
- **Local Workspace & Offline Install Mode (`local (workspace)`)**: Automatically detects sibling developer builds (`Lumen`, `Lumenlance`, `Lumen_lang`, and `lumen-llvm/dist`) and offers one-click local/offline installation alongside GitHub releases.
- **Driver Linker Provisioning**: Ensures `lld-link.exe` is provisioned in `%LOCALAPPDATA%\Lumen\llvm\bin` so `lumen build --kind freestanding --target x86_64-pc-windows-msvc` builds native Windows `.sys` kernel drivers out of the box.
