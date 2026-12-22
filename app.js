// 課堂動畫：目錄導覽、Google 登入（OAuth implicit redirect）、Drive 影片對應、下載快取、管理頁。
(function () {
  const CFG = window.APP_CONFIG || {};
  const $ = id => document.getElementById(id);
  const QS = new URLSearchParams(location.search);
  const DEV = QS.get('dev') === '1';
  // 測試模式可把 Drive 端點換成本機假伺服器（?dev=1&api=http://127.0.0.1:PORT）；正式環境固定 googleapis
  const API = (DEV && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(QS.get('api') || '')) ? QS.get('api') : 'https://www.googleapis.com';
  const VCACHE = 'class-videos-v1';
  const LS = { token: 'auth', map: 'drivemap', meta: 'dlmeta', state: 'oauth_state', path: 'lastpath', acct: 'acct', silent: 'silent_at', pend: 'pendplay' };
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- 片名正規化（Drive 檔名 ↔ 目錄片名） ----------
  // displayName 要跟 build_catalog.py 的 display_name() 一致
  const displayName = n => n.replace(/\.mp4$/i, '').replace(/^\d{8}_[^_]+_/, '').trim();
  // 數學檔名開頭有代號（國數-1-1-1_、高數甲-19-2-2_…）：用代號對應，片名改寫過也對得到，同名不同支也不會撞
  const CODE = /^((?:國數|高數學測|高數B|高數甲|高數乙)-[\d-]+b?)_/;
  const norm = n => { const d = displayName(n), m = CODE.exec(d); return (m ? m[1] : d).normalize('NFKC').replace(/\s+/g, '').toLowerCase(); };
  // 目錄葉子可寫「資料夾/片名」（片放在科目資料夾以外的地方，例如 高中物理分科/…）；沒寫就是該科資料夾
  const keyOf = (subj, name) => { const i = name.indexOf('/'); return i > 0 ? name.slice(0, i) + '|' + norm(name.slice(i + 1)) : subj + '|' + norm(name); };
  const label = name => name.slice(name.indexOf('/') + 1).replace(CODE, '');   // 畫面上顯示的片名
  // 換版時留在雲端的舊檔：_old…、.old_…、…修前、…修正前、…字幕前、_舊…、_舊版…，不列出來
  const isOld = n => /^_|[_.]old|修前|修正前|字幕前|_舊/i.test(n);

  // ---------- 狀態 ----------
  let CAT = null;            // data/catalog.json
  let TREE = null;           // 目錄樹（含動態加上的「新上架」）
  let path = [];             // 目前位置
  let MAP = lsGet(LS.map, null);   // {at, files:{'科目|片名': {id,name,size,modifiedTime,md5Checksum}}, extra:{科目:{新上架分組:[片名]}}, cat:對應時的目錄版本}
  let cached = new Set();    // 已快取的 'id|md5'
  const busy = {};           // 下載中：fileId -> 0~1

  // ---------- 登入 ----------
  function token() {
    const t = lsGet(LS.token, null);
    return t && t.exp > Date.now() + 60000 ? t.access_token : null;
  }
  function redirectUri() { return location.origin + location.pathname.replace(/index\.html$/, ''); }
  // Google 這種純網頁登入的通行證固定 1 小時、不能延長。改成「快過期就自動換一張」：
  // 帶 prompt=none 跳去 Google 再跳回來（約 1～2 秒、不用點），Google 那邊還記得登入就直接發新的。
  // Google 不肯（例如很久沒用、登入被清掉）才請老師手動按登入。
  function minsLeft() { const t = lsGet(LS.token, null); return t ? (t.exp - Date.now()) / 60000 : -1; }
  function canSilent() {
    return navigator.onLine !== false && lsGet(LS.acct, null) && Date.now() - (lsGet(LS.silent, 0) || 0) > 120000;   // 2 分鐘內不重試，避免來回跳
  }
  function silentLogin() { lsSet(LS.silent, Date.now()); login(true); }
  function login(silent) {
    if (/^REPLACE_/.test(CFG.CLIENT_ID || '')) { alert('還沒設定 Google 登入（config.js 的 CLIENT_ID）。'); return; }
    if (silent !== true) silent = false;
    const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
    lsSet(LS.state, state);
    lsSet(LS.path, path);
    const q = new URLSearchParams({
      client_id: CFG.CLIENT_ID, redirect_uri: redirectUri(), response_type: 'token',
      scope: 'https://www.googleapis.com/auth/drive.readonly', include_granted_scopes: 'true', state
    });
    const acct = lsGet(LS.acct, null);
    if (acct) q.set('login_hint', acct);
    q.set('prompt', silent ? 'none' : 'select_account');   // 手動登入一律讓老師挑帳號（iPad 上常預設成另一個 Google 帳號）
    location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + q;
  }
  function takeTokenFromHash() {
    if (!location.hash.includes('access_token=') && !location.hash.includes('error=')) return false;
    const h = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, '', location.pathname + location.search);
    const want = lsGet(LS.state, null); localStorage.removeItem(LS.state);
    if (h.get('error')) {
      localStorage.removeItem(LS.pend);
      if (/required$/.test(h.get('error'))) flash('登入已過期，請按右上「登入 Google」。已存到 iPad 的影片照樣能播。', true);   // 自動續登入被 Google 擋下
      else flash('登入沒有完成（' + h.get('error') + '）。', true);
      const p = lsGet(LS.path, []); if (Array.isArray(p)) path = p;
      return false;
    }
    if (!want || h.get('state') !== want) { flash('登入回傳的驗證碼不符，請再登入一次。', true); return false; }
    lsSet(LS.token, { access_token: h.get('access_token'), exp: Date.now() + (+h.get('expires_in') || 3600) * 1000 });
    const p = lsGet(LS.path, []); if (Array.isArray(p)) path = p;
    return true;
  }
  function logout() { localStorage.removeItem(LS.token); localStorage.removeItem(LS.acct); updateHeader(); flash('已登出。已下載的影片照樣可以播。'); }

  // ---------- Drive ----------
  async function gapi(url, params) {
    const tk = token(); if (!tk) throw new Error('NEED_LOGIN');
    let r;
    for (let i = 0; ; i++) {   // 一次讀幾十個資料夾，偶爾一個被 Google 擋一下就等等再試，不要整份清單作廢
      try { r = await fetch(url + (params ? '?' + new URLSearchParams(params) : ''), { headers: { Authorization: 'Bearer ' + tk } }); } catch (e) { if (i >= 2) throw e; }
      if (r && (i >= 2 || !(r.status === 403 || r.status === 429 || r.status >= 500))) break;
      r = null; await new Promise(ok => setTimeout(ok, 600 * (i + 1)));
    }
    if (r.status === 401) { localStorage.removeItem(LS.token); throw new Error('NEED_LOGIN'); }
    if (!r.ok) throw new Error('Drive 回應 ' + r.status);
    return r.json();
  }
  async function listChildren(parent) {
    const out = []; let pageToken;
    do {
      const p = { q: `'${parent}' in parents and trashed=false`, pageSize: 1000,
        fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum)' };
      if (pageToken) p.pageToken = pageToken;
      const j = await gapi(API + '/drive/v3/files', p);
      out.push(...(j.files || [])); pageToken = j.nextPageToken;
    } while (pageToken);
    return out;
  }
  const FOLDER = 'application/vnd.google-apps.folder';
  // 清單夠不夠新：目錄換過版還沒重讀、或太久沒讀，都算舊。舊清單對不到的片不能說「雲端找不到」
  const mapStale = () => !MAP || MAP.cat !== CAT.built || Date.now() - MAP.at > (CFG.MAP_MAX_AGE_HOURS || 12) * 3600e3;
  let scanning = null, scanErr = '';
  function scanDrive() {
    if (scanning) return scanning;
    scanErr = '';
    scanning = readDrive().catch(e => { scanErr = e.message; throw e; }).finally(() => { scanning = null; render(); });
    render();
    return scanning;
  }
  function updateList() { if (scanning) return; if (token()) scanDrive().catch(onErr); else login(); }
  // 目錄上有、手上清單沒有的支數
  function missing() {
    const s = new Set();
    walkLeaves(CAT.tree, (subj, name) => { if (!fileOf(subj, name)) s.add(keyOf(subj, name)); });
    return s.size;
  }
  // 清單舊了、又有片對不到時，每一頁最上面都放一條，按一下就更新
  function staleBar() {
    if (!mapStale()) return '';
    const n = missing(); if (!n) return '';
    if (scanning) return '<div class="stale" id="staleBar"><span>正在更新影片清單⋯</span></div>';
    const d = MAP ? new Date(MAP.at) : null;
    const why = scanErr && !/^(NEED_LOGIN|WRONG_ACCT)/.test(scanErr) ? `剛剛更新沒有成功（${esc(scanErr)}）。` : '';
    const t = MAP ? `這台 iPad 的影片清單是 ${d.getMonth() + 1} 月 ${d.getDate()} 日讀的，有 ${n} 支還沒對到。` : '這台 iPad 還沒讀過影片清單。';
    return `<div class="stale" id="staleBar"><span>${why}${t}</span><button class="btn" data-update="1">${token() ? '更新清單' : '登入並更新清單'}</button></div>`;
  }
  async function readDrive() {
    flash('正在讀取雲端影片清單⋯');
    const roots = await gapi(API + '/drive/v3/files', {
      q: `name='${CFG.DRIVE_ROOT_NAME.replace(/'/g, "\\'")}' and mimeType='${FOLDER}' and trashed=false`,
      fields: 'files(id,name)', pageSize: 10
    });
    if (!roots.files || !roots.files.length) {
      // 最常見的原因：登入成另一個 Google 帳號。登出這個帳號，請老師改選放動畫的那個
      let who = '';
      try { const j = await gapi(API + '/drive/v3/about', { fields: 'user(emailAddress)' }); who = j.user.emailAddress; } catch (e) {}
      localStorage.removeItem(LS.token); localStorage.removeItem(LS.acct);
      throw new Error('WRONG_ACCT:' + who);
    }
    const found = [];   // [資料夾名, 檔案]
    // only 有給就只讀那幾個資料夾；沒給就讀全部（底線開頭的略過）
    const scanRoot = async (root, only) => {
      const subjects = (await listChildren(root.id)).filter(f => f.mimeType === FOLDER && !f.name.startsWith('_') && (!only || only.includes(f.name)));
      // 各科往下逐層找 mp4，略過底線開頭的資料夾（舊版、720p 等）
      await Promise.all(subjects.map(async s => {
        const queue = [s.id];
        while (queue.length) {
          const batch = queue.splice(0, 6);
          const lists = await Promise.all(batch.map(listChildren));
          for (const l of lists) for (const f of l) {
            if (f.mimeType === FOLDER) { if (!f.name.startsWith('_')) queue.push(f.id); }
            else if (/\.mp4$/i.test(f.name) || (f.mimeType || '').startsWith('video/')) found.push([s.name, f]);
          }
        }
      }));
    };
    for (const root of roots.files) await scanRoot(root);
    for (const x of CFG.EXTRA_ROOTS || []) {
      const rs = await gapi(API + '/drive/v3/files', {
        q: `name='${x.name.replace(/'/g, "\\'")}' and mimeType='${FOLDER}' and trashed=false`, fields: 'files(id,name)', pageSize: 10
      });
      for (const root of rs.files || []) await scanRoot(root, x.only);
    }
    indexFiles(found, Date.now());
    buildTree();
    const n = Object.keys(MAP.files).length, ne = Object.values(MAP.extra).reduce((a, g) => a + cnt(g), 0);
    flash(`雲端影片清單已更新：${n} 支${ne ? `（其中 ${ne} 支是新上架）` : ''}。`, false, true);
    const lost = missing();
    if (lost) flash(`雲端影片清單已更新：${n} 支。目錄上有 ${lost} 支在雲端找不到，卡片上有標。`, true);
  }

  // 檔案清單 → 對應表；目錄沒有的片放進該科「新上架」
  function indexFiles(list, at) {
    const files = {};
    for (const [folder, f] of list) {
      if (isOld(f.name)) continue;
      const k = folder + '|' + norm(f.name), o = files[k];
      if (!o || (f.modifiedTime || '') > (o.modifiedTime || '')) files[k] = { id: f.id, name: f.name, size: +f.size || 0, modifiedTime: f.modifiedTime, md5Checksum: f.md5Checksum || '' };
    }
    const known = new Set();
    walkLeaves(CAT.tree, (subj, name) => known.add(keyOf(subj, name)));
    const extra = {};
    for (const [k, f] of Object.entries(files)) if (!known.has(k)) {
      if ((CFG.HIDE_UNLISTED || []).some(p => f.name.startsWith(p))) { delete files[k]; continue; }   // 還沒上架的書：排進目錄才顯示
      const folder = k.split('|')[0], to = (CAT.folders || {})[folder];
      const subj = to ? to[0] : folder, grp = to ? `新上架（${to[1]}）` : '新上架';
      const g = extra[subj] = extra[subj] || {};
      (g[grp] = g[grp] || []).push((to ? folder + '/' : '') + displayName(f.name));
    }
    for (const g of Object.values(extra)) for (const l of Object.values(g)) l.sort((a, b) => label(a).localeCompare(label(b), 'zh-Hant'));
    MAP = { at, files, extra, cat: CAT.built };
    lsSet(LS.map, MAP);
  }

  // ---------- 目錄 ----------
  function walkLeaves(node, fn, subj, depth = 0) {
    if (Array.isArray(node)) { node.forEach(n => fn(subj, n)); return; }
    for (const [k, v] of Object.entries(node)) walkLeaves(v, fn, depth === 0 ? k : subj, depth + 1);
  }
  function buildTree() {
    TREE = JSON.parse(JSON.stringify(CAT.tree));
    if (MAP && MAP.extra) for (const [s, groups] of Object.entries(MAP.extra)) TREE[s] = Object.assign(TREE[s] || {}, groups);
  }
  const fileOf = (subj, name) => MAP && MAP.files ? MAP.files[keyOf(subj, name)] : null;
  const isCached = f => f && cached.has(f.id + '|' + f.md5Checksum);
  const leaves = (n, set = new Set()) => { if (Array.isArray(n)) n.forEach(x => set.add(x)); else Object.values(n).forEach(v => leaves(v, set)); return set; };
  const cnt = n => leaves(n).size;   // 不重複支數：同一支片排在好幾章也只算一支
  function node(p = path) { let n = TREE; for (const k of p) { if (!n || !(k in n)) return null; n = n[k]; } return n; }

  function go(p) {
    path = p;
    if (!node()) path = [];
    render();
    $('main').scrollTop = 0;
  }

  function crumb() {
    if (path === 'manage') return '<span class="cur">管理下載</span>';
    if (!path.length) return '<span class="cur">選科目</span>';
    return path.map((x, i) => i === path.length - 1 ? `<span class="cur">${esc(x)}</span>`
      : `<a data-go='${esc(JSON.stringify(path.slice(0, i + 1)))}'>${esc(x)}</a> ›`).join(' ');
  }

  function videoCard(subj, name) {
    const f = fileOf(subj, name);
    let chip, cls = 'card v', prog = '';
    if (f && busy[f.id] !== undefined) { chip = `<span class="chip">⬇ 下載中 ${Math.round(busy[f.id] * 100)}%</span><button class="btn save" data-cancel="1">✕ 取消</button>`; prog = `<div class="prog" style="width:${busy[f.id] * 100}%"></div>`; }
    else if (isCached(f)) chip = '<span class="chip dl">✓ 已下載</span><button class="btn save unsave" data-unsave="1">🗑 刪除</button>';
    else if (f) chip = '<span class="chip">☁ 點了直接播</span><button class="btn save" data-save="1">⬇ 存到 iPad</button>';
    else if (!MAP) chip = '<span class="chip no">登入後才能下載</span>';
    else if (scanning) chip = '<span class="chip new">正在更新清單⋯</span>';
    else if (mapStale()) chip = `<span class="chip new">${token() ? '點這裡更新清單' : '請登入更新清單'}</span>`;   // 清單舊，還不知道雲端有沒有
    else { chip = '<span class="chip no">雲端找不到這支</span>'; cls += ' off'; }   // 真的重讀過、雲端沒有
    return `<div class="${cls}" data-play="${esc(name)}" ${f ? `data-fid="${f.id}"` : ''}><b>${esc(label(name))}</b>${chip}${prog}</div>`;
  }

  function render() {
    updateHeader();
    $('crumb').innerHTML = crumb();
    $('bBack').disabled = path === 'manage' ? false : !path.length;
    if (path === 'manage') return renderManage();
    const n = node(), m = $('main');
    if (!path.length) {
      m.innerHTML = staleBar() + Object.entries(CAT.levels).map(([lv, ss]) => `<div class="lv">${esc(lv)}</div><div class="grid l1">${ss.map(k =>
        `<div class="card" data-go='${esc(JSON.stringify([k]))}'><b>${esc(k)}</b><span class="chip">${TREE[k] && cnt(TREE[k]) ? cnt(TREE[k]) + ' 支' : '動畫準備中'}</span></div>`).join('')}</div>`).join('');
    } else if (Array.isArray(n)) {
      const subj = path[0];
      if (!n.length) { m.innerHTML = '<div class="empty">動畫準備中。這一章的動畫做好後會自動出現在這裡。</div>'; return; }
      const files = n.map(x => fileOf(subj, x)).filter(Boolean);
      const left = files.filter(f => !isCached(f));
      const tb = files.length ? `<div class="toolbar"><button class="btn ${many ? 'del' : ''}" id="bChap" ${left.length || many ? '' : 'disabled'}>${many ? '✕ 停止整章下載' : '⬇ 整章下載' + (left.length ? `（${left.length} 支未下載）` : '（都已下載）')}</button><span class="hint">課前先抓好，上課就不用等。</span></div>` : '';
      m.innerHTML = staleBar() + tb + `<div class="grid">${n.map(x => videoCard(subj, x)).join('')}</div>`;
      if ($('bChap')) $('bChap').onclick = () => many ? stopMany() : downloadMany(files.filter(f => !isCached(f)));   // 按下當下再算，已存的不重抓
    } else {
      m.innerHTML = staleBar() + `<div class="grid">${Object.keys(n).map(k =>
        `<div class="card" data-go='${esc(JSON.stringify([...path, k]))}'><b>${esc(k)}</b><span class="chip ${k.startsWith('新上架') ? 'new' : ''}">${cnt(n[k]) ? cnt(n[k]) + ' 支' : '動畫準備中'}</span></div>`).join('')}</div>`;
    }
  }

  function refreshCard(fid) {
    const el = document.querySelector(`[data-fid="${fid}"]`);
    if (el && Array.isArray(node())) {
      const tmp = document.createElement('div'); tmp.innerHTML = videoCard(path[0], el.dataset.play);
      el.replaceWith(tmp.firstChild);
    }
  }

  // ---------- 快取 ----------
  const vkey = f => new URL('__video/' + f.id + '?md5=' + encodeURIComponent(f.md5Checksum || ''), location.href).href;
  async function loadCachedSet() {
    cached = new Set();
    if (!('caches' in window)) return;
    const c = await caches.open(VCACHE);
    for (const r of await c.keys()) {
      const u = new URL(r.url); const id = u.pathname.split('/').pop();
      cached.add(id + '|' + (u.searchParams.get('md5') || ''));
    }
  }

  const ctl = {};          // 下載中的 AbortController，按「✕ 取消」用
  let many = null;        // 整章下載進行中：{ stop }
  function stopMany() { if (many) many.stop = true; Object.values(ctl).forEach(a => a.abort()); }
  async function removeDownload(f) {
    const c = await caches.open(VCACHE);
    for (const k of await c.keys()) if (new URL(k.url).pathname.endsWith('/' + f.id)) await c.delete(k);
    const meta = lsGet(LS.meta, {}); delete meta[f.id]; lsSet(LS.meta, meta);
    cached.clear(); await loadCachedSet();
  }
  async function download(f, title) {
    if (busy[f.id] !== undefined) return false;
    if (!token()) { if (confirm('登入已過期，要下載新影片需要重新登入 Google。現在登入？')) login(); return false; }
    busy[f.id] = 0; const ac = ctl[f.id] = new AbortController(); refreshCard(f.id);
    try {
      const r = await fetch(`${API}/drive/v3/files/${f.id}?alt=media`, { headers: { Authorization: 'Bearer ' + token() }, signal: ac.signal });
      if (r.status === 401) { localStorage.removeItem(LS.token); throw new Error('登入過期'); }
      if (!r.ok) throw new Error('下載失敗 ' + r.status);
      const total = +r.headers.get('Content-Length') || f.size || 0;
      const rd = r.body.getReader(); const parts = []; let got = 0, last = 0;
      for (;;) {
        const { done, value } = await rd.read(); if (done) break;
        parts.push(value); got += value.length;
        if (total) { busy[f.id] = Math.min(1, got / total); if (Date.now() - last > 250) { last = Date.now(); refreshCard(f.id); } }
      }
      const blob = new Blob(parts, { type: 'video/mp4' });
      const c = await caches.open(VCACHE);
      for (const k of await c.keys()) if (new URL(k.url).pathname.endsWith('/' + f.id)) await c.delete(k);   // 舊版（md5 不同）
      await c.put(vkey(f), new Response(blob, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(blob.size) } }));
      const meta = lsGet(LS.meta, {}); meta[f.id] = { name: label(displayName(f.name)), size: blob.size, md5: f.md5Checksum, at: Date.now() }; lsSet(LS.meta, meta);
      cached.add(f.id + '|' + f.md5Checksum);
      return true;
    } catch (e) {
      if (ac.signal.aborted) flash(`已取消下載「${title || label(displayName(f.name))}」，沒有存進 iPad。`);
      else flash(`「${title || label(displayName(f.name))}」下載失敗：${e.message}`, true);
      return false;
    } finally { delete busy[f.id]; delete ctl[f.id]; refreshCard(f.id); }
  }

  async function downloadMany(list) {
    let ok = 0; many = { stop: false }; if (Array.isArray(node())) render();
    for (let i = 0; i < list.length && !many.stop; i++) {
      flash(`整章下載中：第 ${i + 1}／${list.length} 支⋯`);
      if (await download(list[i])) ok++; else if (!token()) break;
    }
    const stopped = many.stop; many = null;
    if (stopped) flash(`已停止整章下載：存好 ${ok} 支，其餘沒下載（已存的在卡片上按「🗑 刪除」可移除）。`);
    else flash(`整章下載完成：${ok}／${list.length} 支。`, ok < list.length, ok === list.length);
    if (Array.isArray(node())) render();
  }

  // 把 token 交給 service worker（串流代理要用）。SW 還沒接管頁面（第一次開）或沒回應就回 false，改走先下載再播。
  function streamReady() {
    const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    const t = lsGet(LS.token, null);
    if (!sw || !token() || QS.get('nostream') === '1') return Promise.resolve(false);
    return new Promise(res => {
      const ch = new MessageChannel();
      const to = setTimeout(() => res(false), 2000);
      ch.port1.onmessage = e => { clearTimeout(to); res(!!(e.data && e.data.ok)); };
      sw.postMessage({ type: 'auth', token: t.access_token, exp: t.exp, api: API }, [ch.port2]);
    });
  }

  async function playFile(f, name) {
    const title = label(name);
    const opts = { title, key: f.id + ':' + f.md5Checksum, onClose: () => render(), onHome: () => go([]) };
    if (!isCached(f)) {
      // 剩不到 10 分鐘就先自動換新（影片最長幾分鐘，避免播到一半斷掉），換完回來自動接著開這支
      if ((!token() || minsLeft() < 10) && canSilent()) { lsSet(LS.pend, { title: name, at: Date.now() }); silentLogin(); return; }
      if (!token()) { if (confirm('登入已過期，要播放還沒存到 iPad 的影片需要重新登入 Google。現在登入？')) login(); return; }
      // 沒存過的片：經 service worker 串流，點了馬上播，不先下載
      // 先確認 Google 還認這個登入（token 可能提早失效，App 只看到期時間會誤判）
      try {
        const chk = await fetch(API + '/drive/v3/about?fields=kind', { headers: { Authorization: 'Bearer ' + token() } });
        if (chk.status === 401 && canSilent()) { localStorage.removeItem(LS.token); lsSet(LS.pend, { title: name, at: Date.now() }); silentLogin(); return; }
        if (chk.status === 401) { localStorage.removeItem(LS.token); updateHeader(); if (confirm('登入已失效，要播放還沒存到 iPad 的影片需要重新登入 Google。現在登入？')) login(); return; }
      } catch (e) { /* 沒網路就交給下面的流程顯示錯誤 */ }
      if (await streamReady()) {
        const src = new URL('stream/' + encodeURIComponent(f.id) + '?size=' + (f.size || 0) + '&md5=' + encodeURIComponent(f.md5Checksum || ''), location.href).href;
        Player.open(Object.assign(opts, {
          src, stream: true,
          onError: () => token() ? '影片串流中斷，請檢查網路後再點一次。' : '登入已過期，請按右上「登入 Google」後再播。'
        }));
        return;
      }
      // 退路：SW 還沒接管（第一次開 App），照舊先下載再播；下次開啟就會改用串流
      if (!await download(f, title)) return;
      if (!Array.isArray(node()) || !$('player').hidden) return;
    }
    const c = await caches.open(VCACHE);
    const r = await c.match(vkey(f));
    if (!r) { cached.delete(f.id + '|' + f.md5Checksum); render(); return; }
    const url = URL.createObjectURL(await r.blob());   // 同源 blob，canvas 讀像素才不會被擋
    Player.open(Object.assign(opts, { src: url }));
  }

  // ---------- 管理頁 ----------
  const mb = b => (b / 1048576).toFixed(b > 1e9 ? 0 : 1) + ' MB';
  async function renderManage() {
    const m = $('main');
    let est = null; try { est = await navigator.storage.estimate(); } catch (e) {}
    const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
    const meta = lsGet(LS.meta, {});
    const rows = [];
    if ('caches' in window) {
      const c = await caches.open(VCACHE);
      for (const k of await c.keys()) {
        const id = new URL(k.url).pathname.split('/').pop();
        rows.push({ id, url: k.url, name: (meta[id] && meta[id].name) || id, size: (meta[id] && meta[id].size) || 0 });
      }
    }
    rows.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
    const used = rows.reduce((a, b) => a + b.size, 0);
    const tk = lsGet(LS.token, null);
    m.innerHTML = `
      <div class="panel"><h2>儲存空間</h2>
        <p>已下載 ${rows.length} 支，共 ${mb(used)}。${est ? `這個 App 目前用了 ${mb(est.usage || 0)}，上限約 ${mb(est.quota || 0)}。` : ''}</p>
        ${est && est.quota ? `<div class="meter"><i style="width:${Math.min(100, (est.usage || 0) / est.quota * 100).toFixed(1)}%"></i></div>` : ''}
        <p>${persisted ? '✓ 已設為永久保存，系統不會自動清掉。' : '尚未取得永久保存；空間不足時系統可能清掉已下載的影片。加入主畫面後再開一次通常就會取得。'}</p>
        <div class="toolbar" style="margin:16px 0 0">${rows.length ? '<button class="btn del" id="bDelAll">全部刪除</button>' : ''}</div>
      </div>
      <div class="panel"><h2>Google 帳號與雲端清單</h2>
        <p>${token() ? '已登入，' + Math.max(0, Math.round((tk.exp - Date.now()) / 60000)) + ' 分鐘後到期；快到期時會自動換新，只有 Google 那邊登入被清掉時才要再按一次登入。' : '目前沒有登入。'}</p>
        <p>${MAP ? '雲端影片清單上次更新：' + new Date(MAP.at).toLocaleString('zh-TW') + `，共 ${Object.keys(MAP.files).length} 支。` : '還沒讀過雲端影片清單。'}</p>
        <div class="toolbar" style="margin:16px 0 0">
          <button class="btn" id="bRescan">重新讀取雲端清單</button>
          ${token() ? '<button class="btn" id="bLogout">登出</button>' : '<button class="btn" id="bLogin2">登入 Google</button>'}
        </div>
      </div>
      <div class="panel"><h2>已下載的影片</h2>
        ${rows.length ? rows.map(r => `<div class="row"><span class="nm">${esc(r.name)}</span><span class="sz">${r.size ? mb(r.size) : ''}</span><button class="btn del" data-del="${esc(r.url)}" data-name="${esc(r.name)}">刪除</button></div>`).join('') : '<p>還沒有下載任何影片。</p>'}
      </div>
      <div class="panel"><h2>版本</h2><p>目錄產生時間：${esc(CAT.built || '')}</p></div>`;
    m.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!confirm(`確定刪除「${b.dataset.name}」？之後要播需要重新下載。`)) return;
      const c = await caches.open(VCACHE); await c.delete(b.dataset.del);
      await loadCachedSet(); renderManage();
    });
    if ($('bDelAll')) $('bDelAll').onclick = async () => {
      if (!confirm(`確定刪除全部 ${rows.length} 支已下載的影片（${mb(used)}）？之後要播需要重新下載。`)) return;
      await caches.delete(VCACHE); lsSet(LS.meta, {});
      await loadCachedSet(); renderManage();
    };
    $('bRescan').onclick = () => token() ? scanDrive().catch(onErr) : login();
    if ($('bLogout')) $('bLogout').onclick = () => { logout(); renderManage(); };
    if ($('bLogin2')) $('bLogin2').onclick = login;
  }

  // ---------- 介面雜項 ----------
  let flashT = 0;
  function flash(t, bad, ok) {
    const s = $('status'); s.hidden = false; s.textContent = t; s.className = 'status' + (ok ? ' ok' : '');
    clearTimeout(flashT); if (ok || bad) flashT = setTimeout(() => { s.hidden = true; }, bad ? 8000 : 4000);
  }
  function onErr(e) {
    if (/^WRONG_ACCT:/.test(e.message)) flash('剛剛登入的是 ' + (e.message.slice(11) || '另一個帳號') + '，這個帳號的雲端硬碟裡沒有「' + CFG.DRIVE_ROOT_NAME + '」。請按右上「登入 Google」，改選放動畫的那個帳號。', true);
    else if (e.message === 'NEED_LOGIN') flash('登入已過期，按右上「登入 Google」重新登入。', true);
    else flash('發生錯誤：' + e.message, true);
    updateHeader();
  }
  function updateHeader() {
    $('bLogin').hidden = !!token();
    $('bDev').hidden = !DEV;
  }

  // ---------- 啟動 ----------
  async function init() {
    Player.bind();
    $('bHome').onclick = () => go([]);
    $('bBack').onclick = () => go(path === 'manage' ? lsGet(LS.path, []) : path.slice(0, -1));
    $('bLogin').onclick = login;
    $('bManage').onclick = () => { if (path !== 'manage') lsSet(LS.path, path); path = 'manage'; render(); };
    $('bDev').onclick = () => $('devFile').click();
    $('devFile').onchange = e => {
      const f = e.target.files[0]; if (!f) return;
      Player.open({ title: '🧪 ' + f.name, src: URL.createObjectURL(f), key: 'dev:' + f.name + ':' + f.size, onClose: () => render(), onHome: () => go([]) });
      e.target.value = '';
    };
    document.body.addEventListener('click', e => {
      const g = e.target.closest('[data-go]'); if (g) return go(JSON.parse(g.dataset.go));
      if (e.target.closest('[data-update]')) return updateList();
      const cx = e.target.closest('[data-cancel]');
      if (cx) { const f = fileOf(path[0], cx.closest('[data-play]').dataset.play); if (f && ctl[f.id]) ctl[f.id].abort(); return; }
      const us = e.target.closest('[data-unsave]');
      if (us) {
        const name = us.closest('[data-play]').dataset.play, f = fileOf(path[0], name);
        if (f && confirm(`把「${label(name)}」從 iPad 刪掉？之後有網路照樣可以直接播。`)) removeDownload(f).then(() => { flash(`已從 iPad 刪除「${label(name)}」。`, false, true); render(); });
        return;
      }
      const sv = e.target.closest('[data-save]');
      if (sv) {   // 單支「存到 iPad」：只下載不播
        const f = fileOf(path[0], sv.closest('[data-play]').dataset.play);
        if (f) download(f).then(ok => { if (ok) flash('已存到 iPad，之後沒網路也能播。', false, true); if (Array.isArray(node()) && $('player').hidden) render(); });
        return;
      }
      const c = e.target.closest('[data-play]');
      if (c && !c.classList.contains('off')) {
        const f = fileOf(path[0], c.dataset.play);
        if (!f) { if (!MAP) { if (confirm('要先登入 Google 才能下載影片。現在登入？')) login(); } else updateList(); return; }
        playFile(f, c.dataset.play);
      }
    });

    const fresh = takeTokenFromHash();
    CAT = await (await fetch('data/catalog.json')).json();
    // 目錄換過版：先用手上的舊清單重新對一次（沒網路也看得到新目錄），等一下登入有效時再重讀雲端
    if (MAP && MAP.files && MAP.cat !== CAT.built) {
      const cat = MAP.cat; indexFiles(Object.entries(MAP.files).map(([k, f]) => [k.split('|')[0], f]), MAP.at);
      MAP.cat = cat; lsSet(LS.map, MAP);   // 還沒重讀雲端，保留舊版本記號
    }
    buildTree();
    await loadCachedSet().catch(() => {});
    go(Array.isArray(path) ? path : []);

    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if ('serviceWorker' in navigator && QS.get('nosw') !== '1') navigator.serviceWorker.register('sw.js').catch(() => {});

    // 記下登入的帳號（只存在這台 iPad），自動續登入時告訴 Google 是哪個帳號
    if (token() && (fresh || !lsGet(LS.acct, null)))
      fetch(API + '/drive/v3/about?fields=user(emailAddress)', { headers: { Authorization: 'Bearer ' + token() } })
        .then(r => r.ok ? r.json() : null).then(j => { if (j && j.user && j.user.emailAddress) lsSet(LS.acct, j.user.emailAddress); }).catch(() => {});
    // 打開 App 時通行證沒了或剩不到 20 分鐘：先自動換新（上課前打開就換好，整堂課不會斷）
    if (!fresh && minsLeft() < 20 && canSilent()) { silentLogin(); return; }
    // 剛換完通行證回來：接著開剛剛點的那支
    const pend = lsGet(LS.pend, null); localStorage.removeItem(LS.pend);
    if (fresh && pend && Date.now() - pend.at < 180000 && Array.isArray(path)) {
      const f = fileOf(path[0], pend.title); if (f) playFile(f, pend.title);
    }
    if (token() && (fresh || mapStale())) scanDrive().catch(onErr);
    else if (!token() && !MAP) flash('第一次使用：按右上「登入 Google」讀取雲端的動畫清單。');
  }
  init().catch(onErr);
})();
