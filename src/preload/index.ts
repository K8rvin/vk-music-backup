import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  DesktopApi,
  PublicState,
  StartRequest,
  SingleDownloadRequest,
  TrackStatusEvent,
  TrackView,
} from '../shared/contracts';

function subscribe<T>(channel: string, callback: (value: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: DesktopApi = {
  getSnapshot: () => ipcRenderer.invoke('app:snapshot'),
  chooseOutputDirectory: () => ipcRenderer.invoke('dialog:choose-output'),
  login: (profileUrl: string) => ipcRenderer.invoke('auth:login', profileUrl),
  logout: () => ipcRenderer.invoke('auth:logout'),
  start: (request: StartRequest) => ipcRenderer.invoke('download:start', request),
  startSingle: (request: SingleDownloadRequest) => ipcRenderer.invoke('download:single', request),
  pause: () => ipcRenderer.invoke('download:pause'),
  resume: () => ipcRenderer.invoke('download:resume'),
  cancel: () => ipcRenderer.invoke('download:cancel'),
  openOutputDirectory: () => ipcRenderer.invoke('shell:open-output'),
  copyDonationCard: () => ipcRenderer.invoke('app:copy-donation-card'),
  onStateChanged: (callback: (state: PublicState) => void) => subscribe('state:changed', callback),
  onTracksChanged: (callback: (tracks: TrackView[]) => void) => subscribe('tracks:changed', callback),
  onTrackStatus: (callback: (event: TrackStatusEvent) => void) => subscribe('track:status', callback),
};

contextBridge.exposeInMainWorld('vkBackup', api);
