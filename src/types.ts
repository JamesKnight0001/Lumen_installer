// Shared types for the main <-> renderer IPC contract.
import type { VersionLists } from './install';

export interface ProbeResult {
  here: boolean;
  hasCode: boolean;
  /** Whether the installer can remove itself (installed via NSIS, not dev/unpacked). */
  canCleanup: boolean;
  versions: VersionLists;
}

export interface ActionResult {
  ok: boolean;
  message: string;
}

export interface ProgressUpdate {
  status: string | null;
  progress: number | null;
}

/** The API surface exposed to the renderer via contextBridge (window.lumen). */
export interface LumenApi {
  minimize(): void;
  close(): void;
  probe(): Promise<ProbeResult>;
  openUrl(url: string): void;
  install(tag: string, extTag: string | null, cleanup: boolean): Promise<ActionResult>;
  uninstall(): Promise<ActionResult>;
  onProgress(cb: (u: ProgressUpdate) => void): () => void;
}
