// ==UserScript==
// @name         按评论选歌 · QQ 音乐、咪咕与 Spotify
// @namespace    local.sean.music
// @version      1.1.2
// @description  在原生曲目表内按单曲评论数排序。Spotify 艺人页使用页面显示的播放量。
// @match        https://y.qq.com/*
// @match        https://music.migu.cn/v5/*
// @match        https://open.spotify.com/*
// @noframes
// @grant        none
// @updateURL    none
// @downloadURL  none
// ==/UserScript==
(() => {
  'use strict';
  const site = { 'y.qq.com': 'qq', 'music.migu.cn': 'mg', 'open.spotify.com': 'sp' }[location.hostname];
  const streams = site === 'sp';
  const one = (node, sel) => node.querySelector(sel);
  const all = (node, sel) => Array.from(node.querySelectorAll(sel));
  const title = (node, sel) => one(node, sel)?.textContent.trim() || '';
  const clean = (s) =>
    String(s || '')
      .normalize('NFKC')
      .replace(/\s/g, '')
      .toLowerCase();
  const digits = (s) => /^\d+$/.test(String(s));
  const count = (n) => (digits(n) && Number.isSafeInteger(+n) ? +n : null);
  const fmt = new Intl.NumberFormat('zh-CN');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cacheKey = (id) => 'song-rank.v1.' + site + '.' + id;
  function cached(id) {
    try {
      const [time, value] = JSON.parse(localStorage.getItem(cacheKey(id)) || '[]');
      if (Date.now() - time < 86400000) return count(value);
      if (time) localStorage.removeItem(cacheKey(id));
    } catch {}
    return null;
  }
  function store(id, value) {
    try {
      localStorage.setItem(cacheKey(id), JSON.stringify([Date.now(), value]));
    } catch {}
  }
  async function read(url, signal, html = false) {
    const r = await fetch(url, {
      credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!r.ok) throw Error(String(r.status));
    return html ? r.text() : r.json();
  }
  const limited = (err) => /^(401|403|429)$/.test(err.message);
  async function getCount(id, signal) {
    if (!digits(id)) return null;
    if (site === 'qq') return (await qqCounts([id], signal)).get(id);
    const d = await read(
      'https://u.musicapp.migu.cn/MIGUM3.0/user/comment/stack/v1.0?resourceId=' +
        id +
        '&resourceType=2&pageSize=1&hotCommentStart=0&platformType=1&commentId=0&queryType=1',
      signal,
    );
    if (d.code !== '000000') throw Error('咪咕查询失败');
    return count(d.data?.commentNums);
  }
  async function qqApi(module, method, param, signal) {
    const q = encodeURIComponent(JSON.stringify({ result: { module, method, param } }));
    const d = await read('https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=' + q, signal);
    if (d.code !== 0 || d.result?.code !== 0) throw Error('QQ');
    return d.result.data;
  }
  async function qqCounts(keys, signal) {
    const request_list = keys.map((biz_id) => ({ biz_type: 1, biz_id }));
    const data = await qqApi(
      'GlobalComment.GlobalCommentReadServer',
      'GetCommentCount',
      { request_list },
      signal,
    );
    const counts = new Map();
    for (const item of data.response_list || []) {
      const id = String(item.biz_id),
        n = count(item.count);
      if (keys.includes(id) && n != null) counts.set(id, n);
    }
    return counts;
  }
  async function qqIds(rows, signal) {
    const lookup = new Map();
    // Page links use MID. The count service accepts a numeric song ID.
    for (const script of document.scripts) {
      if (script.src || !script.textContent.startsWith('window.__USE_SSR__')) continue;
      for (const m of script.textContent.matchAll(
        /"id":(\d+),(?:"isonly":\d+,)?"mid":"([0-9a-zA-Z]+)","mv":/g,
      ))
        lookup.set(m[2], m[1]);
    }
    const missing = [...new Set(rows.map((r) => r.mid).filter((mid) => mid && !lookup.has(mid)))];
    for (let i = 0; i < missing.length; i += 40) {
      const mids = missing.slice(i, i + 40);
      const data = await qqApi(
        'music.trackInfo.UniformRuleCtrl',
        'CgiGetTrackInfo',
        { types: mids.map(() => 0), mids },
        signal,
      );
      for (const t of data.tracks || []) if (digits(t.id)) lookup.set(t.mid, String(t.id));
    }
    for (const r of rows) r.id = lookup.get(r.mid);
  }

  // Match public list metadata to the displayed title and album, never by title alone.
  async function migu(rows, signal) {
    const [view, query] = location.hash.slice(2).split('?');
    const p = new URLSearchParams(query);
    const singer = view === 'singerDetail',
      album = view === 'albumDetail';
    const key = singer ? 'singerId' : album ? 'albumId' : 'playlistId';
    const id = p.get(singer ? 'id' : key);
    if (!digits(id)) return;
    const size = album ? 200 : 50;
    const base =
      'https://app.c.nf.migu.cn/' +
      (singer
        ? 'pc/bmw/singer/song/v1.0'
        : 'MIGUM3.0/resource/' + (album ? 'album' : 'playlist') + '/song/v2.0');
    const songs = [];
    for (let page = 1; page <= Math.ceil(rows.length / size); page++) {
      const d = await read(
        base +
          '?pageNo=' +
          page +
          (singer ? '' : '&pageSize=' + size) +
          '&' +
          key +
          '=' +
          id +
          (singer ? '&type=1' : ''),
        signal,
      );
      if (d.code !== '000000') break;
      const data = d.data;
      const items = singer
        ? data.contents.flatMap((section) =>
            (section.contents || []).map((item) => item.songItem).filter(Boolean),
          )
        : data.songList;
      if (!items?.length) break;
      songs.push(...items);
    }
    rows.forEach((r, i) => {
      const name = clean(r.name),
        album = clean(title(r.node, '.album-name')),
        artist = clean(title(r.node, '.singer'));
      const matches = (s) =>
        s &&
        clean(s.songName) === name &&
        (!album || !s.album || clean(s.album) === album) &&
        (!artist || !s.singerList?.length || s.singerList.some((a) => clean(a.name) === artist));
      const candidates = matches(songs[i]) ? [songs[i]] : songs.filter(matches);
      if (candidates.length === 1) r.id = candidates[0].contentId || candidates[0].songId;
    });
  }
  function discover() {
    let list, anchor, rows;
    if (site === 'qq') {
      list = all(document, '.songlist__list').find(
        (n) => n.offsetWidth && one(n, '.songlist__songname_txt a[href*="/songDetail/"]'),
      );
      if (!list) return;
      anchor = list.closest('.mod_songlist') || list;
      rows = all(list, ':scope > li')
        .map((node) => {
          const a = one(node, '.songlist__songname_txt a[href*="/songDetail/"]');
          const mid = a?.pathname.match(/songDetail\/([a-zA-Z0-9]+)/)?.[1];
          return { node, name: a?.textContent.trim(), mid, slot: one(node, '.songlist__songname') };
        })
        .filter((r) => r.mid);
    } else if (site === 'mg') {
      if (!/^#\/(singerDetail|playlist|albumDetail)\?/.test(location.hash)) return;
      anchor = all(document, '.songs-table').find((e) => e.offsetWidth && one(e, '.el-table__row'));
      list = anchor?.querySelector('.el-table__body tbody');
      if (!list) return;
      rows = all(list, ':scope > .el-table__row').map((node) => ({
        node,
        name: title(node, '.song-name'),
        slot: one(node, '.songs-header'),
      }));
    } else if (streams) {
      if (!/^\/(intl-[^/]+\/)?artist\//.test(location.pathname)) return;
      anchor = one(document, 'main [data-testid="track-list"]');
      list = anchor
        ?.querySelector('[data-testid="tracklist-row"]')
        ?.closest('[role=row]')?.parentElement;
      if (!list) return;
      rows = all(list, ':scope > [role=row]').map((node) => {
        const text = title(node, '[aria-colindex="3"]').replace(/[,，.\s]/g, '');
        return {
          node,
          name: title(node, 'a[href*="/track/"]'),
          id: one(node, 'a[href*="/track/"]')?.pathname,
          value: count(text),
        };
      });
      if (
        !rows.some((r) => r.value != null) ||
        rows.some((r) => getComputedStyle(r.node).position === 'absolute')
      )
        return;
    } else return;
    if (!rows.length) return;
    return { list, anchor, rows, url: location.href };
  }

  const style = document.createElement('style');
  style.textContent = `
    [data-testid="track-list"]>[role="presentation"]:has(>.sr-order>.sr-hidden){height:auto!important;contain:layout!important}
    .sr-order{display:flex!important;flex-direction:column!important}
    .sr-order>.sr-hidden{display:none!important}
    .sr-order>[data-sr-index]{order:var(--sr-rank)!important}
    .songs-table table.el-table__body:has(tbody.sr-order){display:block!important}
    .songs-table table.el-table__body:has(tbody.sr-order)>colgroup{display:none}
    .sr-order [data-sr-number]{font-size:0!important}
    .sr-order [data-sr-number]::before{content:attr(data-sr-number);font:normal 14px/1.3 system-ui;font-variant-numeric:tabular-nums}
    tbody.sr-order>tr{display:grid!important;grid-template-columns:var(--sr-cols);align-items:center}
    tbody.sr-order>tr>td{min-width:0}
    .sr-count{display:inline-flex;align-items:center;gap:4px;flex:none;font:500 12px/20px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;font-variant-numeric:tabular-nums;white-space:nowrap;margin:0 10px;color:var(--sr-ink);pointer-events:none}
    .sr-count::before{content:'';width:13px;height:13px;background:currentColor;opacity:.75;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'%3E%3Cpath d='M4 3h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z' stroke='black' stroke-width='1.65' fill='none' stroke-linejoin='round'/%3E%3C/svg%3E") center/contain no-repeat}
    .sr-count[data-dim]{opacity:.65}
    .sr-order .songlist__songname{display:flex;align-items:center;min-width:0}
    .sr-order .songlist__songname_txt{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .sr-order .songlist__songname>.sr-count{margin-left:auto;padding-left:8px}
    .sr-order .songlist__item:hover .sr-count{visibility:hidden}
    .sr-order .songs-header{min-width:0}
    .sr-order .songs-header>.sr-count{margin-left:auto}
    .el-plus-table>.songs-table:has(tbody.sr-order){height:calc(100% - 52px)!important}
  `;
  document.head.append(style);
  const dark = streams;
  const ink = { qq: '#087952', mg: '#a92e5c', sp: '#1ed760' }[site];
  const metric = streams ? '播放量' : '评论数';
  const toolbarCss = `
    :host{display:block;box-sizing:border-box;color:${dark ? '#f4f4f5' : '#26272b'};--accent:${ink};--muted:${dark ? '#aeafb2' : '#6a6b70'};--shade:${dark ? '#ffffff13' : '#10121a0a'};font:13px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;letter-spacing:0;container-type:inline-size}
    *{box-sizing:border-box}section{height:52px;display:flex;align-items:center;gap:8px;padding:0 4px;position:relative}
    button,select{appearance:none;border:0;background:none;font:inherit;cursor:pointer;color:inherit;height:30px;padding:0 10px;border-radius:8px;transition:background .15s}
    button:hover,select:hover{background:var(--shade)}button:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
    button[aria-pressed=true],select.active{color:var(--accent);background:color-mix(in srgb,var(--accent) 10%,transparent);font-weight:600}
    button:disabled{cursor:default;opacity:.5}button:first-child{display:flex;align-items:center;gap:6px;font-weight:600}
    span{color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
    .gap{margin-left:auto}label{position:relative}label:after{content:'⌄';pointer-events:none;position:absolute;right:9px;top:4px}
    select{padding-right:24px}option{color:#222;background:white}
    .action{display:flex;align-items:center;gap:4px;color:var(--muted)}
    .line{position:absolute;bottom:2px;left:5px;right:5px;height:2px;border-radius:9px;background:var(--shade);overflow:hidden}
    .line i{display:block;height:100%;background:var(--accent);transition:width .18s}
    [hidden]{display:none!important}@container (max-width:520px){section{gap:2px;padding:0}button,select{padding-left:6px;padding-right:6px}select{padding-right:19px}}
    @container (max-width:365px){span{display:none}}
    @media(prefers-reduced-motion:reduce){*{transition:none!important}}
  `;
  function toolbar(anchor) {
    const host = document.createElement('div');
    host.dataset.songRank = site;
    host.dataset.version = '1.1.2';
    const root = host.attachShadow({ mode: 'open' });
    const css = document.createElement('style');
    css.textContent = toolbarCss;
    root.append(css);
    const bar = document.createElement('section');
    bar.setAttribute('aria-label', metric + '排序');
    root.append(bar);
    function add(tag, text, cls) {
      const node = document.createElement(tag);
      if (tag === 'button') node.type = 'button';
      if (cls) node.className = cls;
      node.textContent = text;
      bar.append(node);
      return node;
    }
    const sort = add('button', ''),
      reset = add('button', '原序'),
      stats = add('span', '', 'gap');
    stats.setAttribute('role', 'status');
    const label = add('label', ''),
      filter = document.createElement('select');
    filter.setAttribute('aria-label', '筛选' + metric);
    label.append(filter);
    for (const [key, name] of [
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
      if (streams && (key < 0 || (key > 0 && key < 10000))) continue;
      filter.add(new Option(name, String(key)));
    }
    const action = add('button', '', 'action');
    const line = add('div', '', 'line');
    const fill = document.createElement('i');
    line.append(fill);
    anchor.before(host);
    return { host, sort, reset, stats, filter, action, line, fill };
  }
  function mount({ list, anchor, rows, url }, state) {
    const controller = new AbortController(),
      signal = controller.signal;
    const ui = toolbar(anchor);
    for (const option of [...ui.filter.options]) {
      if (
        Number(option.value) < 0 &&
        -Number(option.value) >= rows.length &&
        option.value !== String(state?.threshold)
      )
        option.remove();
    }
    let dir = state?.dir ?? -1,
      threshold = state?.threshold ?? 0,
      busy = false,
      paused = false,
      notice = '',
      done = 0,
      total = 0;
    ui.filter.value = String(threshold);
    const valid = () => !signal.aborted && list.isConnected && anchor.isConnected && location.href === url;
    const resize = new ResizeObserver(() => {
      if (site === 'mg') {
        const widths = all(anchor, '.el-table__header th:not(.gutter)').map((th) => th.offsetWidth);
        if (widths.length === rows[0].node.cells.length)
          list.style.setProperty('--sr-cols', widths.map((w) => w + 'px').join(' '));
      }
    });
    if (site === 'mg') {
      resize.observe(anchor);
    }
    list.classList.add('sr-order');
    list.style.setProperty('--sr-ink', ink);
    rows.forEach((r, i) => {
      r.index = i;
      r.node.dataset.srIndex = i;
      r.number = one(
        r.node,
        streams
          ? '[aria-colindex="1"] span'
          : site === 'qq'
            ? '.songlist__number'
            : 'td:first-child .div-column-center:nth-child(2)',
      );
      if (streams) return;
      const chip = document.createElement('span');
      chip.className = 'sr-count';
      (r.slot || r.node).append(chip);
      r.chip = chip;
    });
    function paint() {
      const sorted = rows.slice().sort((a, b) => {
        if (!dir) return a.index - b.index;
        if (a.value == null || b.value == null)
          return Number(a.value == null) - Number(b.value == null) || a.index - b.index;
        return dir * (a.value - b.value) || a.index - b.index;
      });
      let known = 0,
        shown = 0;
      sorted.forEach((r, i) => {
        const has = r.value != null;
        if (has) known++;
        const hide =
          threshold < 0 ? !has || i >= -threshold : threshold > 0 && (!has || r.value < threshold);
        if (!hide) shown++;
        r.node.style.setProperty('--sr-rank', String(i));
        r.node.classList.toggle('sr-hidden', hide);
        if (r.number) {
          const position = String(shown).padStart(site === 'mg' ? 2 : 1, '0');
          if (!dir || hide || !digits(r.number.textContent.trim()))
            r.number.removeAttribute('data-sr-number');
          else if (r.number.dataset.srNumber !== position) r.number.dataset.srNumber = position;
        }
        if (!r.chip) return;
        const text = has
          ? fmt.format(r.value)
          : r.failed
            ? '未返回'
            : busy
              ? '…'
              : !r.id
                ? '未匹配'
                : '待查';
        if (text !== r.chip.textContent) r.chip.textContent = text;
        r.chip.toggleAttribute('data-dim', !has || r.failed);
        r.chip.title = r.failed && has ? '刷新失败，显示上次数据' : has ? text + ' 条评论' : text;
      });
      ui.sort.textContent = metric + ' ' + (dir === 1 ? '↑' : dir === -1 ? '↓' : '↕');
      ui.sort.setAttribute('aria-pressed', String(!!dir));
      ui.sort.title = dir === -1 ? '从少到多' : '从多到少';
      ui.reset.setAttribute('aria-pressed', String(!dir && !threshold));
      ui.reset.title = '清除筛选并按页面原序显示';
      ui.filter.classList.toggle('active', !!threshold);
      ui.stats.textContent =
        notice ||
        (threshold
          ? '显示 ' + shown + ' / ' + rows.length
          : known === rows.length
            ? '本页 ' + known + ' 首'
            : known + ' / ' + rows.length + ' 首');
      ui.stats.title =
        known +
        ' 首已取得' +
        metric +
        '，' +
        (rows.length - known) +
        ' 首暂无数据。只统计网页已加载的歌曲。';
      if (threshold && !shown && !busy && !notice) ui.stats.textContent = '暂无符合的歌曲';
      ui.action.hidden = streams;
      if (!busy && !notice && rows.some((r) => r.failed))
        ui.stats.textContent = rows.filter((r) => r.failed).length + ' 首未更新';
      ui.action.textContent = busy
        ? paused
          ? '暂停中'
          : '暂停'
        : paused
          ? '继续'
          : known < rows.length || rows.some((r) => r.failed)
            ? '补查'
            : '刷新';
      ui.action.disabled = busy && paused;
      ui.action.title = busy ? '暂停查询' : ui.action.textContent + metric;
      ui.line.hidden = !busy;
      ui.fill.style.width = (100 * done) / Math.max(1, total) + '%';
    }
    let frame;
    function update() {
      if (!frame)
        frame = setTimeout(() => {
          frame = 0;
          if (valid()) paint();
        }, 90);
    }
    ui.sort.onclick = () => {
      dir = dir === -1 ? 1 : -1;
      if (threshold < 0) {
        threshold = 0;
        ui.filter.value = '0';
      }
      paint();
    };
    ui.reset.onclick = () => {
      dir = threshold = 0;
      ui.filter.value = '0';
      paint();
    };
    ui.filter.onchange = () => {
      threshold = Number(ui.filter.value);
      if (threshold < 0) dir = -1;
      paint();
    };
    ui.action.onclick = () => {
      if (busy) {
        paused = true;
        paint();
        return;
      }
      load(rows.every((r) => r.value != null && !r.failed));
    };
    async function load(force) {
      if (streams) {
        paint();
        return;
      }
      busy = true;
      paused = false;
      notice = '';
      done = 0;
      total = rows.length;
      paint();
      try {
        if (site === 'mg' && rows.some((r) => !r.id)) await migu(rows, signal);
        if (site === 'qq' && rows.some((r) => !r.id)) await qqIds(rows, signal);
        if (!valid()) return;
        const groups = new Map();
        for (const r of rows) {
          if (!digits(r.id)) continue;
          r.value ??= cached(r.id);
          if (!force && r.value != null && !r.failed) continue;
          if (!groups.has(r.id)) groups.set(r.id, []);
          groups.get(r.id).push(r);
        }
        total = groups.size;
        if (site === 'qq') {
          const keys = [...groups.keys()];
          for (let i = 0; i < keys.length && valid() && !paused; i += 40) {
            const counts = await qqCounts(keys.slice(i, i + 40), signal);
            if (!valid()) return;
            for (const [id, n] of counts) {
              store(id, n);
              for (const r of groups.get(id)) {
                r.value = n;
                r.failed = false;
              }
              groups.delete(id);
              done++;
            }
            update();
          }
        }
        const queue = [...groups],
          retry = [];
        let errors = 0;
        paint();
        async function worker() {
          while (valid() && !paused && queue.length) {
            const [id, items] = queue.shift(),
              start = performance.now();
            try {
              const n = await getCount(id, signal);
              if (n == null) throw Error('missing');
              if (!valid()) return;
              store(id, n);
              for (const r of items) {
                r.value = n;
                r.failed = false;
              }
              errors = 0;
            } catch (err) {
              if (!valid()) return;
              for (const r of items) r.failed = true;
              if (limited(err) || ++errors >= 3) {
                paused = true;
                notice = limited(err) ? '请求受限' : '查询中断';
              } else if (err.message !== 'missing' && !items.retried) {
                items.retried = true;
                retry.push([id, items]);
              }
            }
            done++;
            update();
            // Bound the request rate even on fast local connections.
            const delay = 260 - (performance.now() - start);
            if (queue.length && delay > 0) await sleep(delay);
          }
        }
        await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
        if (valid() && !paused && retry.length) {
          queue.push(...retry);
          total += retry.length;
          await sleep(700);
          await worker();
        }
      } catch (err) {
        notice = limited(err) ? '请求受限' : '曲目暂不可用';
      } finally {
        busy = false;
        if (valid()) {
          paint();
        }
      }
    }
    load(false);
    return {
      list,
      url,
      rows,
      ui,
      get state() {
        return { dir, threshold };
      },
      destroy() {
        controller.abort();
        resize.disconnect();
        clearTimeout(frame);
        ui.host.remove();
        list.classList.remove('sr-order');
        for (const k of ['--sr-ink', '--sr-cols']) list.style.removeProperty(k);
        for (const r of rows) {
          r.number?.removeAttribute('data-sr-number');
          r.chip?.remove();
          r.node.classList.remove('sr-hidden');
          delete r.node.dataset.srIndex;
          r.node.style.removeProperty('--sr-rank');
        }
      },
    };
  }

  let current, timer;
  function sync() {
    timer = 0;
    const next = discover();
    const state = current?.url === next?.url ? current?.state : null;
    if (current) {
      if (
        next &&
        current.url === next.url &&
        current.list === next.list &&
        current.ui.host.isConnected &&
        next.rows.length === current.rows.length &&
        next.rows.every((r, i) => {
          const prev = current.rows[i];
          return (
            prev.node === r.node &&
            prev.name === r.name &&
            (streams ? prev.id === r.id : prev.mid === r.mid) &&
            (streams ? prev.value === r.value : prev.chip.isConnected)
          );
        })
      )
        return;
      current.destroy();
      current = null;
    }
    if (next) current = mount(next, state);
  }
  const watch = {
    qq: '.songlist__list,.songlist__item,.songlist__songname_txt,a[href*="/songDetail/"]',
    mg: '.el-table__row, .songs-table, .song-name',
    sp: '[role=row], [data-testid="track-list"], [aria-colindex="3"]',
  }[site];
  function schedule() {
    if (!timer) timer = setTimeout(sync, site==='mg'?240:120);
  }
  const observer = new MutationObserver((changes) => {
    if (timer) return;
    if (current && (!current.list.isConnected || current.url !== location.href)) return schedule();
    for (const c of changes) {
      if (c.target.closest?.('.sr-count')) continue;
      if (
        c.target.matches?.(watch) ||
        [...c.addedNodes, ...c.removedNodes].some(
          (n) => n.nodeType === 1 && (n.matches(watch) || n.querySelector(watch)),
        )
      )
        return schedule();
    }
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['href'],
  });
  window.addEventListener('hashchange', schedule);
  window.addEventListener('popstate', schedule);
  if (window.navigation) window.navigation.addEventListener('navigatesuccess', schedule);
  schedule();
})();
