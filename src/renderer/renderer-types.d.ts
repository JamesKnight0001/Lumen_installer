interface VersionLists {
  lumen: string[];
  ext: string[];
}
interface ProbeResult {
  here: boolean;
  hasCode: boolean;
  canCleanup: boolean;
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
  openUrl(url: string): void;
  install(tag: string, extTag: string | null, cleanup: boolean): Promise<ActionResult>;
  uninstall(): Promise<ActionResult>;
  onProgress(cb: (u: ProgressUpdate) => void): () => void;
}
interface Window {
  lumen: LumenApi;
}
