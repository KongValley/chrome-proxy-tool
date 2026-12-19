import { UNGROUPED_LABEL, normalizeState } from './defaults.js';
import { migrateGroupHistory } from './history.js';

export const STORAGE_KEY = 'proxypilot_state';
export const HISTORY_KEY = 'proxypilot_history';
export const ERROR_LOG_KEY = 'proxypilot_errors';
const MAX_ERROR_LOG = 30;

export async function loadState() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const raw = res[STORAGE_KEY];
  if (Array.isArray(raw?.groups) && raw.groups.includes(UNGROUPED_LABEL)) {
    const history = await loadHistory();
    const state = normalizeState(raw, migrateGroupHistory(raw.groups, history));
    await saveWithHistory(state, history);
    return state;
  }
  const state = normalizeState(raw);
  if (raw === undefined) await saveState(state);
  return state;
}

export async function loadHistory() {
  const data = await chrome.storage.local.get(HISTORY_KEY);
  return Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] : [];
}

export async function saveState(state) {
  const normalized = normalizeState(state);
  await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
  return normalized;
}

export async function saveWithHistory(state, history) {
  const limit = chrome.storage.local.QUOTA_BYTES ?? 10485760;
  const encoder = new TextEncoder();
  const size = value => encoder.encode(JSON.stringify(value)).length + 1;
  let remaining = Math.min(4 * 1024 * 1024, limit - size(state) - 65536);
  const records = [];
  for (let record of history.slice(0, 50)) {
    let bytes = size(record);
    if (bytes > remaining && !records.length) {
      const { id, title, timestamp, detail } = record;
      record = { id, title, timestamp, detail, oversized: true };
      bytes = size(record);
    }
    if (bytes > remaining) break;
    remaining -= bytes;
    records.push(record);
  }
  // Chrome writes both keys together. Trim old records if unrelated local
  // storage (e.g. error logs) leaves less room than the estimated budget.
  while (true) {
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: state, [HISTORY_KEY]: records });
      return records;
    } catch (error) {
      if (!records.length || !/quota/i.test(error.message)) throw error;
      records.length = Math.floor(records.length / 2);
    }
  }
}

export async function loadErrors() {
  const res = await chrome.storage.local.get(ERROR_LOG_KEY);
  return Array.isArray(res[ERROR_LOG_KEY]) ? res[ERROR_LOG_KEY] : [];
}

let pendingLog = Promise.resolve();

function queueLog(operation) {
  // An extension page can now log an outage while the worker is starting up.
  if (globalThis.navigator?.locks) return navigator.locks.request(ERROR_LOG_KEY, operation);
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
