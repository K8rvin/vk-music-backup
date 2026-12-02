export interface AudioReference {
  ownerId: number;
  id: number;
  actionHash: string;
  urlHash: string;
}

export interface Track extends AudioReference {
  key: string;
  artist: string;
  title: string;
  duration: number;
  sourceUrl: string;
  directUrl: string;
  coverUrl: string | null;
  sourceError?: string;
  unavailableReason?: string;
  streamType?: 'mp3' | 'aac' | 'hls_ts' | 'hls';
}

export interface Playlist {
  ownerId: number;
  id: number;
  title: string;
  artist: string;
  accessHash: string | null;
  trackKeys: string[];
  originalOwnerId?: number;
  originalId?: number;
  recordCount?: number;
  newTrackCount?: number;
  duplicateCount?: number;
  unavailableCount?: number;
  error?: string;
}

export interface ScanIssue {
  trackKey: string;
  artist: string;
  title: string;
  reason: string;
}

export interface ScanStats {
  libraryRecords: number;
  totalRecords: number;
  uniqueRecords: number;
  availableRecords: number;
  unavailableRecords: number;
  duplicateRecords: number;
  playlistsFound: number;
  playlistsFailed: number;
}

export interface ScanResult {
  accountId: number;
  tracks: Track[];
  libraryTrackKeys: string[];
  playlists: Playlist[];
  issues: ScanIssue[];
  stats?: ScanStats;
  skipPlaylists?: boolean;
}

export interface ScanProgress {
  stage: 'library' | 'playlists' | 'playlist' | 'resolving';
  message: string;
  discovered: number;
  resolved: number;
}
