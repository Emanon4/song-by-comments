// ==UserScript==
// @name         网易云音乐 · 按评论选歌
// @namespace    local.sean.music
// @version      2.1.0
// @description  自动批量查询评论总数，排列与筛选歌手、歌单和专辑页面的曲目，缓存一天。
// @match        https://music.163.com/artist?*
// @match        https://music.163.com/playlist?*
// @match        https://music.163.com/album?*
// @run-at       document-idle
// @grant        none
// @updateURL    none
// @downloadURL  none
// ==/UserScript==

(() => {
  'use strict';
  const kind = location.pathname.slice(1);
  const id = new URLSearchParams(location.search).get('id');
  const valid = (v) => /^\d+$/.test(v);
  if (
    !valid(id) ||
    !['artist', 'playlist', 'album'].includes(kind) ||
    document.querySelector('#nc-toolbar')
  )
    return;
  const el = (tag, parent, text, cls) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    if (parent) parent.append(node);
    return node;
  };
  el(
    'style',
    document.head,
    `
    .nc-card{box-sizing:border-box;width:982px;margin:0 auto;padding:32px 44px 42px;background:white;border:1px solid #ddd;color:#333}
    .nc-card h2{font:500 23px/36px system-ui;margin-bottom:10px}
    .nc-card table{width:100%;table-layout:fixed;border-collapse:collapse}
    .nc-card :is(th,td){height:38px;padding:0 12px;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .nc-card th{color:#666;background:#eee;font-weight:400}
    .nc-card tr:nth-child(even){background:#f7f7f7}
    .nc-card tbody tr:hover{background:#f0f0f0}
    .nc-card td:first-child{color:#999;text-align:center}
    .nc-card td:nth-child(2){font-size:14px}
    .nc-card td:nth-child(n+3){color:#666}
    #nc-toolbar{font:13px/1.4 system-ui;color:#333;border-top:2px solid #c20c0c;padding:10px 4px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    #nc-toolbar button,#nc-toolbar select,.nc-sort{font:inherit;cursor:pointer;border:0;background:transparent;color:#555;padding:5px 10px;border-radius:8px}
    #nc-toolbar button:hover,#nc-toolbar select:hover,.nc-sort:hover{background:#0001}
    #nc-toolbar button[aria-pressed=true],#nc-toolbar select.active{background:#ffeded;color:#ac1414;font-weight:600}
    #nc-toolbar .nc-info{color:#666;margin-left:auto;font-size:12px;font-variant-numeric:tabular-nums}
    #nc-toolbar .nc-run{color:#666}
    .nc-table [data-nc-position]{font-size:0!important}
    .nc-table [data-nc-position]:before{content:attr(data-nc-position);font:12px/1.4 system-ui}
    .nc-sort{padding:3px 5px;white-space:nowrap}
    .nc-table th.nc-col,.nc-table td.nc-col{width:76px;text-align:right;padding:0 10px 0 0;font-variant-numeric:tabular-nums;box-sizing:border-box}
    .nc-table td.nc-col{color:#b50909;font-weight:500}
    .nc-table td.nc-col.nc-muted{color:#888;font-weight:400;font-size:12px}
    .nc-table td.nc-col.nc-error{color:#a2540a;cursor:pointer;text-decoration:underline dotted}
    #nc-toolbar .nc-message{color:#925208;width:100%;padding:3px 0}
    .nc-table tr.nc-hide{display:none!important}
    .nc-table.m-table th.w4{width:16%}
    .nc-table.m-table th.w3{width:13%}
    .nc-table.m-table th.w2{width:104px}
  `,
  );
  async function get(url) {
    const res = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(7000) });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (data.code !== 200) throw new Error(String(data.code));
    return data;
  }
  const cacheKey = 'sean.ncm.count.';
  const day = 86400000;
  function cached(key) {
    try {
      const [time, n] = JSON.parse(localStorage.getItem(cacheKey + key) || '[]');
      if (Date.now() - time < day && Number.isSafeInteger(n) && n >= 0) return n;
      localStorage.removeItem(cacheKey + key);
    } catch {
      /* Storage may be disabled. */
    }
    return null;
  }
  function songId(tr) {
    const nativeId = tr.querySelector('[data-res-type="18"][data-res-id]')?.dataset.resId;
    if (valid(nativeId)) return nativeId;
    const link = tr.querySelector('a[href*="/song?"],a[href*="/song/"]');
    if (!link) return null;
    const url = new URL(link.href, location.href);
    const route = url.hash.startsWith('#/song') ? new URL(url.hash.slice(1), url) : url;
    const key = route.searchParams.get('id') || route.pathname.match(/^\/song\/(\d+)/)?.[1];
    return valid(key) ? key : null;
  }
  const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
  const restricted = (err) => ['401', '403', '429', '-460', '-462', '301'].includes(err.message);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function batch(keys) {
    const query = new URLSearchParams({ resourceType: '4', resourceIds: JSON.stringify(keys) });
    const result = await get('/api/resource/commentInfo/list?' + query);
    if (!Array.isArray(result.data)) throw new Error('missing');
    const counts = new Map();
    for (const item of result.data) {
      const key = String(item?.resourceId);
      if (keys.includes(key) && isCount(item.commentCount)) counts.set(key, item.commentCount);
    }
    return counts;
  }
  let active;
  function mount(table, label, previous) {
    const body = table.tBodies[0];
    const rows = Array.from(body.rows, (tr) => ({ tr, key: songId(tr) })).filter(
      (r) => r.tr.cells.length > 1,
    );
    if (!rows.length) return;
    // Preserve original positions when the site appends rows to a sorted table.
    if (previous) {
      const positions = new Map(previous.rows.map((r) => [r.tr, r.index]));
      rows.sort((a, b) => (positions.get(a.tr) ?? Infinity) - (positions.get(b.tr) ?? Infinity));
    }
    rows.forEach((r, index) => {
      r.index = index;
    });
    active?.bar.remove();
    table.querySelectorAll('.nc-col').forEach((c) => c.remove());
    // The signed-in artist template has no header, unlike albums and playlists.
    if (!table.tHead?.rows.length) {
      const head = table.createTHead().insertRow();
      Array.from(rows[0].tr.cells).forEach((cell, i) => {
        const th = el('th', head);
        th.className = [...cell.classList].filter((x) => /^w[0-9-]+$/.test(x)).join(' ');
        el('div', th, ['序号', '歌曲标题', '时长', '专辑'][i] || '', 'wp');
      });
    }
    table.classList.add('nc-table');
    const values = new Map();
    for (const { key } of rows) if (key && !values.has(key)) values.set(key, cached(key));
    const unreadable = rows.filter((r) => !r.key).length;
    const pending = () =>
      [...values.keys()].filter((key) => values.get(key) === null || failures.has(key));
    const failures = new Set();
    let order = previous?.order ?? -1,
      minimum = previous?.minimum ?? 0;
    let running = false,
      pause = false,
      note = '',
      updated = 0,
      target = 0,
      blocked = false;
    const bar = el('div');
    bar.id = 'nc-toolbar';
    bar.dataset.version = '2.1.0';
    const current = (active = {
      table,
      body,
      rows,
      bar,
      get order() {
        return order;
      },
      get minimum() {
        return minimum;
      },
    });
    const live = () => active === current && table.isConnected && body.isConnected;
    table.before(bar);
    bar.setAttribute('aria-label', '按评论选歌');
    const info = el('span', bar, '', 'nc-info');
    const button = (parent, name, action, cls) => {
      const b = el('button', parent, name, cls);
      b.type = 'button';
      b.onclick = action;
      return b;
    };
    const mainSort = button(bar, '评论数 ↓', () => sort.click());
    const reset = button(bar, '原序', () => {
      order = minimum = 0;
      render();
    });
    reset.title = '恢复原序并清除筛选';
    bar.append(info);
    const run = button(
      bar,
      '查询并排序',
      () => {
        if (running) {
          pause = true;
          run.textContent = '正在暂停';
          return;
        }
        if (!order) order = -1;
        const keys = pending();
        scan(keys.length ? keys : [...values.keys()]);
      },
      'nc-run',
    );
    const filter = el('select', bar);
    filter.setAttribute('aria-label', '筛选评论数');
    for (const [v, name] of [
      [0, '全部'],
      [-10, '前 10 首'],
      [-20, '前 20 首'],
      [1000, '1 千以上'],
      [5000, '5 千以上'],
      [10000, '1 万以上'],
      [50000, '5 万以上'],
      [100000, '10 万以上'],
      [1000000, '100 万以上'],
    ]) {
      if (v < 0 && -v >= rows.length && minimum !== v) continue;
      filter.add(new Option(name, String(v)));
    }
    bar.append(run);
    filter.onchange = () => {
      minimum = Number(filter.value);
      if (minimum < 0) order = -1;
      if (minimum && !running && !blocked && pending().length) run.click();
      else render();
    };
    const header = el('th', table.tHead.rows[0], '', 'nc-col');
    const sort = button(
      header,
      '评论数',
      () => {
        order = order === -1 ? 1 : -1;
        if (minimum < 0) minimum = 0;
        if (!running && !blocked && pending().length) scan(pending());
        else render();
      },
      'nc-sort',
    );
    const message = el('div', bar, '', 'nc-message');
    for (const r of rows) {
      r.number = r.tr.querySelector('.num');
      r.cell = el('td', r.tr, '', 'nc-col');
      r.cell.onclick = () => {
        if (!running && failures.has(r.key)) scan([r.key]);
      };
    }
    function render() {
      const sorted = [...rows].sort((a, b) => {
        const x = values.get(a.key) ?? null,
          y = values.get(b.key) ?? null;
        if (order && (x === null || y === null))
          return Number(x === null) - Number(y === null) || a.index - b.index;
        return order * (x - y) || a.index - b.index;
      });
      let known = 0,
        shown = 0;
      sorted.forEach(({ tr, key, cell, index, number }, i) => {
        const n = values.get(key) ?? null;
        if (n !== null) known++;
        const hide =
          minimum < 0 ? n === null || i >= -minimum : minimum > 0 && (n === null || n < minimum);
        tr.classList.toggle('nc-hide', hide);
        if (!hide) shown++;
        if (number) {
          if (order && !hide) number.dataset.ncPosition = String(shown);
          else number.removeAttribute('data-nc-position');
        }
        if (table.closest('.nc-card') && !hide && tr.cells[0].textContent !== String(shown)) {
          tr.cells[0].textContent = String(shown);
          tr.cells[0].title = '原序 ' + (index + 1);
        }
        const failed = failures.has(key);
        const txt =
          n !== null
            ? n.toLocaleString('zh-CN')
            : !key
              ? '缺少 ID'
              : failed
                ? '重试'
                : running
                  ? '查询中'
                  : '待查询';
        cell.classList.toggle('nc-muted', n === null);
        cell.classList.toggle('nc-error', failed);
        cell.title = failed
          ? n === null
            ? '未获取到评论数，点击重试'
            : '上次更新失败，显示旧数据，点击重试'
          : '';

        if (cell.textContent !== txt) cell.textContent = txt;
        if (body.rows[i] !== tr) body.insertBefore(tr, body.rows[i] || null);
      });
      filter.value = String(minimum);
      filter.classList.toggle('active', !!minimum);
      const progress =
        known === rows.length ? '本页 ' + known + ' 首' : '已查 ' + known + '/' + rows.length;
      info.textContent = minimum
        ? '显示 ' + shown + ' / ' + rows.length
        : running && known === rows.length
          ? '刷新 ' + updated + '/' + target
          : progress;
      info.title = label + ' · ' + progress;
      message.textContent = [
        note,
        unreadable ? unreadable + ' 首缺少歌曲 ID' : '',
        failures.size ? failures.size + ' 首未更新，可单击重试' : '',
        minimum && known < rows.length ? '筛选仅包含已查到的歌曲' : '',
      ]
        .filter(Boolean)
        .join(' · ');
      message.hidden = !message.textContent;
      mainSort.textContent = '评论数 ' + (order === -1 ? '↓' : order === 1 ? '↑' : '↕');
      mainSort.setAttribute('aria-pressed', String(!!order));
      reset.setAttribute('aria-pressed', String(!order && !minimum));
      sort.textContent = '评论数 ' + (order === -1 ? '↓' : order === 1 ? '↑' : '↕');
      header.setAttribute('aria-sort', order === -1 ? 'descending' : order === 1 ? 'ascending' : 'none');
      run.disabled = !values.size || (running && pause);
      run.textContent = running
        ? pause
          ? '正在暂停'
          : '暂停'
        : !pending().length
          ? '刷新'
          : failures.size
            ? '补查'
            : '继续';
    }
    function save(key, n) {
      values.set(key, n);
      failures.delete(key);
      updated++;
      try {
        localStorage.setItem(cacheKey + key, JSON.stringify([Date.now(), n]));
      } catch {
        /* in-memory only */
      }
    }
    async function scan(keys) {
      if (running || !keys.length) return;
      running = true;
      pause = false;
      blocked = false;
      note = '';
      updated = 0;
      target = keys.length;
      render();
      let consecutive = 0;
      try {
        for (let offset = 0; offset < keys.length; offset += 50) {
          if (pause || !live()) break;
          const group = keys.slice(offset, offset + 50);
          let result = new Map();
          try {
            result = await batch(group);
          } catch (err) {
            if (restricted(err)) throw err;
          }
          if (!live()) return;
          for (const [key, n] of result) save(key, n);
          render();
          // Only re-query missing IDs. Response order is not guaranteed.
          for (const key of group) {
            if (pause || !live()) break;
            if (result.has(key)) {
              consecutive = 0;
              continue;
            }
            try {
              const { total } = await get(
                '/api/v1/resource/comments/R_SO_4_' + key + '?limit=1&offset=0',
              );
              if (!isCount(total)) throw new Error('missing');
              save(key, total);
              consecutive = 0;
            } catch (err) {
              failures.add(key);
              if (restricted(err) || ++consecutive >= 3) throw err;
            }
            render();
            await wait(320);
          }
          if (!pause && offset + 50 < keys.length) await wait(180);
        }
      } catch (err) {
        blocked = true;
        note = restricted(err) ? '网易云限制了查询，请稍后重试' : '连续查询失败，请检查网络后重试';
      } finally {
        running = false;
        if (!blocked && pause && updated < target) note = '已暂停';
        if (live()) render();
      }
    }
    render();
    scan(pending());
  }

  async function guest(anchor) {
    const card = el('section', null, null, 'nc-card');
    anchor.before(card);
    const title = el('h2', card, '按评论选歌');
    const status = el('p', card, '正在读取公开曲目…');
    if (kind === 'album') {
      status.textContent = '请先登录网易云音乐并刷新本页。曲目显示后，即可按评论数排序。';
      return;
    }
    try {
      const data = await get(kind === 'artist' ? '/api/artist/' + id : '/api/playlist/detail?id=' + id);
      const songs = (data.hotSongs || data.result?.tracks || []).filter((s) => valid(s.id));
      if (!songs.length) throw new Error('empty');
      title.textContent = data.artist?.name || data.result?.name || '按评论选歌';
      status.remove();
      const table = el('table', card);
      const head = table.createTHead().insertRow();
      ['序号', '歌曲', '歌手', '专辑'].forEach((name, i) => {
        el('th', head, name).style.width = ['40px', '34%', '22%', 'auto'][i];
      });
      const body = table.createTBody();
      songs.forEach((song, i) => {
        const tr = body.insertRow();
        tr.insertCell().textContent = i + 1;
        const link = el('a', tr.insertCell(), song.name);
        link.href = '/#/song?id=' + song.id;
        link.target = '_blank';
        link.rel = 'noopener';
        tr.insertCell().textContent = (song.artists || song.ar || []).map((a) => a.name).join(' / ');
        tr.insertCell().textContent = (song.album || song.al)?.name || '';
        for (const cell of tr.cells) cell.title = cell.textContent;
      });
      if (!card.isConnected) return;
      mount(table, kind === 'artist' ? '热门 ' + songs.length + ' 首' : '公开 ' + songs.length + ' 首');
    } catch {
      status.textContent = '暂时无法读取公开曲目，请登录网易云音乐后刷新。';
    }
  }
  function discover() {
    const table = document.querySelector('table.m-table');
    const body = table?.tBodies[0];
    if (body?.rows.length) {
      document.querySelector('.nc-card')?.remove();
      if (
        active?.table === table &&
        active.body === body &&
        active.bar.isConnected &&
        table.querySelector('.nc-sort') &&
        active.rows.length === [...body.rows].filter((tr) => tr.cells.length > 1).length &&
        active.rows.every(
          (r) => r.tr.parentElement === body && r.cell.isConnected && songId(r.tr) === r.key,
        )
      )
        return;
      mount(table, '本页曲目', active?.table === table ? active : null);
      return;
    }
    const empty = document.querySelector('.empty-login');
    if (empty && !document.querySelector('.nc-card')) guest(empty);
  }
  discover();
  let scheduled = false;
  const observer = new MutationObserver((changes) => {
    if (
      scheduled ||
      !changes.some(
        (c) =>
          c.type === 'attributes' ||
          [...c.addedNodes, ...c.removedNodes].some(
            (n) =>
              n.nodeType === 1 &&
              (n.matches('.empty-login,table.m-table,tbody,thead,tr,td,a[href*="/song"]') ||
                n.querySelector('table.m-table,.empty-login,tr')),
          ),
      )
    )
      return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      discover();
    }, 60);
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['href', 'data-res-id'],
  });
})();
