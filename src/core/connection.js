import { appendError } from './storage.js';

const RETRY_DELAYS = [200, 450, 850];
const STATUS_TIMEOUT = 3000;

export class ConnectionError extends Error {}

export async function sendBackgroundMessage(message) {
  let response;
  try {
    response = await chrome.runtime.sendMessage(message);
  } catch (error) {
    if (/receiving end does not exist/i.test(error?.message)) {
      throw new ConnectionError('后台服务未接收请求');
    }
    if (/context invalidated/i.test(error?.message)) {
      throw new Error('插件页面已失效，请重新打开。');
    }
    throw new ConnectionError('与后台服务的连接已中断');
  }
  if (response == null) throw new ConnectionError('后台服务未返回结果');
  if (!response.ok) {
    if (message.type === 'GET_STATUS') throw new Error('后台读取状态失败，请重新连接或重新加载插件。');
    throw new Error(response.error || '请求失败');
  }
  return response;
}

// Only a status read can be replayed safely. A write may already have taken effect.
async function requestStatus(options) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ConnectionError('后台服务响应超时')), STATUS_TIMEOUT);
    });
    return await Promise.race([sendBackgroundMessage({ ...options, type: 'GET_STATUS' }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createStatusReader(source, refresh) {
  const panel = document.getElementById('connectionPanel');
  const message = document.getElementById('connectionMessage');
  const reconnect = document.getElementById('btnReconnect');
  const reload = document.getElementById('btnReloadExtension');
  let generation = 0;
  let retrying = false;

  function showPanel(text, busy) {
    message.textContent = text;
    reconnect.disabled = busy;
    reload.disabled = busy;
    panel.classList.remove('hidden');
  }

  reconnect.addEventListener('click', () => {
    showPanel('正在重新连接后台服务…', true);
    refresh().catch(error => showPanel(error.message, false));
  });

  reload.addEventListener('click', () => {
    showPanel('正在重新加载插件，请稍后重新打开。', true);
    try {
      chrome.runtime.reload();
    } catch {
      showPanel('请打开 chrome://extensions/，重新加载 ProxyPilot。', false);
    }
  });

  return async function readStatus(options) {
    // Storage and navigation events must not restart an ongoing retry sequence.
    if (retrying) return;
    const request = ++generation;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await requestStatus(options);
        if (request !== generation) return;
        retrying = false;
        const state = result.state;
        if (typeof state?.enabled !== 'boolean' || !state.groups || !state.subscriptions || !state.pausedGroups) {
          showPanel('插件页面与后台版本不一致，请重新加载插件。', false);
          return;
        }
        panel.classList.add('hidden');
        return result;
      } catch (error) {
        if (request !== generation) return;
        if (!(error instanceof ConnectionError)) {
          retrying = false;
          showPanel(error.message, false);
          return;
        }
        if (attempt === RETRY_DELAYS.length) {
          // The worker may never have started. Record this from the extension page itself.
          await appendError({
            error: '无法连接后台服务',
            details: `${source} · ${error.message}，已重试 ${attempt} 次`,
          }).catch(console.error);
          retrying = false;
          showPanel(`已重试 ${attempt} 次，仍无法连接后台服务。请重新连接，或重新加载插件后再打开。`, false);
          return;
        }
        showPanel(`后台服务暂时无法连接，正在重试（${attempt + 1}/${RETRY_DELAYS.length}）…`, true);
        retrying = true;
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[attempt]));
      }
    }
  };
}
