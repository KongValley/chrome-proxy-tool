import { normalizeState } from './defaults.js';

export const STORAGE_KEY = 'proxypilot_state';
export const ERROR_LOG_KEY = 'proxypilot_errors';
const MAX_ERROR_LOG = 30;

export async function loadState() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  return normalizeState(res[STORAGE_KEY]);
}

export async function saveState(state) {
  const normalized = normalizeState(state);
  await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
  return normalized;
}

export async function loadErrors() {
  const res = await chrome.storage.local.get(ERROR_LOG_KEY);
  return Array.isArray(res[ERROR_LOG_KEY]) ? res[ERROR_LOG_KEY] : [];
}

export async function appendError(errorEntry) {
  const current = await loadErrors();
  const next = [
    {
      timestamp: Date.now(),
      error: String(errorEntry?.error ?? 'Unknown proxy error'),
      details: String(errorEntry?.details ?? ''),
      fatal: Boolean(errorEntry?.fatal),
    },
    ...current,
  ].slice(0, MAX_ERROR_LOG);
  await chrome.storage.local.set({ [ERROR_LOG_KEY]: next });
  return next;
}

export async function clearErrors() {
  await chrome.storage.local.set({ [ERROR_LOG_KEY]: [] });
}
