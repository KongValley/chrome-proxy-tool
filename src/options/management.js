import { UNGROUPED_LABEL, generateId, validFeedUrl } from '../core/defaults.js';
import { commonGroup, groupMembers } from '../core/config.js';

const $ = id => document.getElementById(id);

export function button(label, action, style = '') {
  const element = document.createElement('button');
  element.className = `btn btn-sm ${style}`;
  element.type = 'button';
  element.textContent = label;
  element.addEventListener('click', action);
  return element;
}

function line(content, className = 'card-sub') {
  const el = document.createElement('div');
  el.className = className;
  el.append(content);
  return el;
}

export function groupOptions(select, groups, first, keepMissing = false) {
  const value = select.options.length ? select.value : first?.value || '';
  select.replaceChildren();
  if (first) select.add(first);
  select.add(new Option(UNGROUPED_LABEL, ''));
  for (const group of groups) select.add(new Option(group, group));
  if (![...select.options].some(option => option.value === value)) {
    if (!keepMissing) return;
    const missing = new Option('分组已删除，请重新选择', value);
    missing.disabled = true;
    select.add(missing);
  }
  select.value = value;
}

function record(container, name, description) {
  const row = document.createElement('div');
  row.className = 'record';
  const info = document.createElement('div');
  info.className = 'record-info';
  info.append(line(name, 'setting-title'), line(description));
  const actions = document.createElement('div');
  actions.className = 'toolbar-right';
  row.append(info, actions);
  container.append(row);
  return { row, info, actions };
}

function summary(counts) {
  return `新增 ${counts.added} · 修改 ${counts.modified} · 移除 ${counts.removed} · 跳过 ${counts.skipped} · 需核对 ${counts.warnings}`;
}

