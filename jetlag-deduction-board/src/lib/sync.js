import { connectGame } from '../../../shared/sync-client.mjs';

const configured = import.meta.env.VITE_SYNC_URL;
const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const base = (configured || `${protocol}//${window.location.host}/deduction-sync`).replace(/\/+$/, '');

export function syncEnabled() {
  return configured !== 'off';
}

export function connectBoard(roomId, state, pending, onState, onStatus) {
  return connectGame({
    url: syncEnabled() ? `${base}/room/${roomId}` : '',
    state, pending, onState, onStatus,
    rules: { lists: { selectedIds: 'value', clues: 'id' } },
  });
}
