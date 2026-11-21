// Shared types for the main <-> renderer IPC contract.
import type { VersionLists } from './install';

export interface DoctorReport {
  compilerVersion: string | null;
  lancePresent: boolean;
  llvmPresent: boolean;
  driverReady: boolean;
  onPath: boolean;
}

export interface ProbeResult {
  here: boolean;
  hasCode: boolean;
  llvmHere: boolean;
  driverReady: boolean;
  installedVersion: string | null;
  localWorkspace: boolean;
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
  doctor(): Promise<DoctorReport>;
  openUrl(url: string): void;
  install(tag: string, extTag: string | null, withLlvm: boolean): Promise<ActionResult>;
  uninstall(): Promise<ActionResult>;
  onProgress(cb: (u: ProgressUpdate) => void): () => void;
}