function exportGroup(group, rules) {
  const data = rules.map(({ type, pattern, action, proxyId, enabled, note }) =>
    ({ type, pattern, action, proxyId, enabled, note, group }));
  const blob = new Blob([JSON.stringify({ rules: data }, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `proxypilot-${(group || UNGROUPED_LABEL).replace(/[\\\/:*?"<>|]/g, '_')}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function setupManagement({ persist, send, refresh, notify, viewGroup, bulk }) {
  let editingGroup = null;
  let editingFeed = null;
  let preview = null;
  let checking = null;
  let currentState;

  function resetGroup() {
    editingGroup = null;
    $('groupName').value = '';
    $('groupTitle').textContent = '新建分组';
    $('saveGroup').textContent = '新建分组';
    $('cancelGroup').classList.add('hidden');
    $('ungroupedHint').classList.add('hidden');
  }

  function groupHeading(state, group) {
    const name = group || UNGROUPED_LABEL;
    const heading = document.createElement('button');
    heading.type = 'button';
    heading.className = 'group-rename';
    const label = document.createElement('span');
    label.textContent = name;
    const action = document.createElement('span');
    action.textContent = '重命名';
    heading.append(label, action);
    heading.addEventListener('click', () => {
      if (editingGroup?.group !== group) $('groupName').value = name;
      editingGroup = { group, expected: groupMembers(state, group) };
      $('groupTitle').textContent = '重命名分组';
      $('saveGroup').textContent = '保存';
      $('cancelGroup').classList.remove('hidden');
      $('ungroupedHint').classList.toggle('hidden', group !== '');
      $('groupName').focus();
      $('groupName').select();
    });
    return heading;
  }

  $('cancelGroup').addEventListener('click', resetGroup);
  $('groupForm').addEventListener('submit', async event => {
    event.preventDefault();
    const name = $('groupName').value.trim();
    const draft = editingGroup;
    const change = draft ? { type: 'RENAME_GROUP', ...draft, name } : { type: 'CREATE_GROUP', name };
    $('saveGroup').disabled = true;
    const saved = await persist(change, '分组已保存');
    $('saveGroup').disabled = false;
    if (saved && editingGroup === draft && $('groupName').value.trim() === name) resetGroup();
  });
  $('classifyCommon').addEventListener('click', () => persist({ type: 'CLASSIFY_COMMON' }, '已整理常用网站规则'));

  function renderGroups(state) {
    const container = $('groupList');
    container.replaceChildren();
    $('classifyCommon').classList.toggle('hidden', !state.rules.some(rule => !rule.group && commonGroup(rule.note)));
    const byGroup = new Map([...state.groups, ''].map(name => [name, []]));
    for (const rule of state.rules) byGroup.get(rule.group || '').push(rule);
    for (const [group, rules] of byGroup) {
      const count = rules.filter(rule => rule.enabled).length;
      const paused = state.pausedGroups.includes(group);
      const description = paused ? '分组已暂停' : `已启用 ${count} 条`;
      const { row, info, actions } = record(container, groupHeading(state, group), `${rules.length} 条规则 · ${description}`);
      row.dataset.group = group;
      if (group) {
        const toggle = document.createElement('label');
        toggle.className = 'switch';
        toggle.title = '暂停或恢复整组，保留各条规则的开关';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('aria-label', `启用分组 ${group}`);
        input.checked = !paused;
        input.addEventListener('change', () => persist({ type: 'SET_GROUP_PAUSED', group, paused: !input.checked },
          input.checked ? '已恢复分组' : '分组已暂停，保留各条规则的开关'));
        const slider = document.createElement('span');
        slider.className = 'switch-slider';
        toggle.append(input, slider);
        row.prepend(toggle);
      }
      if (rules.length) {
        const sample = rules.slice(0, 3).map(rule => rule.pattern).join('、');
        info.append(line(sample + (rules.length > 3 ? ' 等' : ''), 'card-sub mono'));
        actions.append(button('查看规则', () => viewGroup(group), 'btn-primary'));
        if (!group || (!paused && count < rules.length)) {
          if (count < rules.length) actions.append(button('全部启用', () => bulk(rules, { enabled: true })));
          if (count) actions.append(button('全部停用', () => bulk(rules, { enabled: false })));
        }
        const route = document.createElement('select');
        route.className = 'select compact';
        route.setAttribute('aria-label', `${group || UNGROUPED_LABEL} · 整组路由`);
        route.add(new Option('整组路由…', ''));
        route.add(new Option('全部直连', 'direct'));
        route.add(new Option('跟随默认代理', 'proxy'));
        for (const proxy of state.proxies) route.add(new Option(`代理 · ${proxy.name}`, `node:${proxy.id}`));
        route.addEventListener('change', () => {
          const value = route.value;
          const label = route.selectedOptions[0].textContent;
          route.value = '';
          if (!value || !confirm(`将本组 ${rules.length} 条规则设为“${label}”？`)) return;
          bulk(rules, { action: value === 'direct' ? 'direct' : 'proxy', proxyId: value.startsWith('node:') ? value.slice(5) : null });
        });
        actions.append(route, button('导出 JSON', () => exportGroup(group, rules)));
      }
      if (group) actions.append(button('解散', async () => {
        const effect = paused ? '成员规则将按各自的开关生效。' : '';
        if (!confirm(`解散“${group}”并将其规则和订阅移至未分组？${effect}`)) return;
        if (await persist({ type: 'DELETE_GROUP', group }, '已解散分组') && group === editingGroup?.group) resetGroup();
      }, 'btn-danger'));
    }
  }

  function updateFeedButton() {
    $('saveFeed').textContent = currentState.enabled && editingFeed?.enabled !== false ? '保存并检查' : '保存修改';
  }

  function resetFeed() {
    editingFeed = null;
    $('feedForm').reset();
    $('feedGroup').value = '';
    $('feedTitle').textContent = '添加订阅';
    updateFeedButton();
    $('cancelFeed').classList.add('hidden');
    $('feedError').classList.add('hidden');
    $('feedAuto').disabled = false;
  }

  function editFeed(feed) {
    editingFeed = feed;
    $('feedName').value = feed.name;
    $('feedUrl').value = feed.url;
    $('feedGroup').value = feed.group;
    $('feedInterval').value = String(feed.interval);
    $('feedAuto').disabled = !feed.interval;
    $('feedAuto').checked = feed.autoApply;
    $('feedTitle').textContent = '编辑订阅';
    updateFeedButton();
    $('cancelFeed').classList.remove('hidden');
    $('feedError').classList.add('hidden');
    $('feedName').focus();
  }

  async function checkFeed(feed) {
    if (checking) return;
    checking = feed.id;
    renderFeeds(currentState);
    try {
      const result = await send({ type: 'CHECK_SUBSCRIPTION', id: feed.id });
      preview = { id: feed.id, version: result.version, items: result.items };
      $('previewTitle').textContent = `更新预览 · ${feed.name}`;
      $('feedSummary').textContent = summary(result.check.counts);
      $('feedChanges').value = result.preview.map(item => [item.label, item.pattern, item.route, item.note,
        item.missing && '节点缺失，使用默认代理', item.warning].filter(Boolean).join(' · ')).join('\n') || '已经是最新规则';
      $('feedChanges').scrollTop = 0;
      $('previewError').textContent = '';
      $('applyFeed').disabled = !result.check.pending;
      $('feedPreview').showModal();
    } catch (error) {
      notify(`检查失败 · ${error.message}`);
    } finally {
      checking = null;
      await refresh().catch(error => notify(error.message));
    }
  }

  $('feedInterval').addEventListener('change', () => {
    $('feedAuto').disabled = $('feedInterval').value === '0';
    if ($('feedAuto').disabled) $('feedAuto').checked = false;
  });
  $('cancelFeed').addEventListener('click', resetFeed);
  $('feedForm').addEventListener('submit', async event => {
    event.preventDefault();
    const feed = {
      id: editingFeed?.id || generateId('feed'), name: $('feedName').value.trim(), url: $('feedUrl').value.trim(),
      group: $('feedGroup').value, interval: Number($('feedInterval').value), autoApply: $('feedAuto').checked,
      enabled: editingFeed?.enabled ?? true,
    };
    if (!validFeedUrl(feed.url) || !feed.name) {
      $('feedError').textContent = '请填写名称和有效的 HTTP 或 HTTPS 地址';
      $('feedError').classList.remove('hidden');
      return;
    }
    $('saveFeed').disabled = true;
    const result = await persist({ type: 'SAVE_SUBSCRIPTION', feed, original: editingFeed }, '订阅已保存');
    $('saveFeed').disabled = false;
    if (!result) return;
    resetFeed();
    if (result.state.enabled && feed.enabled) await checkFeed(feed);
  });
  $('closeFeedPreview').addEventListener('click', () => $('feedPreview').close());
  $('feedPreview').addEventListener('close', () => { preview = null; });
  $('applyFeed').addEventListener('click', async () => {
    if (!preview) return;
    $('applyFeed').disabled = true;
    try {
      const saved = await send({ type: 'APPLY_SUBSCRIPTION', ...preview });
      $('feedPreview').close();
      notify(saved.historyFull ? '订阅已更新，本次更改超出历史容量，无法撤销' : '订阅规则已更新');
      await refresh();
    } catch (error) {
      $('previewError').textContent = error.message;
      $('applyFeed').disabled = false;
    }
  });

  function renderFeeds(state) {
    currentState = state;
    updateFeedButton();
    if (!state.enabled && $('feedPreview').open) $('feedPreview').close();
    groupOptions($('feedGroup'), state.groups, null, true);
    const container = $('feedList');
    container.replaceChildren();
    $('saveFeed').disabled = Boolean(checking);
    if (!state.subscriptions.length) container.append(line('暂无规则订阅', 'empty-state'));
    for (const feed of state.subscriptions) {
      const ruleIds = state.rules.filter(rule => rule.subscriptionId === feed.id).map(rule => rule.id);
      const size = ruleIds.length;
      const frequency = { 0: '手动', 1: '每小时', 24: '每天', 168: '每周' }[feed.interval];
      const mode = feed.interval && feed.autoApply ? '自动应用' : '预览确认';
      const { info, actions } = record(container, feed.name,
        `${size} 条规则 · ${feed.group || UNGROUPED_LABEL} · ${feed.enabled ? frequency : '已暂停'} · ${mode}`);
      info.append(line(feed.url, 'card-sub mono'));
      const check = feed.check;
      if (check) {
        const time = new Date(check.time).toLocaleString();
        const event = check.restored ? '已从历史恢复' : '上次检查';
        info.append(line(`${event} ${time}${check.pending ? ' · 有待确认的更新' : ''}`, check.pending ? 'issue-text' : 'card-sub'));
        if (check.error) info.append(line(`${check.error} · 请核对订阅地址及当前分流方式能否访问该地址`, 'form-error'));
        if (check.counts) info.append(line(summary(check.counts)));
      }
      if (feed.updatedAt) info.append(line(`上次应用 ${new Date(feed.updatedAt).toLocaleString()}`));
      const checkButton = button(checking === feed.id ? '检查中…' : '检查更新', () => checkFeed(feed), 'btn-primary');
      checkButton.disabled = !state.enabled || !feed.enabled || Boolean(checking);
      actions.append(checkButton, button('编辑', () => editFeed(feed)), button(feed.enabled ? '暂停' : '恢复', () =>
        persist({ type: 'SAVE_SUBSCRIPTION', original: feed, feed: { ...feed, enabled: !feed.enabled } }, '订阅已更新')));
      if (feed.excluded.length) actions.append(button(`重置排除项 (${feed.excluded.length})`, () => {
        if (confirm('下次更新将允许重新添加手动删除过的订阅规则。继续吗？')) {
          persist({ type: 'RESET_EXCLUSIONS', id: feed.id }, '已重置排除项');
        }
      }));
      const remove = async removeRules => {
        const detail = removeRules ? `同时删除 ${size} 条订阅规则` : '将规则转为本地规则';
        if (!confirm(`移除“${feed.name}”订阅并${detail}？`)) return;
        const done = await persist({ type: 'DELETE_SUBSCRIPTION', id: feed.id, original: feed, removeRules, ruleIds }, '订阅已移除');
        if (done && editingFeed?.id === feed.id) resetFeed();
      };
      actions.append(button('取消订阅', () => remove(false)));
      if (size) actions.append(button('连同规则删除', () => remove(true), 'btn-danger'));
    }
  }

  $('clearHistory').addEventListener('click', async () => {
    if (!confirm('确定清空全部操作历史？清空后无法撤销这些操作。')) return;
    try {
      await send({ type: 'CLEAR_HISTORY' });
      await refresh();
    } catch (error) { notify(error.message); }
  });

  function renderHistory(history) {
    const container = $('historyList');
    container.replaceChildren();
    $('clearHistory').disabled = !history.length;
    if (!history.length) container.append(line('暂无操作历史', 'empty-state'));
    for (const entry of history) {
      const { info, actions } = record(container, entry.title, new Date(entry.timestamp).toLocaleString());
      if (entry.detail) info.append(line(entry.detail));
      if (entry.oversized) actions.append(line('超出历史容量'));
      else if (entry.expired) actions.append(line('规则已移除，无法撤销'));
      else if (entry.undone) actions.append(line('已撤销'));
      else actions.append(button('撤销', async event => {
        const btn = event.currentTarget;
        btn.disabled = true;
        try {
          await send({ type: 'UNDO', id: entry.id });
          notify('已撤销该操作');
          await refresh();
        } catch (error) {
          notify(error.message);
          btn.disabled = false;
        }
      }));
    }
  }

  return { renderGroups, renderFeeds, renderHistory };
}
