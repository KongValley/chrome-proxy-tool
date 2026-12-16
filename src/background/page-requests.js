import { parseUrlInfo } from '../core/domain.js';
import { canonicalHost } from '../core/hosts.js';
import { routingRules } from '../core/defaults.js';
import { observePath, pathRuleVersion } from '../core/matcher.js';

const MAX_ORIGINS = 256;
const MAX_DOCUMENTS = 160;
const MAX_FRAMES = 256;
const MAX_MATCHES = 32;
const PREFIX = 'pageRequests:';

// Session records contain origins, resource types, status counts and rule positions. Reserve
// space for Chrome's object overhead and the extension's other session data.
const CACHE_BUDGET = 2 * 1024 * 1024;

export function observePageRequests(getState) {
  const session = chrome.storage.session;
  const budget = Math.min(CACHE_BUDGET, (session.QUOTA_BYTES ?? 10485760) / 4);
  const pages = new Map();
  const navigations = new Map();
  const dirty = new Set();
  const removed = new Set();
  let timer;
  let pending = Promise.resolve();
  let loaded = false;

  function touch(page) {
    pages.delete(page.documentId);
    pages.set(page.documentId, page);
  }

  function discard(page) {
    pages.delete(page.documentId);
    dirty.delete(page);
    removed.add(PREFIX + page.documentId);
  }

  async function restore() {
    const records = await session.get(null);
    for (const [key, data] of Object.entries(records)) {
      if (!key.startsWith(PREFIX)) continue;
      if (!data?.documentId || key !== PREFIX + data.documentId) {
        removed.add(key);
        continue;
      }
      pages.set(data.documentId, data);
    }
    loaded = true;
  }

  // Serialize navigation, request and storage events, including on worker wake-up.
  function enqueue(operation, { cleanup = false } = {}) {
    const result = pending.then(async () => {
      if (!cleanup && !(await getState()).enabled) return null;
      if (!loaded) await restore();
      return operation();
    });
    pending = result.catch(console.error);
    return result;
  }

  function scheduleSave(page) {
    if (page) dirty.add(page);
    timer ??= setTimeout(() => enqueue(flush), 150);
  }

  function clearPageRequests() {
    return enqueue(async () => {
      clearTimeout(timer);
      navigations.clear();
      for (const page of pages.values()) discard(page);
      await flush();
    }, { cleanup: true });
  }

  async function flush() {
    timer = null;
    let bytes = 0;
    for (const page of pages.values()) {
      if (dirty.has(page) || !page.bytes) page.bytes = JSON.stringify(page).length * 2 + 128;
      bytes += page.bytes;
    }
    while (bytes > budget || pages.size > MAX_DOCUMENTS) {
      const oldest = pages.values().next().value;
      bytes -= oldest.bytes;
      discard(oldest);
    }
    if (removed.size) {
      await session.remove([...removed]);
      removed.clear();
    }
    while (dirty.size) {
      const updates = Object.fromEntries([...dirty].map(page => [PREFIX + page.documentId, page]));
      try {
        await session.set(updates);
        dirty.clear();
      } catch (error) {
        if (!/quota/i.test(error.message) || pages.size < 2) throw error;
        // Retry with the newer half of the resource cache. Keep proxy session keys.
        const count = Math.floor(pages.size / 2);
        for (let i = 0; i < count; i++) discard(pages.values().next().value);
        await session.remove([...removed]);
        removed.clear();
      }
    }
  }

  function owner(tabId, frameId, documentId) {
    if (!documentId) return null;
    if (frameId === 0) {
      const page = pages.get(documentId);
      return page?.tabId === tabId ? page : null;
    }
    for (const page of pages.values()) {
      if (page.tabId === tabId && page.frames[frameId] === documentId) return page;
    }
    return null;
  }

  function commit({ tabId, frameId, documentId, parentDocumentId, parentFrameId, url }) {
    if (tabId < 0 || !documentId) return;
    if (frameId !== 0) {
      const parent = owner(tabId, parentFrameId, parentDocumentId);
      if (!parent || (!parent.frames[frameId] && Object.keys(parent.frames).length >= MAX_FRAMES)) return;
      parent.frames[frameId] = documentId;
      scheduleSave(parent);
      return;
    }
    const info = parseUrlInfo(url);
    if (!info.manageable) return;
    const existing = pages.get(documentId);
    if (existing) {
      existing.tabId = tabId;
      touch(existing);
      scheduleSave(existing);
      return;
    }
    const page = { tabId, documentId, host: info.host, frames: {}, origins: {} };
    touch(page);
    scheduleSave(page);
  }

  // The worker can start mid-page or after cache eviction. Rebuild only the
  // active frame tree, checking document IDs again before attributing a request.
  async function recoverFrames(tabId) {
    const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
    const root = frames?.find(frame => frame.frameId === 0);
    if (!root) return;
    commit({ ...root, tabId });
    const page = owner(tabId, 0, root.documentId);
    if (!page) return;
    page.frames = {};
    for (const frame of frames.slice(0, MAX_FRAMES)) {
      if (frame.frameId !== 0 && frame.documentId) page.frames[frame.frameId] = frame.documentId;
    }
  }

  async function record(details, finished = false) {
    const { tabId, frameId, documentId, parentFrameId, parentDocumentId, type, url, statusCode, error } = details;
    // A sub-frame navigation belongs to the parent, before the child has an ID.
    const sourceFrame = type === 'sub_frame' ? parentFrameId : frameId;
    const sourceDocument = type === 'sub_frame' ? parentDocumentId : documentId;
    if (!sourceDocument) return;
    let page = owner(tabId, sourceFrame, sourceDocument);
    if (!page && !finished) {
      await recoverFrames(tabId);
      page = owner(tabId, sourceFrame, sourceDocument);
    }
    if (!page) return;
    // Match completions to starts in this document. The session cache survives
    // worker sleep and is cleared when the extension is switched off.
    if (type !== 'main_frame') {
      const { requestId } = details;
      if (finished) {
        if (!page.pending?.[requestId]) return;
        delete page.pending[requestId];
      } else {
        page.pending ??= {};
        page.pending[requestId] = true;
      }
      scheduleSave(page);
      if (error === 'net::ERR_ABORTED') return;
    }
    const { origin, hostname, protocol } = new URL(url);
    const host = canonicalHost(hostname);
    if (!host || /[*,]|^\./.test(hostname)) return;
    const sameHost = host === page.host;
    if (sameHost && !finished) return;
    if (sameHost) page.local ??= { types: [] };
    let entry = sameHost ? page.local : page.origins[origin];
    if (!entry) {
      if (Object.keys(page.origins).length >= MAX_ORIGINS) {
        if (!page.truncated) {
          page.truncated = true;
          scheduleSave(page);
        }
        return;
      }
      entry = page.origins[origin] = { types: [] };
    }
    let changed = false;
    if (finished) {
      entry.finished = (entry.finished || 0) + 1;
      if (error || statusCode >= 400) {
        entry.failed = (entry.failed || 0) + 1;
        entry.lastError = error ? error.replace(/^net::/, '') : `HTTP ${statusCode}`;
        entry.failureTime = details.timeStamp || Date.now();
      }
      changed = true;
    }
    if (!entry.types.includes(type)) {
      entry.types.push(type);
      changed = true;
    }
    if (!sameHost && (protocol === 'http:' || protocol === 'ws:')) {
      const rules = routingRules(await getState());
      const version = pathRuleVersion(rules);
      if (entry.version === undefined) {
        entry.version = version;
        entry.matches = [];
      }
      // Previous requests cannot be replayed after a path pattern edit. Keep
      // them marked as unknown until a fresh document observes all requests.
      const match = entry.version === version ? observePath(rules, url, host) : null;
      if (!entry.matches.includes(match) && !entry.matches.includes(null)) {
        entry.matches.push(entry.matches.length < MAX_MATCHES ? match : null);
        changed = true;
      }
    }
    if (changed) {
      touch(page);
      scheduleSave(page);
    }
  }

  const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
  // Top-level webRequest events often finish before the document is committed
  // and have no documentId. Bind HTTP status at commit, not to the old page.
  chrome.webRequest.onHeadersReceived?.addListener(({ tabId, url, requestId, statusCode }) => {
    if (tabId < 0) return;
    enqueue(() => {
      const navigation = navigations.get(tabId);
      if (navigation?.requestId !== requestId) return;
      navigation.statusCode = statusCode;
      navigation.origin = new URL(url).origin;
    });
  }, { ...filter, types: ['main_frame'] });
  chrome.webNavigation.onCommitted.addListener(details => {
    enqueue(() => {
      const navigation = details.frameId === 0 && navigations.get(details.tabId);
      if (navigation) navigations.delete(details.tabId);
      commit(details);
      if (navigation?.statusCode >= 400 && new URL(details.url).origin === navigation.origin) {
        return record({ ...details, type: 'main_frame', statusCode: navigation.statusCode }, true);
      }
    });
  });
  chrome.webNavigation.onErrorOccurred?.addListener(details => {
    if (details.frameId !== 0 || !details.documentId || details.error === 'net::ERR_ABORTED' ||
        !parseUrlInfo(details.url).manageable) return;
    enqueue(() => {
      const navigation = navigations.get(details.tabId);
      if (!navigation || navigation.origin !== new URL(details.url).origin) return;
      navigations.delete(details.tabId);
      commit(details);
      if (navigation.statusCode >= 400) {
        return record({ ...details, type: 'main_frame', error: null, statusCode: navigation.statusCode }, true);
      }
      return record({ ...details, type: 'main_frame' }, true);
    });
  });
  function observe(details, finished) {
    if (details.tabId < 0) return;
    if (details.type === 'main_frame') {
      enqueue(() => {
        const { tabId, requestId } = details;
        if (!finished) {
          navigations.set(tabId, { requestId, origin: new URL(details.url).origin });
        } else if (details.error === 'net::ERR_ABORTED' && navigations.get(tabId)?.requestId === requestId) {
          navigations.delete(tabId);
        }
      });
      return;
    }
    enqueue(() => record(details, finished));
  }
  chrome.webRequest.onBeforeRequest.addListener(details => observe(details, false), filter);
  chrome.webRequest.onCompleted?.addListener(details => observe(details, true), filter);
  chrome.webRequest.onErrorOccurred?.addListener(details => observe(details, true), filter);
  chrome.tabs.onRemoved.addListener(tabId => {
    enqueue(() => {
      navigations.delete(tabId);
      for (const page of pages.values()) {
        if (page.tabId === tabId) discard(page);
      }
      if (removed.size) scheduleSave();
    });
  });

  async function getPageRequests(tab) {
    const info = parseUrlInfo(tab?.url);
    if (!info.manageable) return null;
    const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
    if (!frame?.documentId) return null;
    return enqueue(() => {
      const page = owner(tab.id, 0, frame.documentId);
      if (!page) return { documentId: frame.documentId, origins: {} };
      if (page.host !== info.host) return null;
      touch(page);
      return page;
    });
  }

  return { getPageRequests, clearPageRequests };
}
