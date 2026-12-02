export type AuthStatus = 'signed-out' | 'signing-in' | 'signed-in' | 'error';

export type OperationStatus =
  | 'idle'
  | 'authenticating'
  | 'scanning'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'error';

export type TrackStatus = 'pending' | 'downloading' | 'done' | 'skipped' | 'error' | 'unavailable';

export interface TrackView {
  key: string;
  artist: string;
  title: string;
  duration: number;
  status: TrackStatus;
}

export interface TrackStatusEvent {
  key: string;
  status: TrackStatus;
  error?: string;
}

export interface DonationPublicConfig {
  enabled: boolean;
  cardNumber: string;
  bank: string;
  recipient: string;
}

export interface PublicState {
  appVersion: string;
  donation: DonationPublicConfig;
  donationNotice: string;
  authStatus: AuthStatus;
  accountId: number | null;
  operation: OperationStatus;
  profileUrl: string;
  outputDir: string;
  message: string;
  totalTracks: number;
  rawTrackRecords: number;
  duplicateTracks: number;
  unavailableTracks: number;
  processedTracks: number;
  downloadedTracks: number;
  skippedTracks: number;
  failedTracks: number;
  currentTrackKey: string | null;
  currentTrackName: string | null;
  currentReceivedBytes: number;
  currentTotalBytes: number;
}

export interface Snapshot {
  state: PublicState;
  tracks: TrackView[];
}

export interface StartRequest {
  profileUrl: string;
  outputDir: string;
}

export interface SingleDownloadRequest extends StartRequest {
  audioUrl: string;
}

export interface DesktopApi {
  getSnapshot(): Promise<Snapshot>;
  chooseOutputDirectory(): Promise<string | null>;
  login(profileUrl: string): Promise<PublicState>;
  logout(): Promise<PublicState>;
  start(request: StartRequest): Promise<PublicState>;
  startSingle(request: SingleDownloadRequest): Promise<PublicState>;
  pause(): Promise<PublicState>;
  resume(): Promise<PublicState>;
  cancel(): Promise<PublicState>;
  openOutputDirectory(): Promise<string | null>;
  copyDonationCard(): Promise<void>;
  onStateChanged(callback: (state: PublicState) => void): () => void;
  onTracksChanged(callback: (tracks: TrackView[]) => void): () => void;
  onTrackStatus(callback: (event: TrackStatusEvent) => void): () => void;
}

export interface DownloadSummary {
  downloaded: number;
  skipped: number;
  failed: number;
  unavailable: number;
}
