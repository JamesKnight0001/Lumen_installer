interface VersionLists {
  lumen: string[];
  ext: string[];
}
interface DoctorReport {
  compilerVersion: string | null;
  lancePresent: boolean;
  llvmPresent: boolean;
  driverReady: boolean;
  onPath: boolean;
}
interface ProbeResult {
  here: boolean;
  hasCode: boolean;
  llvmHere: boolean;
  driverReady: boolean;
  installedVersion: string | null;
  localWorkspace: boolean;
  versions: VersionLists;
}
interface ActionResult {
  ok: boolean;
  message: string;
}
interface ProgressUpdate {
  status: string | null;
  progress: number | null;
}
interface LumenApi {
  minimize(): void;
  close(): void;
  probe(): Promise<ProbeResult>;
  doctor(): Promise<DoctorReport>;
  openUrl(url: string): void;
  install(tag: string, extTag: string | null, withLlvm: boolean): Promise<ActionResult>;
  uninstall(): Promise<ActionResult>;
  onProgress(cb: (u: ProgressUpdate) => void): () => void;
}
interface Window {
  lumen: LumenApi;
}
