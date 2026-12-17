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
}

interface ReleaseInfo {
  versions: VersionLists;
  privateOrOffline: boolean;
  hasToken: boolean;
  llvmAvailableRemote: boolean;
}

interface ProbeResult extends LocalProbeResult {
  versions: VersionLists;
  privateOrOffline: boolean;
  hasToken: boolean;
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

interface LumenApi {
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

interface Window {
  lumen: LumenApi;
}
