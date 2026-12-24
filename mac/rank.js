(() => {
  'use strict';
  if (location.protocol !== 'orpheus:' || location.pathname !== '/app.html' || self !== top) return false;
  const KEY = '__seanNcmRank';
  const VERSION = '1.3.1';
  if (window[KEY]?.version === VERSION) return VERSION;
  window[KEY]?.dispose();
  const tables = new Map(), counts = new Map(), attempted = new Set(), pending = new Set();
  const storageKey = 'sean.music.comment-count.v1';
  const day = 86400000;
  let timer, persistTimer, menu, busy = false, stopped = false, blockedUntil = 0;
  const health = {client:'', changed:false, api:'pending', layout:'pending', order:'pending'};
  const disabled = new WeakSet();
  let warning, warningTimer;
  const lifetime = new AbortController();
  const listen = (el, name, fn, capture = false) => el.addEventListener(name, fn, {capture, signal:lifetime.signal});
  const idOf = row => String(row?.data?.id ?? '');
  const valid = id => /^[1-9]\d*$/.test(id);
  const value = id => counts.get(id)?.[0];
  const number = n => Number.isSafeInteger(n) && n >= 0;
  const format = n => n < 10000 ? String(n) : (Math.floor(n/1000)/10) + '万';
  const wait = n => new Promise(resolve => setTimeout(resolve, n));

  try {
    for (const [id, n, time] of JSON.parse(localStorage.getItem(storageKey) || '[]')) {
      if (valid(id) && number(n) && Date.now()-time < day) counts.set(id, [n, time]);
    }
  } catch {}
  function persist() {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...counts].slice(-12000).map(([id, pair]) => [id, ...pair])));
    } catch {}
  }
  function remember(id, n) {
    if (!number(n)) return;
    counts.delete(id);
    counts.set(id, [n, Date.now()]);
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persist, 900);
  }
  async function request(path) {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 7500);
    const cancel = () => abort.abort();
    lifetime.signal.addEventListener('abort', cancel);
    try {
      const res = await fetch('https://music.163.com/api/' + path, {credentials:'omit', signal:abort.signal});
      const data = res.ok ? await res.json() : {code:res.status};
      if ([401,403,429,460,462].includes(Math.abs(data.code))) blockedUntil = Date.now()+60000;
      return data.code === 200 ? data : null;
    } catch { return null; }
    finally {
      clearTimeout(timeout);
      lifetime.signal.removeEventListener('abort', cancel);
    }
  }
  function listRequest(ids) {
    return request('resource/commentInfo/list?' +
      new URLSearchParams({resourceType:4,resourceIds:JSON.stringify(ids)}));
  }
  async function startup(client, changed) {
    health.client = client;
    health.changed = changed;
    // A fixed public sample checks connectivity even when the home page has no table.
    const id = '1698603';
    const sample = await listRequest([id]);
    const item = Array.isArray(sample?.data) && sample.data.find(x=>String(x?.resourceId)===id);
    if (number(item?.commentCount)) {
      remember(id,item.commentCount);
      for (const s of tables.values()) if (s.ids.has(id)) s.changed = true;
      health.api='ok';
    } else if (health.api!=='ok') health.api='offline';
    schedule();
    return health.api;
  }
  function needed(id) {
    return [...tables.values()].some(s => s.root.isConnected && s.ids.has(id));
  }
  async function drain() {
    if (busy || stopped) return;
    busy = true;
    while (pending.size && !stopped && Date.now() >= blockedUntil) {
      const ids = [];
      for (const id of pending) {
        pending.delete(id);
        if (!needed(id)) continue;
        attempted.add(id);
        ids.push(id);
        if (ids.length === 50) break;
      }
      if (!ids.length) break;
      const result = await listRequest(ids);
      if (stopped) break;
      const seen = new Set();
      for (const item of Array.isArray(result?.data) ? result.data : []) {
        const id = String(item?.resourceId);
        if (ids.includes(id) && number(item.commentCount)) {
          remember(id, item.commentCount);
          seen.add(id);
        }
      }
      // Retry sparse gaps only. A batch outage must not cause hundreds of requests.
      const gaps = ids.filter(id => !seen.has(id));
      if (gaps.length > 5 && !seen.size) blockedUntil = Date.now()+30000;
      for (const id of gaps.slice(0,5)) {
        if (stopped || Date.now() < blockedUntil || !needed(id)) break;
        await wait(180);
        const single = await request('v1/resource/comments/R_SO_4_'+id+'?limit=1&offset=0');
        if (number(single?.total)) { remember(id, single.total); seen.add(id); }
      }
      health.api = seen.size ? 'ok' : 'offline';
      for (const s of tables.values()) if (ids.some(id => s.ids.has(id))) s.changed = true;
      schedule();
      if (pending.size) await wait(240);
    }
    busy = false;
    if (blockedUntil > Date.now()) {
      setTimeout(schedule, blockedUntil - Date.now() + 50);
    }
    schedule();
  }

  // Both native virtual list implementations expose the same table model.
  // Only attach a comparator to the unsortable index column of this view.
  function model(row) {
    const key = Object.keys(row).find(k => /^__react(InternalInstance|Fiber)/.test(k));
    let api, scope, hasMore = false;
    for (let f = row[key], depth = 0; f && depth < 34; f=f.return, depth++) {
      const p = f.memoizedProps;
      const from = p?.from;
      const resource = from?.resourceIdOfScene || from?.sourceData?.id;
      if (resource && !scope) scope = String(from.scene)+'/'+resource;
      api ||= p?.cells?.[0]?.row?.api;
      hasMore ||= p?.hasMore === true;
      if (!api || !Array.isArray(p?.columns) || typeof api.setSortBy !== 'function') continue;
      for (let h=f.memoizedState; h; h=h.next) {
        const cols = h.memoizedState?.[0];
        if (!Array.isArray(cols) || cols.length !== api.columns.length) continue;
        const index = cols.find(c => c?.id === 'num' && c.canSort !== true && c.index != null);
        if (index && cols.every((c,i) => c.id === api.columns[i].id)) return {api,index,hasMore,scope};
      }
    }
    return api ? {api,hasMore,scope} : null;
  }
  function song(row) {
    try {
      const p = JSON.parse(row.dataset.log).params;
      if (p.s_ctype === 'song' || p.s_songId) return String(p.s_songId || p.s_cid);
    } catch {}
    return '';
  }
  const style = document.createElement('style');
  style.textContent = `
  .tr > .ncr-count {
    flex:0 0 84px!important; min-width:0!important; box-sizing:border-box;
    display:flex!important; align-items:center; justify-content:flex-end!important;
    padding:0 20px 0 0!important; font-size:13px; font-variant-numeric:tabular-nums;
    text-align:right; white-space:nowrap; position:relative;
  }
  .tr > .th.ncr-count {cursor:pointer;user-select:none}
  .tr > .th.ncr-count:hover,.tr > .th.ncr-count:focus-visible,.tr > .ncr-count[data-active] {
    color:var(--ncr-strong)!important;
  }
  .th.ncr-count::after {content:''; font-size:0;position:absolute;right:7px;width:6px;
    height:10px;background:currentColor;opacity:.5;clip-path:polygon(50% 0,100% 40%,0 40%,50% 0,50% 100%,0 60%,100% 60%,50% 100%)}
  .th.ncr-count[data-active]::after {opacity:1;clip-path:polygon(0 34%,100% 34%,50% 73%)}
  .th.ncr-count[data-active="asc"]::after {transform:rotate(180deg)}
  .ncr-menu {position:fixed;z-index:2147483646;width:218px;box-sizing:border-box;
    padding:5px;border-radius:10px;box-shadow:0 6px 30px #0003;border:1px solid #8883;
    font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;user-select:none}
  .ncr-menu button,.ncr-menu small {display:block;box-sizing:border-box;width:100%;text-align:left;
    background:none;border:none;border-radius:6px;font:inherit;color:inherit;padding:7px 10px}
  .ncr-menu button {cursor:pointer}
  .ncr-menu button:hover,.ncr-menu button:focus-visible {background:#8882}
  .ncr-menu small {font-size:12px;opacity:.68}
  .ncr-menu hr {margin:4px 6px;border:none;border-top:1px solid #8883}
  `;
  document.head.append(style);

  function closeMenu() { menu?.remove(); menu = null; }
  function showMenu(s, x, y) {
    closeMenu();
    const box = menu = document.createElement('div');
    box.className = 'ncr-menu';
    box.style.background = getComputedStyle(document.body).backgroundColor;
    box.style.color = s.strong;
    function add(tag, text, fn) {
      const el = document.createElement(tag);
      el.textContent = text;
      if (fn) el.onclick = () => { closeMenu(); fn(); };
      box.append(el);
    }
    add('small', s.progress);
    add('small', (health.changed?'检测到新版 ':'网易云音乐 ')+health.client);
    add('small', (health.api==='ok'?'接口正常':health.api==='pending'?'正在检测':'接口暂不可用')+' · '+
      (!s.index||s.failed?'仅显示评论':s.checked?'排序已验证':s.mode?'正在核对排序':'原生顺序'));
    if (s.index && !s.failed) {
      add('button','评论从多到少',()=>sort(s,'desc'));
      add('button','评论从少到多',()=>sort(s,'asc'));
      add('button','恢复原顺序',()=>sort(s,''));
    }
    add('hr','');
    add('button','刷新本页评论数',()=>{
      s.expand = true;
      for (const id of s.ids) { attempted.delete(id); pending.add(id); }
      schedule();
    });
    document.body.append(box);
    box.style.left = Math.max(8,Math.min(x,innerWidth-box.offsetWidth-8))+'px';
    box.style.top = Math.max(8,Math.min(y,innerHeight-box.offsetHeight-8))+'px';
  }
  function release(s) {
    if (s.index && s.index.sortFn === s.compare && !Object.isFrozen(s.index)) delete s.index.sortFn;
  }
  function notify(text) {
    if (warning?.isConnected || stopped) return;
    warning = document.createElement('div');
    warning.setAttribute('role','status');
    warning.style.cssText='position:fixed;right:24px;bottom:100px;z-index:2147483646;background:#28282eee;color:#fff;border-radius:10px;padding:10px 14px;font:13px -apple-system,sans-serif;pointer-events:none';
    warning.textContent = text;
    document.body.append(warning);
    warningTimer = setTimeout(()=>warning?.remove(),5000);
  }
  function restore(s) {
    clearTimeout(s.testTimer);
    s.testTimer=null;
    release(s);
    const reset = s.mode && s.api?.sortBy?.id==='num';
    s.mode='';
    s.checked=false;
    if (reset) { try { s.api.setSortBy({off:true}); } catch {} }
  }
  function displayOnly(s) {
    s.failed=true;
    restore(s);
    s.index=null;
    health.order='disabled';
    notify('评论排序不可用，已保留原列表');
    schedule();
  }
  function disableTable(root) {
    if (disabled.has(root)) return;
    disabled.add(root);
    const s=tables.get(root);
    if (s) restore(s);
    tables.delete(root);
    root.querySelectorAll('.ncr-count').forEach(el=>el.remove());
    root.style.removeProperty('--ncr-strong');
    closeMenu();
    health.layout='disabled';
    notify('当前列表不兼容，已暂停评论排行');
  }
  function audit(s) {
    if (s.testTimer || s.failed || !s.mode || busy || (pending.size && Date.now()>=blockedUntil)) return;
    s.testTimer=setTimeout(()=>{
      s.testTimer=null;
      if (stopped || !s.root.isConnected || !s.root.offsetWidth || !s.mode || busy || (pending.size && Date.now()>=blockedUntil)) return;
      try {
        const rows = [...s.root.querySelectorAll('.tbody .tr[data-log]')].filter(r=>r.querySelector('.td-title'));
        if (!rows.length) return;
        const api=model(rows[0])?.api;
        if (!api?.rows || !s.head?.isConnected || !s.head.offsetWidth) return disableTable(s.root);
        if (api.sortBy?.id !== 'num') return;
        for (const row of rows) {
          const id=song(row);
          if (!s.ids.has(id)) continue;
          const el=row.querySelector('.td.ncr-count');
          if (!el || !el.offsetWidth || el.dataset.song!==id ||
              (value(id)!=null && el.textContent!==format(value(id)))) return disableTable(s.root);
        }
        health.layout='ok';
        let previous, missing=false;
        for (const row of api.rows) {
          const n=value(idOf(row));
          if (n==null) { missing=true; continue; }
          if (missing || (previous!=null && (s.mode==='desc' ? n>previous : n<previous))) return displayOnly(s);
          previous=n;
        }
        s.checked=previous!=null;
        health.order=s.checked?'ok':'pending';
      } catch { disableTable(s.root); }
    },300);
  }
  function sort(s,mode) {
    if (s.failed) return;
    try { applyOrder(s,mode); } catch { displayOnly(s); }
  }
  function applyOrder(s, mode) {
    if (!s.root.isConnected || !s.index || !s.api.setSortBy) return;
    if (s.index.sortFn && s.index.sortFn !== s.compare || Object.isFrozen(s.index)) return;
    if (mode) {
      s.expand = true;
      s.index.sortFn = s.compare;
    } else release(s);
    s.mode = mode;
    s.checked=false;
    s.changed = false;
    s.api.setSortBy(mode ? {id:'num', flag:mode==='desc'?'forward':'reverse'} : {off:true});
    schedule();
  }
  function create(root) {
    const s = {root, mode:'', ids:new Set(), expand:false};
    s.compare = (_, __, a, b) => {
      const x = value(idOf(a)), y = value(idOf(b));
      if (x == null || y == null) return ((x == null)-(y == null)) * (s.mode==='asc'?-1:1);
      return y-x;
    };
    tables.set(root,s);
    return s;
  }
  function header(s, tr) {
    if (s.head?.parentNode === tr) return;
    const h = s.head = document.createElement('div');
    h.className='th ncr-count';
    h.textContent='评论';
    h.tabIndex=0;
    h.setAttribute('role','button');
    h.onclick = ev => { ev.stopPropagation(); sort(s, s.mode==='desc'?'asc':s.mode==='asc'?'':'desc'); };
    h.onkeydown = ev => {
      if (ev.key==='Enter' || ev.key===' ') {ev.preventDefault();ev.stopPropagation();h.click();}
    };
    h.oncontextmenu = ev => {ev.stopPropagation();ev.preventDefault();showMenu(s,ev.clientX,ev.clientY);};
    tr.insertBefore(h,tr.querySelector('.th-oper,.th-duration'));
  }
  function paint(root, tr, rows) {
    const m = model(rows[0]);
    if (!valid(song(rows[0]))) return;
    if (!m?.api?.rows?.length) return disableTable(root);
    const s = tables.get(root) || create(root);
    const {api,index,hasMore,scope} = m;
    const replaced = s.index !== index;
    if (replaced) release(s);
    s.api = api;
    s.index = !s.failed && index && !Object.isFrozen(index) && (!index.sortFn || index.sortFn===s.compare) ? index : null;
    if (s.source !== api.rows || s.size !== api.rows.length) {
      s.ids = new Set(api.rows.map(idOf).filter(valid));
      s.source = api.rows;
      s.size = api.rows.length;
    }
    if (!s.ids.has(song(rows[0]))) return;
    const duration = rows[0].querySelector('.td-duration');
    const title = rows[0].querySelector('.td-title');
    if (!duration || !title) return disableTable(root);
    s.strong = getComputedStyle(title.querySelector('.title-content') || title).color;
    const color = getComputedStyle(duration.querySelector('span') || duration).color;
    root.style.setProperty('--ncr-strong', s.strong);
    header(s,tr);
    const queued = id => {
      const time = counts.get(id)?.[1];
      if (time && Date.now()-time >= day) { counts.delete(id); attempted.delete(id); }
      if (!counts.has(id) && !attempted.has(id)) pending.add(id);
    };
    for (const row of rows) {
      const id = song(row);
      if (!s.ids.has(id)) { row.querySelector('.ncr-count')?.remove(); continue; }
      queued(id);
      let cell = row.querySelector('.ncr-count');
      if (!cell) {
        cell = document.createElement('div');
        cell.className='td ncr-count';
        row.insertBefore(cell,row.querySelector('.td-oper,.td-duration'));
      }
      const n=value(id);
      const label = n == null ? ((pending.has(id)&&Date.now()>=blockedUntil)||busy?'…':'—') : format(n);
      if (cell.textContent !== label) cell.textContent=label;
      cell.dataset.song=id;
      cell.style.color=color;
      cell.title = n == null ? (label==='…'?'正在读取评论数':'暂无数据，右键「评论」可重试') : n.toLocaleString('zh-CN')+' 条评论';
    }
    if (s.mode && !s.index) displayOnly(s);
    else if (s.mode && api.sortBy?.id !== 'num') {release(s);s.mode='';s.checked=false;}
    // A new resource may reuse the same table. Never undo a manual choice
    // during scrolling, count refreshes, or incremental loading of that resource.
    const newList = scope && s.scope && scope !== s.scope;
    if (scope) s.scope = scope;
    if (newList) s.initialized = false;
    const loaded = [...s.ids].reduce((a,id)=>a+Number(counts.has(id)),0);
    const initializing = s.index && !s.initialized && loaded>0;
    if (!loaded && s.mode) restore(s);
    if (initializing) {
      s.initialized = true;
      sort(s,'desc');
    }
    if (s.index || s.ids.size <= 500 || s.expand) s.ids.forEach(queued);
    if (!initializing && s.mode && (replaced || (s.changed && !busy && (!pending.size || Date.now()<blockedUntil)))) {
      // Change the flag for a fresh native sort when async results arrive.
      s.changed=false;
      s.index.sortFn=s.compare;
      s.api.setSortBy({id:'num',flag:s.mode==='desc'?
        (api.sortBy.flag==='forward'?'artistForward':'forward'):
        (api.sortBy.flag==='reverse'?'artistReverse':'reverse')});
    }
    if (s.mode) s.head.dataset.active=s.mode;
    else delete s.head.dataset.active;
    audit(s);
    s.progress = '已获取 '+loaded+' / '+s.ids.size+' 首'+(hasMore?' · 当前列表':'');
    s.head.title = s.progress+'\n'+(s.index?'默认降序 · 点击切换顺序 · 右键刷新':'此表只支持显示评论数');
    s.head.style.cursor = s.index?'pointer':'default';
    s.head.setAttribute('aria-label','评论数'+(s.mode==='desc'?'降序':s.mode==='asc'?'升序':'')+'，'+s.progress);
  }
  function scan() {
    timer = null;
    if (stopped) return;
    for (const [root,s] of tables) if (!root.isConnected) {release(s);tables.delete(root);}
    for (const head of document.querySelectorAll('.thead .th-title')) {
      const root=head.closest('.thead').parentElement;
      if (disabled.has(root)) continue;
      if (!root.offsetWidth) {
        const hidden = tables.get(root);
        if (hidden) hidden.initialized = false;
        continue;
      }
      const rows = [...root.querySelectorAll('.tbody .tr[data-log]')].filter(r=>r.querySelector('.td-title'));
      if (rows.length) {
        try { paint(root,head.parentElement,rows); } catch { disableTable(root); }
      }
    }
    if (pending.size && !busy && Date.now() >= blockedUntil) drain().catch(()=>{
      busy=false;
      pending.clear();
      health.api='offline';
      blockedUntil=Date.now()+30000;
      schedule();
    });
  }
  function schedule() { if (!timer && !stopped) {timer=true;queueMicrotask(scan);} }
  const observer = new MutationObserver(changes=>{
    if (timer) return;
    for (const change of changes) {
      if (change.target.closest?.('.ncr-count,.ncr-menu')) continue;
      if (change.type==='attributes' || change.target.closest?.('.tbody,.thead') ||
          [...change.addedNodes,...change.removedNodes].some(n=>n.matches?.('.thead,.tbody,.th-title') || n.querySelector?.('.thead,.tbody,.th-title'))) {
        schedule(); break;
      }
    }
  });
  observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['data-log']});
  listen(document,'mousedown',e=>{if(!menu?.contains(e.target))closeMenu();},true);
  listen(document,'keydown',e=>{if(e.key==='Escape')closeMenu();},true);
  listen(window,'blur',closeMenu);
  listen(window,'resize',()=>{closeMenu();schedule();});
  listen(document,'scroll',closeMenu,true);
  listen(window,'pagehide',persist);
  window[KEY] = { version:VERSION, startup, health:()=>({...health}), dispose() {
    stopped=true;
    observer.disconnect();
    lifetime.abort();
    clearTimeout(persistTimer);
    persist(); closeMenu();
    clearTimeout(warningTimer); warning?.remove();
    for (const s of tables.values()) {
      restore(s);
      s.root.style.removeProperty('--ncr-strong');
    }
    document.querySelectorAll('.ncr-count').forEach(x=>x.remove());
    style.remove();
    delete window[KEY];
  }};
  schedule();
  return VERSION;
})()
