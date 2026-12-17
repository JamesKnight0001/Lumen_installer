export interface VersionLists {
  lumen: string[];
  ext: string[];
}

export interface LocalWorkspaceDetails {
  compiler: boolean;
  lance: boolean;
  ext: boolean;
  llvm: boolean;
}

export interface DoctorReport {
  compilerVersion: string | null;
  lancePresent: boolean;
  llvmPresent: boolean;
  driverReady: boolean;
  cudaReady: boolean;
  onPath: boolean;
  hasCode: boolean;
  binDir: string;
}

export interface LocalProbeResult {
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
  platform?: NodeJS.Platform;
}

export interface ReleaseInfo {
  versions: VersionLists;
  privateOrOffline: boolean;
  hasToken: boolean;
  llvmAvailableRemote: boolean;
}

export interface ProbeResult extends LocalProbeResult {
  versions: VersionLists;
  privateOrOffline: boolean;
  hasToken: boolean;
}

export interface ActionResult {
  ok: boolean;
  canceled?: boolean;
  message: string;
}

export type StageStatus = 'pending' | 'active' | 'done' | 'skipped' | 'error';

export interface InstallStage {
  id: string;
  label: string;
  detail?: string;
  status: StageStatus;
}

export interface ProgressUpdate {
  status: string | null;
  progress: number | null;
  speedBps?: number | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  stages?: InstallStage[];
}

export interface LumenApi {
  minimize(): void;
  close(): void;
  startDrag?(): void;
  probeLocal(): Promise<LocalProbeResult>;
  fetchReleases(): Promise<ReleaseInfo>;
  probe(): Promise<ProbeResult>;
  doctor(): Promise<DoctorReport>;
  openUrl(url: string): void;
  openFolder(target?: string): Promise<boolean>;
  install(tag: string, extTag: string | null, withLlvm: boolean): Promise<ActionResult>;
  cancel(): Promise<void>;
  uninstall(): Promise<ActionResult>;
  onProgress(cb: (u: ProgressUpdate) => void): () => void;
}
