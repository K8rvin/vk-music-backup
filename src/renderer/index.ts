import type { DesktopApi, PublicState, TrackStatus, TrackStatusEvent, TrackView } from '../shared/contracts';

declare global {
  interface Window { vkBackup: DesktopApi }
}

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Interface element not found: ${id}`);
  return found as T;
}

const profileInput = element<HTMLInputElement>('profile-url');
const outputInput = element<HTMLInputElement>('output-dir');
const loginButton = element<HTMLButtonElement>('login-button');
const logoutButton = element<HTMLButtonElement>('logout-button');
const chooseOutputButton = element<HTMLButtonElement>('choose-output-button');
const startButton = element<HTMLButtonElement>('start-button');
const startButtonText = element('start-button-text');
const audioUrlInput = element<HTMLInputElement>('audio-url');
const singleButton = element<HTMLButtonElement>('single-button');
const pauseButton = element<HTMLButtonElement>('pause-button');
const resumeButton = element<HTMLButtonElement>('resume-button');
const cancelButton = element<HTMLButtonElement>('cancel-button');
const openOutputButton = element<HTMLButtonElement>('open-output-button');
const authBadge = element('auth-badge');
const message = element('message');
const progress = element<HTMLProgressElement>('overall-progress');
const progressCaption = element('progress-caption');
const progressValue = element('progress-value');
const currentTrack = element('current-track');
const tracksBody = element<HTMLTableSectionElement>('tracks-body');
const tracksEmpty = element('tracks-empty');
const tracksCount = element('tracks-count');
const tracksSubtitle = element('tracks-subtitle');
const trackSearch = element<HTMLInputElement>('track-search');
const trackFilter = element<HTMLSelectElement>('track-filter');
const toast = element('toast');
const aboutButton = element<HTMLButtonElement>('about-button');
const donateButton = element<HTMLButtonElement>('donate-button');
const aboutDialog = element<HTMLDialogElement>('about-dialog');
const donationSection = element('donation-section');
const copyStatus = element('copy-status');

let state: PublicState;
let tracks: TrackView[] = [];
let trackViews = new Map<string, TrackView>();
const rows = new Map<string, HTMLTableRowElement>();
let toastTimer: number | undefined;

const statusLabels: Record<TrackStatus, string> = {
  pending: 'Ожидает',
  downloading: 'Скачивается',
  done: 'Готово',
  skipped: 'Уже было',
  error: 'Ошибка',
  unavailable: 'Недоступно',
};

function renderState(next: PublicState): void {
  state = next;
  element('about-version').textContent = next.appVersion;
  configureAbout(next);
  profileInput.value = next.profileUrl;
  outputInput.value = next.outputDir;
  message.textContent = next.message;
  message.className = `message${next.operation === 'error' ? ' error' : next.operation === 'completed' ? ' complete' : ''}`;

  const active = ['authenticating', 'scanning', 'downloading', 'paused'].includes(next.operation);
  profileInput.disabled = active;
  outputInput.disabled = active;
  loginButton.disabled = active;
  chooseOutputButton.disabled = active;
  startButton.disabled = active;
  singleButton.disabled = active;
  audioUrlInput.disabled = active;
  logoutButton.disabled = active;
  loginButton.textContent = next.authStatus === 'signing-in' ? 'Ожидание входа…' : next.authStatus === 'signed-in' ? 'Проверить вход' : 'Войти через VK';
  logoutButton.classList.toggle('hidden', next.authStatus !== 'signed-in');
  startButtonText.textContent = next.failedTracks > 0 && ['completed', 'error'].includes(next.operation)
    ? 'Повторить ошибки'
    : ['completed', 'cancelled'].includes(next.operation) ? 'Проверить и докачать' : 'Скачать всё';

  pauseButton.classList.toggle('hidden', !['scanning', 'downloading'].includes(next.operation));
  resumeButton.classList.toggle('hidden', next.operation !== 'paused');
  cancelButton.classList.toggle('hidden', !active);

  const badge = {
    'signed-out': ['Не авторизован', 'neutral'],
    'signing-in': ['Вход в VK…', 'progress'],
    'signed-in': [next.accountId ? `Авторизован · ID ${next.accountId}` : 'Авторизован', 'success'],
    error: ['Ошибка входа', 'error'],
  }[next.authStatus];
  authBadge.textContent = badge[0];
  authBadge.className = `badge ${badge[1]}`;

  const captions: Record<PublicState['operation'], string> = {
    idle: 'Ожидание запуска',
    authenticating: 'Проверка авторизации',
    scanning: 'Сканирование коллекции',
    downloading: 'Общий прогресс',
    paused: 'Пауза',
    completed: 'Скачивание завершено',
    cancelled: 'Операция отменена',
    error: 'Операция остановлена',
  };
  progressCaption.textContent = captions[next.operation];
  progressValue.textContent = `${next.processedTracks} / ${next.totalTracks}`;
  if (next.operation === 'scanning' || next.operation === 'authenticating') {
    progress.removeAttribute('value');
  } else {
    progress.value = next.totalTracks ? next.processedTracks / next.totalTracks * 100 : 0;
  }

  currentTrack.textContent = next.currentTrackName
    ? `${next.currentTrackName} · ${formatBytes(next.currentReceivedBytes)}${next.currentTotalBytes ? ` / ${formatBytes(next.currentTotalBytes)}` : ''}`
    : 'Нет активной загрузки';
  currentTrack.title = next.currentTrackName ?? '';

  setText('stat-total', next.totalTracks);
  setText('stat-available', Math.max(0, next.totalTracks - next.unavailableTracks));
  setText('stat-downloaded', next.downloadedTracks);
  setText('stat-skipped', next.skippedTracks);
  setText('stat-unavailable', next.unavailableTracks);
  setText('stat-duplicates', next.duplicateTracks);
  setText('stat-failed', next.failedTracks);
  updateTracksSubtitle();
  openOutputButton.disabled = !next.outputDir;
}

function renderTracks(next: TrackView[]): void {
  tracks = next;
  trackViews = new Map(tracks.map((track) => [track.key, track]));
  rows.clear();
  tracksBody.replaceChildren();
  const fragment = document.createDocumentFragment();
  for (const track of tracks) {
    const row = document.createElement('tr');
    row.dataset.key = track.key;

    const nameCell = document.createElement('td');
    const title = document.createElement('span');
    title.className = 'track-name';
    title.textContent = track.title;
    title.title = track.title;
    const artist = document.createElement('span');
    artist.className = 'track-artist';
    artist.textContent = track.artist;
    artist.title = track.artist;
    nameCell.append(title, artist);

    const durationCell = document.createElement('td');
    durationCell.className = 'duration';
    durationCell.textContent = formatDuration(track.duration);

    const statusCell = document.createElement('td');
    const status = document.createElement('span');
    status.className = `track-status ${track.status}`;
    status.textContent = statusLabels[track.status];
    statusCell.append(status);

    row.append(nameCell, durationCell, statusCell);
    rows.set(track.key, row);
    fragment.append(row);
  }
  tracksBody.append(fragment);
  tracksCount.textContent = String(tracks.length);
  tracksEmpty.classList.toggle('hidden', tracks.length > 0);
  trackSearch.disabled = tracks.length === 0;
  trackFilter.disabled = tracks.length === 0;
  trackSearch.value = '';
  trackFilter.value = 'all';
  filterTracks();
}

function updateTrackStatus(event: TrackStatusEvent): void {
  const track = trackViews.get(event.key);
  if (track) track.status = event.status;
  const row = rows.get(event.key);
  const badge = row?.querySelector('.track-status');
  if (!(badge instanceof HTMLElement)) return;
  badge.className = `track-status ${event.status}`;
  badge.textContent = statusLabels[event.status];
  badge.title = event.error ?? '';
  filterTracks();
}

function filterTracks(): void {
  const query = trackSearch.value.trim().toLocaleLowerCase('ru');
  const filter = trackFilter.value;
  let visible = 0;
  for (const track of tracks) {
    const textMatches = !query || `${track.artist} ${track.title}`.toLocaleLowerCase('ru').includes(query);
    const filterMatches = filter === 'all'
      || filter === 'downloadable' && track.status !== 'unavailable'
      || filter === 'unavailable' && track.status === 'unavailable'
      || filter === 'errors' && track.status === 'error'
      || filter === 'done' && (track.status === 'done' || track.status === 'skipped');
    const matches = textMatches && filterMatches;
    const row = rows.get(track.key);
    if (row) row.hidden = !matches;
    if (matches) visible += 1;
  }
  updateTracksSubtitle(visible);
  tracksEmpty.classList.toggle('hidden', visible > 0);
}

function updateTracksSubtitle(visible?: number): void {
  if (!tracks.length) {
    tracksSubtitle.textContent = 'Список появится после сканирования';
    return;
  }
  const filtered = trackSearch.value.trim() || trackFilter.value !== 'all';
  if (filtered && visible !== undefined) {
    tracksSubtitle.textContent = `Показано ${visible} из ${tracks.length} уникальных записей`;
    return;
  }
  tracksSubtitle.textContent = `Уникальных: ${tracks.length}; повторы: ${state?.duplicateTracks ?? 0}; недоступно: ${state?.unavailableTracks ?? 0}`;
}

function setText(id: string, value: number): void {
  element(id).textContent = String(value);
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const rest = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 Б';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
}

function showError(error: unknown): void {
  const text = error instanceof Error ? error.message : String(error);
  toast.textContent = text.replace(/^Error invoking remote method '[^']+':\s*/i, '').slice(0, 800);
  toast.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.add('hidden'), 8000);
}

function action(callback: () => Promise<unknown>): void {
  void callback().catch(showError);
}

function configureAbout(state: PublicState): void {
  const donation = state.donation;
  donateButton.classList.toggle('hidden', !donation.enabled);
  donationSection.classList.toggle('hidden', !donation.enabled);
  if (donation.enabled) {
    element('donation-card-number').textContent = donation.cardNumber.replace(/\D/g, '').replace(/(.{4})/g, '$1 ').trim();
    element('donation-bank').textContent = `Банк: ${donation.bank}`;
    const recipient = element('donation-recipient');
    recipient.textContent = donation.recipient ? `Получатель: ${donation.recipient}` : '';
    recipient.classList.toggle('hidden', !donation.recipient);
    donationSection.querySelector('p')!.textContent = state.donationNotice;
  }
}

function openAbout(): void {
  copyStatus.textContent = '';
  if (!aboutDialog.open) aboutDialog.showModal();
}

aboutButton.addEventListener('click', openAbout);
donateButton.addEventListener('click', openAbout);
element<HTMLButtonElement>('about-close-icon').addEventListener('click', () => aboutDialog.close());
element<HTMLButtonElement>('about-close-button').addEventListener('click', () => aboutDialog.close());
aboutDialog.addEventListener('click', (event) => {
  if (event.target === aboutDialog) aboutDialog.close();
});
element<HTMLButtonElement>('copy-card-button').addEventListener('click', () => action(async () => {
  await window.vkBackup.copyDonationCard();
  copyStatus.textContent = 'Номер карты скопирован. Проверьте банк и получателя перед переводом.';
}));
loginButton.addEventListener('click', () => action(() => window.vkBackup.login(profileInput.value)));
logoutButton.addEventListener('click', () => action(() => window.vkBackup.logout()));
chooseOutputButton.addEventListener('click', () => action(() => window.vkBackup.chooseOutputDirectory()));
startButton.addEventListener('click', () => action(() => window.vkBackup.start({
  profileUrl: profileInput.value,
  outputDir: outputInput.value,
})));
singleButton.addEventListener('click', () => action(() => window.vkBackup.startSingle({
  profileUrl: profileInput.value,
  outputDir: outputInput.value,
  audioUrl: audioUrlInput.value,
})));
audioUrlInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !singleButton.disabled) singleButton.click();
});
pauseButton.addEventListener('click', () => action(() => window.vkBackup.pause()));
resumeButton.addEventListener('click', () => action(() => window.vkBackup.resume()));
cancelButton.addEventListener('click', () => action(() => window.vkBackup.cancel()));
openOutputButton.addEventListener('click', () => action(() => window.vkBackup.openOutputDirectory()));
trackSearch.addEventListener('input', filterTracks);
trackFilter.addEventListener('change', filterTracks);
profileInput.addEventListener('input', () => {
  if (state) state.profileUrl = profileInput.value;
});
profileInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !loginButton.disabled) loginButton.click();
});

window.vkBackup.onStateChanged(renderState);
window.vkBackup.onTracksChanged(renderTracks);
window.vkBackup.onTrackStatus(updateTrackStatus);
action(async () => {
  const snapshot = await window.vkBackup.getSnapshot();
  renderState(snapshot.state);
  renderTracks(snapshot.tracks);
});
