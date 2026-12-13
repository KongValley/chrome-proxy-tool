import { normalizeState } from './defaults.js';

export const STORAGE_KEY = 'proxypilot_state';
export const ERROR_LOG_KEY = 'proxypilot_errors';
const MAX_ERROR_LOG = 30;

export async function loadState() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const state = normalizeState(res[STORAGE_KEY]);
  if (res[STORAGE_KEY] === undefined) await saveState(state);
  return state;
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

let pendingLog = Promise.resolve();

function queueLog(operation) {
  const result = pendingLog.then(operation);
  pendingLog = result.catch(() => {});
  return result;
}

export function appendError(errorEntry) {
  return queueLog(() => writeError(errorEntry));
}

async function writeError(errorEntry) {
  const current = await loadErrors();
  const entry = {
    timestamp: Date.now(),
    error: String(errorEntry?.error ?? 'Unknown proxy error'),
    details: String(errorEntry?.details ?? ''),
    fatal: Boolean(errorEntry?.fatal),
    count: 1,
  };
  const duplicate = current.findIndex(item => entry.timestamp - item.timestamp < 5000 &&
    item.error === entry.error && item.details === entry.details && item.fatal === entry.fatal);
  if (duplicate >= 0) {
    entry.count += current[duplicate].count || 1;
    current.splice(duplicate, 1);
  }
  const next = [entry, ...current].slice(0, MAX_ERROR_LOG);
  await chrome.storage.local.set({ [ERROR_LOG_KEY]: next });
  return next;
}

export function clearErrors() {
  return queueLog(() => chrome.storage.local.set({ [ERROR_LOG_KEY]: [] }));
}
