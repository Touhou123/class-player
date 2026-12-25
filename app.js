// 課堂動畫：目錄導覽、Google 登入（OAuth implicit redirect）、Drive 影片對應、下載快取、管理頁。
(function () {
  const CFG = window.APP_CONFIG || {};
  const $ = id => document.getElementById(id);
  const QS = new URLSearchParams(location.search);
  const DEV = QS.get('dev') === '1';
  // 測試模式可把 Drive 端點換成本機假伺服器（?dev=1&api=http://127.0.0.1:PORT）；正式環境固定 googleapis
  const API = (DEV && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(QS.get('api') || '')) ? QS.get('api') : 'https://www.googleapis.com';
  const VCACHE = 'class-videos-v1';
  const LS = { token: 'auth', map: 'drivemap', meta: 'dlmeta', state: 'oauth_state', path: 'lastpath', acct: 'acct', silent: 'silent_at', pend: 'pendplay', here: 'here', recent: 'recent', list: 'classlist' };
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
  const label = name => name.slice(name.indexOf('/') + 1).replace(CODE, '').replace(/^\d{8}_/, '').replace(/_/g, ' ');   // 畫面上顯示的片名：不露代號、日期與檔名用的底線
  // 換版時留在雲端的舊檔：_old…、.old_…、…修前、…修正前、…字幕前、_舊…、_舊版…，不列出來
  const isOld = n => /^_|[_.]old|修前|修正前|字幕前|_舊/i.test(n);

  // ---------- 狀態 ----------
  let CAT = null;            // data/catalog.json
  let TREE = null;           // 目錄樹（含動態加上的「新上架」）
  let path = [];             // 目前位置：章節路徑（陣列），或 'find' 找影片、'list' 課堂清單、'manage' 管理
  let base = [];             // 最後一個章節位置，從上面三頁按「上一層」回到這裡
  let findQ = '';            // 找影片的關鍵字
  let LEAF = new Map();      // keyOf → {s 科目, n 目錄片名, p 第一個所在章節, hay 搜尋用文字, t 片名}
  let MAP = lsGet(LS.map, null);   // {at, files:{'科目|片名': {id,name,size,modifiedTime,md5Checksum}}, extra:{科目:{新上架分組:[片名]}}, cat:對應時的目錄版本}
  let cached = new Set();    // 已快取的 'id|md5'
  let KEYS = new Map();      // 檔案 id → 對應表的鍵
  let gone = new Map();      // 對應表的鍵 → {id, md5Checksum, name, size}：iPad 裡存著、雲端那個檔已經不在（換成新檔或移走）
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
  // 真的連得到 Google 嗎。Wi-Fi 顯示連著卻不通時 onLine 照樣是 true；這時跳去登入會變成瀏覽器的錯誤頁，連存好的片都播不了，
  // 所以離開這一頁之前一律先問。有回應就算通（不看內容），4 秒沒回應當作不通
  let probing = null;
  const reach = () => navigator.onLine === false ? Promise.resolve(false) : probing || (probing = (async () => {
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 4000);
    try { await fetch(API + '/drive/v3/about?fields=kind', { headers: { Authorization: 'Bearer ' + token() }, signal: ac.signal, cache: 'no-store' }); return true; } catch (e) { return false; } finally { clearTimeout(to); probing = null; }
  })());
  async function goLogin() { if (await reach()) login(); else flash('現在連不上網路，沒辦法登入 Google。存在 iPad 的影片照樣能播。', true); }
  const okPath = p => Array.isArray(p) || p === 'find' || p === 'list';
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
    swSettled().then(() => { location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + q; });
  }
  function takeTokenFromHash() {
    if (!location.hash.includes('access_token=') && !location.hash.includes('error=')) return false;
    const h = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, '', location.pathname + location.search);
    const want = lsGet(LS.state, null); localStorage.removeItem(LS.state);
    if (h.get('error')) {
      // 自動續登入被 Google 擋下：剛剛要開的那支先記著，手動登入後接著開
      if (/required$/.test(h.get('error'))) lsGet(LS.pend, null) ? flash('登入已過期，請按右上「登入 Google」，登入後會接著開剛剛那支。') : flash('登入已過期，請按右上「登入 Google」。已存到 iPad 的影片照樣能播。', true);
      else { localStorage.removeItem(LS.pend); flash('登入沒有完成（' + h.get('error') + '）。', true); }
      const p = lsGet(LS.path, []); if (okPath(p)) path = p;
      return false;
    }
    if (!want || h.get('state') !== want) { flash('登入回傳的驗證碼不符，請再登入一次。', true); return false; }
    lsSet(LS.token, { access_token: h.get('access_token'), exp: Date.now() + (+h.get('expires_in') || 3600) * 1000 });
    const p = lsGet(LS.path, []); if (okPath(p)) path = p;
    return true;
  }
  function logout() { localStorage.removeItem(LS.token); localStorage.removeItem(LS.acct); updateHeader(); flash('已登出。已下載的影片照樣可以播。'); }

  // ---------- Drive ----------
  let authOkAt = 0;          // Google 上次確認這個登入有效的時間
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
    authOkAt = Date.now();
    return r.json();
  }
  // 問 Google 這個登入還有沒有效（通行證可能提早失效，App 只看到期時間會誤判）。只有明確說失效才回 false；網路慢、沒網路都當有效
  async function authAlive() {
    try {
      const ac = new AbortController(), to = setTimeout(() => ac.abort(), 3000);   // 3 秒沒回應就不等了
      const r = await fetch(API + '/drive/v3/about?fields=kind', { headers: { Authorization: 'Bearer ' + token() }, signal: ac.signal }).finally(() => clearTimeout(to));
      if (r.status === 401) { localStorage.removeItem(LS.token); return false; }
      if (r.ok) authOkAt = Date.now();
    } catch (e) { /* 沒網路就交給後面的流程顯示錯誤 */ }
    return true;
  }
  // 雲端換過片，手上的清單卻是幾小時前讀的：開片、存片前先問這一支現在的樣子，順便確認登入還有效。
  // 回 ok／login（登入失效）／gone（檔案不在了，多半是換成另一個新檔）／new（同一個檔換過內容，f 已更新）。網路慢、沒網路都當 ok
  async function fileNow(f) {
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 3000);
    try {
      const r = await fetch(`${API}/drive/v3/files/${f.id}?fields=id,size,modifiedTime,md5Checksum,trashed,videoMediaMetadata(durationMillis)`, { headers: { Authorization: 'Bearer ' + token() }, signal: ac.signal });
      if (r.status === 401) { localStorage.removeItem(LS.token); return 'login'; }
      if (r.status === 404) return 'gone';
      if (!r.ok) return 'ok';
      const j = await r.json(); authOkAt = Date.now();
      if (j.trashed) return 'gone';
      if (!j.md5Checksum || j.md5Checksum === f.md5Checksum) return 'ok';
      Object.assign(f, { size: +j.size || 0, modifiedTime: j.modifiedTime, md5Checksum: j.md5Checksum, ms: +(j.videoMediaMetadata || {}).durationMillis || f.ms });
      lsSet(LS.map, MAP);
      return 'new';
    } catch (e) { return 'ok'; } finally { clearTimeout(to); }
  }
  // 打開 App、或放了一陣子再回來：問雲端一句「上次讀清單之後有沒有新的影片」，有才整份重讀。10 分鐘內不重問
  let askAt = 0;
  async function checkNew() {
    if (!MAP || !token() || scanning || !$('player').hidden || Object.keys(busy).length || navigator.onLine === false || Date.now() - Math.max(askAt, MAP.at) < 600e3) return;
    askAt = Date.now();
    if (mapStale()) return scanDrive().catch(onErr);
    const since = new Date(MAP.at - 60e3).toISOString();
    const ask = k => gapi(API + '/drive/v3/files', { q: `${k} > '${since}' and mimeType = 'video/mp4' and trashed = false`, fields: 'files(id)', pageSize: 1 });
    try {
      const r = await Promise.all([ask('modifiedTime'), ask('createdTime')]);
      if (r.some(j => j.files && j.files.length) && $('player').hidden) scanDrive().catch(onErr);
    } catch (e) { /* 問不到就算了，清單過期時還是會整份重讀 */ }
  }
  async function listChildren(parent) {
    const out = []; let pageToken;
    do {
      const p = { q: `'${parent}' in parents and trashed=false`, pageSize: 1000,
        fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum,videoMediaMetadata(durationMillis))' };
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
  function updateList() { if (scanning) return; if (token()) scanDrive().catch(onErr); else goLogin(); }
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
      if (!o || (f.modifiedTime || '') > (o.modifiedTime || '')) files[k] = { id: f.id, name: f.name, size: +f.size || 0, modifiedTime: f.modifiedTime, md5Checksum: f.md5Checksum || '', ms: f.ms || +(f.videoMediaMetadata || {}).durationMillis || 0 };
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
    lsSet(LS.map, MAP); relink();
  }
  // 雲端把片換成另一個新檔時，檔案 id 會變，存好的那份就對不上了：存檔時記下它是哪一支，之後照樣認得
  function relink() {
    KEYS = new Map(); gone = new Map(); if (!MAP) return;
    const all = Object.entries(MAP.files), meta = lsGet(LS.meta, {}), was = JSON.stringify(meta);
    for (const [k, f] of all) KEYS.set(f.id, k);
    for (const c of cached) {
      const i = c.indexOf('|'), id = c.slice(0, i), m = meta[id] = meta[id] || { name: '', size: 0 };
      if (KEYS.has(id)) { m.k = KEYS.get(id); m.name = m.name || label(displayName(MAP.files[m.k].name)); continue; }
      if (!m.k && m.name) { const l = all.filter(([, f]) => label(displayName(f.name)) === m.name); if (l.length === 1) m.k = l[0][0]; }   // 以前存的沒記，片名只有一支相同才認
      if (m.k) gone.set(m.k, { id, md5Checksum: c.slice(i + 1), name: m.name, size: m.size });
    }
    if (JSON.stringify(meta) !== was) lsSet(LS.meta, meta);
  }

  // ---------- 目錄 ----------
  function walkLeaves(node, fn, subj, depth = 0) {
    if (Array.isArray(node)) { node.forEach(n => fn(subj, n)); return; }
    for (const [k, v] of Object.entries(node)) walkLeaves(v, fn, depth === 0 ? k : subj, depth + 1);
  }
  function buildTree() {
    TREE = JSON.parse(JSON.stringify(CAT.tree));
    if (MAP && MAP.extra) for (const [s, groups] of Object.entries(MAP.extra)) TREE[s] = Object.assign(TREE[s] || {}, groups);
    LEAF = new Map();
    const add = (n, p) => {
      if (!Array.isArray(n)) { for (const [k, v] of Object.entries(n)) add(v, [...p, k]); return; }
      for (const x of n) {
        const k = keyOf(p[0], x), o = LEAF.get(k);
        if (o) { o.hay += ' ' + squash(p.join(' ')); o.ps.push(p); } else LEAF.set(k, { s: p[0], n: x, p, ps: [p], t: squash(label(x)), hay: squash(label(x) + ' ' + p.join(' ')) });
      }
    };
    add(TREE, []);
  }
  const squash = t => t.normalize('NFKC').toLowerCase().replace(/[ \t]+/g, ' ').replace(/迴/g, '回').replace(/臺/g, '台').replace(/楞次/g, '冷次');
  const leafOf = x => LEAF.get(keyOf(x.s, x.n));      // 最近播放／清單存的是 {s,n}；目錄改過名的數學片靠代號仍對得到，下架的就不列

  // ---------- 最近播放、課堂清單 ----------
  const marks = k => (lsGet(k, []) || []).map(leafOf).filter(Boolean);
  const putMarks = (k, l) => lsSet(k, l.map(x => ({ s: x.s, n: x.n })));
  const same = (a, b) => keyOf(a.s, a.n) === keyOf(b.s, b.n);
  const inList = x => (lsGet(LS.list, []) || []).some(y => same(x, y));
  function toggleList(x) {
    const l = marks(LS.list), i = l.findIndex(y => same(x, y));
    if (i >= 0) l.splice(i, 1); else l.push(x);
    putMarks(LS.list, l); updateHeader();
  }
  function moveUp(i) { const l = marks(LS.list); if (i > 0 && i < l.length) { l.splice(i - 1, 0, l.splice(i, 1)[0]); putMarks(LS.list, l); render(); } }
  const pushRecent = x => putMarks(LS.recent, [x, ...marks(LS.recent).filter(y => !same(x, y))].slice(0, 12));

  // 找影片：空白分開的每個詞都要出現在片名或章節名裡；片名就中的排前面
  function search(q) {
    const w = squash(q.replace(/[\u3105-\u312F\u02CA\u02C7\u02CB\u02D9]/g, ' ')).split(' ').filter(Boolean);   // 注音還沒選字的部分不算
    if (!w.length) return null;
    const hit = [...LEAF.values()].filter(x => w.every(k => x.hay.includes(k)));
    if (!hit.length) return near(w);
    const score = x => w.filter(k => x.t.includes(k)).length;
    return hit.map((x, i) => [score(x), i, x]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map(a => a[2]);
  }
  // 一支都沒完全符合時，列最接近的：把打的字拆成兩字一組，越少見的組越重要，片名對到比章節對到重要。
  // 上課會連著打（「牛頓第二定律斜面」「凸透鏡成像」），整串比對一定落空
  const ALSO = { 斜拋: '斜向拋射', 平拋: '水平拋射', 虎克: '彈簧', dna: '核酸', 銀河: '星系', 圓方程式: '圓的標準式', 圓的方程式: '圓的標準式', 循環系統: '體循環', 正負數: '負數', 質因數分解: '因數' };
  function near(w) {
    const g = new Set(), all = [...LEAF.values()];
    for (let t of w) {
      for (const k in ALSO) t = t.replace(k, ' ' + ALSO[k] + ' ');
      for (const s of t.split(/[ 的與及]+/)) {
        for (const e of s.match(/[a-z0-9]{2,}/g) || []) g.add(e);
        for (const c of s.split(/[a-z0-9]+/)) for (let i = 0; i + 1 < c.length; i++) g.add(c.slice(i, i + 2));
      }
    }
    // 少見到 15 支以下就不再加重，免得剛好跨詞的兩個字（「向量內積」的「量內」）搶第一
    const W = [...g].map(k => [k, Math.log(all.length / Math.max(15, all.filter(x => x.hay.includes(k)).length))]);
    const full = W.reduce((a, b) => a + b[1], 0);
    if (!(full > 0)) return Object.assign([], { near: true });
    const r = all.map((x, i) => [W.reduce((a, [k, v]) => a + (x.t.includes(k) ? v : x.hay.includes(k) ? v * .7 : 0), 0) / full, i, x])
      .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    return Object.assign(r.filter(a => a[0] >= Math.max(.33, r[0][0] * .75)).slice(0, 12).map(a => a[2]), { near: true });
  }
  const fileOf = (subj, name) => { const k = keyOf(subj, name); return MAP && MAP.files ? MAP.files[k] || gone.get(k) : null; };   // 雲端移走了、iPad 還存著的照樣能播
  const isCached = f => f && cached.has(f.id + '|' + f.md5Checksum);
  // iPad 裡存的是舊版（雲端後來換過檔）：回傳舊版的 {id, md5Checksum}，沒有就是 null。有網路播新版，沒網路就播這份舊的
  const oldCopy = f => { if (!f || isCached(f)) return null; for (const k of cached) if (k.startsWith(f.id + '|')) return { id: f.id, md5Checksum: k.slice(f.id.length + 1) }; return gone.get(KEYS.get(f.id)) || null; };
  const leaves = (n, set = new Set()) => { if (Array.isArray(n)) n.forEach(x => set.add(x)); else Object.values(n).forEach(v => leaves(v, set)); return set; };
  const cnt = n => leaves(n).size;   // 不重複支數：同一支片排在好幾章也只算一支
  function node(p = path) { let n = TREE; for (const k of p) { if (!n || !(k in n)) return null; n = n[k]; } return n; }

  let wentAt = 0;            // 上次換頁的時間（擋連點用）
  const scrolls = {};        // 每一頁捲到哪，按「上一層」回來時還原
  function go(p, back) {
    scrolls[JSON.stringify(path)] = $('main').scrollTop;
    path = p;
    if (Array.isArray(path)) { if (!node()) path = []; base = path; }
    render(); wentAt = Date.now();
    $('main').scrollTop = back ? scrolls[JSON.stringify(path)] || 0 : 0;
  }
  const goBack = () => go(Array.isArray(path) ? path.slice(0, -1) : base, true);

  const VIEW = { manage: '管理下載', find: '找影片', list: '課堂清單' };
  function crumb() {
    if (VIEW[path]) return `<span class="cur">${VIEW[path]}</span>`;
    if (!path.length) return '<span class="cur">選科目</span>';
    return path.map((x, i) => i === path.length - 1 ? `<span class="cur">${esc(x)}</span>`
      : `<a data-go='${esc(JSON.stringify(path.slice(0, i + 1)))}'>${esc(x)}</a> ›`).join(' ');
  }

  // 片長：偵測過片頭片尾的用精確範圍，沒有就用整支長度扣掉平均的片頭片尾（約 12 秒）
  function lenText(f) {
    if (!f) return '';
    const g = lsGet('seg:' + f.id + ':' + f.md5Checksum, null);
    const s = Math.round(g && g.end ? g.end - g.start : f.ms ? Math.max(1, f.ms / 1000 - 12) : 0);
    return s ? `<span class="du">${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}</span>` : '';
  }

  function videoCard(subj, name, where) {
    const f = fileOf(subj, name), off = navigator.onLine === false;
    let chip, btn = '', cls = 'card v', prog = ''; const old = oldCopy(f) !== null;
    if (f && busy[f.id] !== undefined) { chip = `<span class="chip">⬇ 下載中 ${Math.round(busy[f.id] * 100)}%</span>`; btn = '<button class="btn save" data-cancel="1">✕ 取消</button>'; prog = `<div class="prog" style="width:${busy[f.id] * 100}%"></div>`; }
    else if (isCached(f)) { chip = '<span class="chip dl">✓ 已存到 iPad</span>'; btn = '<button class="btn save unsave" data-unsave="1">🗑 刪除</button>'; }
    else if (f && opening === f.id) chip = '<span class="chip">正在開啟⋯</span>';
    else if (old && off) chip = '<span class="chip dl">✓ 已存到 iPad（舊版）</span>';
    else if (old) { chip = '<span class="chip new">iPad 裡是舊版</span>'; btn = '<button class="btn save" data-save="1">⬇ 存新版</button>'; }
    else if (f && off) { chip = '<span class="chip no">沒有網路，還不能播</span>'; cls += ' off'; }
    else if (f) { chip = '<span class="chip">☁ 點了直接播</span>'; btn = '<button class="btn save" data-save="1">⬇ 存到 iPad</button>'; }
    else if (!MAP) chip = '<span class="chip no">登入後才能播</span>';
    else if (scanning) chip = '<span class="chip new">正在更新清單⋯</span>';
    else if (mapStale()) chip = `<span class="chip new">${token() ? '點這裡更新清單' : '請登入更新清單'}</span>`;   // 清單舊，還不知道雲端有沒有
    else { chip = '<span class="chip no">雲端找不到這支</span>'; cls += ' off'; }   // 真的重讀過、雲端沒有
    const on = inList({ s: subj, n: name });
    return `<div class="${cls}" data-play="${esc(name)}" data-subj="${esc(subj)}" ${where ? `data-where="${esc(where)}"` : ''} ${f ? `data-fid="${f.id}"` : ''}>`
      + `<b>${esc(label(name))}</b>${where ? `<span class="where">${esc(where)}</span>` : ''}`
      + `<div class="foot">${chip}${lenText(f)}<span class="sp"></span>${btn}</div>`
      + `<button class="star ${on ? 'on' : ''}" data-star="1" aria-label="${on ? '從課堂清單拿掉' : '加入課堂清單'}">${on ? '★' : '☆'}</button>${prog}</div>`;
  }
  const leafCards = l => l.map(x => videoCard(x.s, x.n, x.p.join(' › '))).join('');

  function render() {
    updateHeader();
    $('crumb').innerHTML = crumb();
    $('bBack').disabled = Array.isArray(path) && !path.length;
    if (path === 'manage') return renderManage();
    if (path === 'find') return renderFind();
    if (path === 'list') return renderList();
    const n = node(), m = $('main');
    if (!path.length) {
      const rec = marks(LS.recent).slice(0, 3);
      m.innerHTML = staleBar() + (rec.length ? `<div class="lv">最近播放</div><div class="grid">${leafCards(rec)}</div>` : '') + Object.entries(CAT.levels).map(([lv, ss]) => `<div class="lv">${esc(lv)}</div><div class="grid l1">${ss.map(k =>
        `<div class="card" data-go='${esc(JSON.stringify([k]))}'><b>${esc(k)}</b><span class="chip">${TREE[k] && cnt(TREE[k]) ? cnt(TREE[k]) + ' 支' : '動畫準備中'}</span></div>`).join('')}</div>`).join('');
    } else if (Array.isArray(n)) {
      const subj = path[0];
      if (!n.length) { m.innerHTML = '<div class="empty">動畫準備中。這一章的動畫做好後會自動出現在這裡。</div>'; return; }
      const files = n.map(x => fileOf(subj, x)).filter(Boolean);
      m.innerHTML = staleBar() + saveBar(files, '整章') + `<div class="grid">${n.map(x => videoCard(subj, x)).join('')}</div>`;
      bindSaveBar(files);
    } else {
      m.innerHTML = staleBar() + `<div class="grid">${Object.keys(n).map(k =>
        `<div class="card" data-go='${esc(JSON.stringify([...path, k]))}'><b>${esc(k)}</b><span class="chip ${k.startsWith('新上架') ? 'new' : ''}">${cnt(n[k]) ? cnt(n[k]) + ' 支' : '動畫準備中'}</span></div>`).join('')}</div>`;
    }
  }

  // 整批存到 iPad 的按鈕（章節頁、課堂清單共用）
  function saveBar(files, what, extra = '') {
    if (!files.length) return '';
    const left = files.filter(f => !isCached(f)).length, on = left || many;
    return `<div class="toolbar"><button class="btn ${many ? 'del' : ''}" id="bChap" ${on ? '' : 'disabled'}>${many ? '✕ 停止下載' : left ? `⬇ ${what}存到 iPad（還有 ${left} 支）` : `✓ ${what}都已存到 iPad`}</button>${extra}<span class="hint">${many ? '存的時候請停在這個 App，切走會暫停。' : '存好的沒有網路也能播。'}</span></div>`;
  }
  function bindSaveBar(files) {
    if ($('bChap')) $('bChap').onclick = () => many ? stopMany() : downloadMany(files.filter(f => !isCached(f)));   // 按下當下再算，已存的不重抓
  }

  function renderList() {
    const l = marks(LS.list), m = $('main');
    if (!l.length) { m.innerHTML = '<div class="empty">清單是空的。在影片卡片右上角按 ☆，就會放進這裡，上課時照順序播。</div>'; return; }
    const files = l.map(x => fileOf(x.s, x.n)).filter(Boolean);
    m.innerHTML = staleBar() + saveBar(files, '整份清單', '<button class="btn" id="bClear">清空清單</button>') + `<div class="grid">${leafCards(l)}</div>`;
    m.querySelectorAll('.card.v').forEach((c, i) => {   // 編號，第 2 支起多一顆「往前移」
      c.querySelector('b').prepend(`${i + 1}. `);
      if (i) c.insertAdjacentHTML('beforeend', `<button class="star up" data-up="${i}" aria-label="往前移一格">←</button>`);
    });
    bindSaveBar(files);
    if ($('bClear')) $('bClear').onclick = () => { if (confirm(`把清單裡的 ${l.length} 支都拿掉？已存到 iPad 的影片不會刪。`)) { putMarks(LS.list, []); render(); } };
  }

  const MAX_HITS = 60;
  function renderFind() {
    const m = $('main');
    if (!$('q')) {
      m.innerHTML = '<div class="find"><input id="q" type="search" placeholder="輸入片名或章節，例如：歐姆定律" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="search"></div><div id="hits"></div>';
      $('q').value = findQ;
      $('q').oninput = () => { findQ = $('q').value; m.scrollTop = 0; hits(); };
      $('q').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) $('q').blur(); };   // 收鍵盤
    }
    hits();
  }
  function hits() {
    const l = search(findQ), rec = marks(LS.recent);
    $('hits').innerHTML = staleBar() + (l === null
      ? (rec.length ? `<div class="lv">最近播放</div><div class="grid">${leafCards(rec)}</div>` : '')
      : l.length ? `<div class="lv">${l.near ? '沒有完全符合的，最接近的是這幾支' : '找到 ' + l.length + ' 支'}${l.length > MAX_HITS ? `，先列前 ${MAX_HITS} 支，多打一個詞可以縮小範圍` : ''}</div><div class="grid">${leafCards(l.slice(0, MAX_HITS))}</div>`
        : '<div class="empty">找不到。換個說法，或少打幾個字試試。</div>');
  }

  function refreshCard(fid) {
    document.querySelectorAll(`[data-fid="${fid}"]`).forEach(el => {
      const tmp = document.createElement('div'); tmp.innerHTML = videoCard(el.dataset.subj, el.dataset.play, el.dataset.where);
      const c = tmp.firstChild, bar = el.querySelector('.prog'), nb = c.querySelector('.prog');   // 只換會變的部分，清單頁的編號與「往前移」留著
      el.className = c.className; el.querySelector('.foot').replaceWith(c.querySelector('.foot'));
      if (bar) bar.remove(); if (nb) el.append(nb);
    });
  }

  // ---------- 快取 ----------
  const vkey = f => new URL('__video/' + f.id + '?md5=' + encodeURIComponent(f.md5Checksum || ''), location.href).href;
  async function loadCachedSet() {
    const now = new Set();   // 讀完再整份換上，讀的途中卡片不會閃成「沒存」
    if ('caches' in window) for (const r of await (await caches.open(VCACHE)).keys()) {
      const u = new URL(r.url); now.add(u.pathname.split('/').pop() + '|' + (u.searchParams.get('md5') || ''));
    }
    cached = now;
    relink();
  }

  const ctl = {};          // 下載中的 AbortController，按「✕ 取消」用
  let many = null;        // 整章下載進行中：{ stop }
  function stopMany() { if (many) many.stop = true; Object.values(ctl).forEach(a => a.abort()); }
  async function removeDownload(f) {
    const c = await caches.open(VCACHE);
    const g = gone.get(KEYS.get(f.id)), ids = [f.id].concat(g ? g.id : []);
    for (const k of await c.keys()) if (ids.includes(new URL(k.url).pathname.split('/').pop())) await c.delete(k);
    const meta = lsGet(LS.meta, {}); ids.forEach(i => delete meta[i]); lsSet(LS.meta, meta);
    await loadCachedSet();
  }
  async function fetchParts(f, signal) {
    const stop = t => Object.assign(new Error(t), { final: true });
    if (!token()) throw stop('登入過期');
    // 30 秒沒有新資料就當作斷線重來：iPad 斷線時常常不報錯，只是一直等
    const ac = new AbortController(), off = () => ac.abort(); let quiet = 0;
    const beat = () => { clearTimeout(quiet); quiet = setTimeout(off, 30000); };
    if (signal.aborted) off(); signal.addEventListener('abort', off); beat();
    try {
    const r = await fetch(`${API}/drive/v3/files/${f.id}?alt=media`, { headers: { Authorization: 'Bearer ' + token() }, signal: ac.signal });
    if (r.status === 401) { localStorage.removeItem(LS.token); throw stop('登入過期'); }
    if (r.status === 404) throw stop('雲端找不到這支');
    if (!r.ok) throw new Error('Drive 回應 ' + r.status);
    const total = f.size || +r.headers.get('Content-Length') || 0;
    const rd = r.body.getReader(), parts = []; let got = 0, last = 0;
    for (;;) {
      const { done, value } = await rd.read(); if (done) break;
      beat(); parts.push(value); got += value.length;
      if (total) { busy[f.id] = Math.min(1, got / total); if (Date.now() - last > 250) { last = Date.now(); refreshCard(f.id); } }
    }
    if (total && got !== total) throw new Error('檔案沒抓完整');
    return parts;
    } finally { clearTimeout(quiet); signal.removeEventListener('abort', off); }
  }
  // 整章在存的時候斷網：等網路回來再接著存，最多等 10 分鐘。回 true＝真的斷過、現在接回來了
  async function waitNet(me, signal) {
    if (await reach()) return false;
    for (const t0 = Date.now(); Date.now() - t0 < 600e3 && !me.stop && !signal.aborted;) {
      flash('網路斷了。網路回來會自己接著存，不用重按。');
      await nap(3000); if (await reach()) { flash('網路回來了，接著存⋯'); return true; }
    }
    if (!me.stop) me.stop = me.off = true;
    return false;
  }
  const FULL = 'iPad 空間不足，存不下了。到「⚙ 管理」刪掉用不到的影片再存；沒存的有網路照樣能播。';
  async function download(f, title) {
    if (busy[f.id] !== undefined) return false;
    if (!token()) { if (confirm('登入已過期，要下載新影片需要重新登入 Google。現在登入？')) goLogin(); return false; }
    busy[f.id] = 0; const ac = ctl[f.id] = new AbortController(); refreshCard(f.id); Player.hold(true);
    try {
      let parts;
      if (await fileNow(f) === 'gone') { scanDrive().catch(() => {}); throw new Error('雲端換過檔，正在重讀清單，等一下再按一次'); }
      for (let i = 0; ; i++) {   // 斷線或抓不完整就重來，最多 3 次
        try { parts = await fetchParts(f, ac.signal); break; }
        catch (e) {
          if (ac.signal.aborted || e.final) throw e;
          if (many && await waitNet(many, ac.signal)) i = -1; else if (i >= 2 || (many && many.off)) throw e;
          busy[f.id] = 0; refreshCard(f.id); await nap(1000 * (i + 1)); if (ac.signal.aborted) throw e;
        }
      }
      const blob = new Blob(parts, { type: 'video/mp4' });
      const c = await caches.open(VCACHE);
      await c.put(vkey(f), new Response(blob, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(blob.size) } }));
      const meta = lsGet(LS.meta, {}), g = gone.get(KEYS.get(f.id)), ids = [f.id].concat(g ? g.id : []);
      for (const k of await c.keys()) if (k.url !== vkey(f) && ids.includes(new URL(k.url).pathname.split('/').pop())) await c.delete(k);   // 新的存好了才刪舊版
      if (g) delete meta[g.id];
      meta[f.id] = { name: label(displayName(f.name)), size: blob.size, md5: f.md5Checksum, at: Date.now(), k: KEYS.get(f.id) }; lsSet(LS.meta, meta);
      await loadCachedSet();
      return true;
    } catch (e) {
      if (ac.signal.aborted) flash(`已取消下載「${title || label(displayName(f.name))}」，沒有存進 iPad。`);
      else if (e.name === 'QuotaExceededError') { if (many) many.stop = many.full = true; flash(FULL, true); }
      else flash(`「${title || label(displayName(f.name))}」下載失敗：${e.message}`, true);
      return false;
    } finally { delete busy[f.id]; delete ctl[f.id]; refreshCard(f.id); if (!many && !Object.keys(busy).length) Player.hold(false); }
  }

  async function downloadMany(list) {
    let ok = 0, i = 0; many = { stop: false }; const me = many; render();
    const one = async () => {
      while (i < list.length && !me.stop) {
        if (Player.streaming()) { await nap(1000); continue; }   // 正在用網路播片：先不搶網路，暫停或關掉再接著存
        const f = list[i++]; flash(`存到 iPad：第 ${i}／${list.length} 支⋯`);
        if (await download(f)) ok++; else if (!token()) me.stop = me.login = true;
      }
    };
    await Promise.all([one(), one()]);   // 同時兩支
    const stopped = me.stop; many = null; if (!Object.keys(busy).length) Player.hold(false);
    if (me.full) flash(`存好 ${ok} 支。${FULL}`, true);
    else if (me.login) flash(`登入到期，先存了 ${ok} 支。按右上「登入 Google」後再按一次，會接著存。`, true);
    else if (me.off) flash(`網路斷太久，先存了 ${ok} 支。有網路時再按一次，會接著存。`, true);
    else if (stopped) flash(`已停止：存好 ${ok} 支，其餘沒存。`, true);
    else flash(ok === list.length ? `${ok} 支都存到 iPad 了。` : `存好 ${ok} 支，有 ${list.length - ok} 支沒成功，再按一次會接著存。`, ok < list.length, ok === list.length);
    if ($('player').hidden) render();
  }

  // ---------- 讓 service worker 接手這一頁（串流要靠它） ----------
  let swReg = null;         // 註冊結果的 Promise；裝不起來是 null
  let swStuck = false;      // 等過一次都沒接手：之後點片不再等，直接先下載再播
  const nap = ms => new Promise(r => setTimeout(r, ms));
  // 重新整理的時機不巧時，它裝好了卻沒管到這一頁：先請它接手，沒反應就重新註冊一次
  async function claimPage() {
    const c = navigator.serviceWorker;
    if (!await swReg) return;
    const reg = await c.ready;
    if (c.controller) return;
    reg.active.postMessage({ type: 'claim' });
    await nap(1500);
    if (c.controller) return;
    await reg.unregister(); await c.register('sw.js');
    (await c.ready).active.postMessage({ type: 'claim' });
  }
  // WebKit 在「安裝中」換頁會永遠卡住，再註冊、重新整理都沒用；要離開這一頁（跳去 Google 登入）之前先等它裝完，最多 3 秒
  function swSettled() {
    const done = async () => { const r = await swReg; while (r && r.installing) await nap(50); };
    return Promise.race([done(), nap(3000)]);
  }
  // 第一次開 App 時還在安裝，點了片就等它接手，最多 6 秒
  async function swControl() {
    const c = navigator.serviceWorker;
    if (!c || !swReg || c.controller || swStuck) return c && c.controller || null;
    flash('第一次開啟，正在準備播放⋯');
    const got = await Promise.race([
      new Promise(res => c.addEventListener('controllerchange', () => res(true), { once: true })),
      swReg.then(r => r ? new Promise(() => {}) : false),   // 註冊失敗就不白等
      nap(6000)
    ]);
    if (!got) swStuck = true;
    return c.controller || null;
  }
  // 把 token 交給 service worker（串流代理要用）。等不到它接手、或連問兩次都沒回應就回 false，改走先下載再播。
  async function streamReady() {
    const t = lsGet(LS.token, null);
    if (!token() || QS.get('nostream') === '1') return false;
    const ask = sw => new Promise(res => {
      const ch = new MessageChannel();
      const to = setTimeout(() => res(false), 3000);
      ch.port1.onmessage = e => { clearTimeout(to); res(!!(e.data && e.data.ok)); };
      sw.postMessage({ type: 'auth', token: t.access_token, exp: t.exp, api: API }, [ch.port2]);
    });
    for (let i = 0; i < 2; i++) { const sw = await swControl(); if (!sw) return false; if (await ask(sw)) return true; }
    return false;
  }

  // 上一支／下一支的範圍：從課堂清單點的就照清單順序，其餘照那支片所在的章節
  function siblings(x, view) {
    if (view === 'list') return marks(LS.list);
    const leaf = leafOf(x), p = view && Array.isArray(view) && Array.isArray(node(view)) && node(view).includes(x.n) ? view : leaf && leaf.p;
    return p ? (node(p) || []).map(n => ({ s: p[0], n })) : [x];
  }
  let playSeq = 0;           // 等登入檢查時又點了別支、或已經關掉播放器：舊的那次作廢
  // 切去別的 App 時 iPad 可能把這裡清掉；離開前記下在哪一頁、開著哪支、停在哪一秒，30 分鐘內重開就回到原處
  let nowPlay = null, started = false;
  function saveHere() {
    if (!started) return;
    const play = nowPlay && !$('player').hidden ? Object.assign({}, nowPlay, { res: Player.state() }) : null;
    lsSet(LS.here, { at: Date.now(), path: okPath(path) ? path : base, q: findQ, play });
  }
  function openPlayer(opts, x, view) { nowPlay = { s: x.s, n: x.n, view }; if (/^第一次開啟/.test($('status').textContent)) $('status').hidden = true; pushRecent(x); Player.open(opts); }
  let opening = null;        // 正在開的那支：卡片上顯示「正在開啟」，網路慢時才知道有點到
  async function playFile(f, x, view, res) {
    opening = f.id; refreshCard(f.id);
    try { return await startFile(f, x, view, res); } finally { if (opening === f.id) { opening = null; refreshCard(f.id); } }
  }
  // 雲端那個檔不在了：重讀清單，換成新的那個檔再開；真的沒有就照實講
  async function replaced(f, x, view, res, seq) {
    const t = label(x.n); say(`「${t}」在雲端換過檔，正在重讀清單，讀完會自己開。`);
    await scanDrive().catch(() => {});
    if (seq !== playSeq) return;
    const g = fileOf(x.s, x.n);
    if (g && g.id !== f.id) return playFile(g, x, view, res);
    if (nowPlay && same(nowPlay, x) && !$('player').hidden) Player.close();
    say(`「${t}」在雲端找不到了，可能已經移走。`);
    return false;
  }
  const say = t => { flash(t, true); if (!$('player').hidden) Player.tell(t); };   // 播放器開著時會蓋住上面那條，在播放器裡也講
  async function startFile(f, x, view = path, res = null) {
    const seq = ++playSeq, name = x.n, title = label(name);
    const row = siblings(x, view).filter(y => fileOf(y.s, y.n)), at = row.findIndex(y => same(x, y));
    const hop = y => y && { title: label(y.n), go: () => playFile(fileOf(y.s, y.n), y, view) };
    const opts = {
      title, sub: row.length > 1 && at >= 0 ? `第 ${at + 1} 支，共 ${row.length} 支` : '', key: f.id + ':' + f.md5Checksum,
      res, prev: hop(row[at - 1]), next: at >= 0 ? hop(row[at + 1]) : null, refresh: streamReady, reach,
      onClose: () => { playSeq++; render(); }, onHome: () => { playSeq++; go([]); }
    };
    const pend = (r = res) => lsSet(LS.pend, { s: x.s, n: name, view, res: r, at: Date.now() });
    const have = oldCopy(f), old = have && !await reach() ? have : null;   // 雲端有新版、iPad 裡是舊版：連不上網路才播舊的
    if (seq !== playSeq) return;
    const use = old === null ? f : Object.assign({}, f, { id: old.id, md5Checksum: old.md5Checksum });
    if (!isCached(use)) {
      // 剩不到 10 分鐘就先自動換新（影片最長幾分鐘，避免播到一半斷掉），換完回來自動接著開這支
      // 正在存別的片就撐到剩 3 分鐘：換通行證要離開這一頁，下載會斷
      if (!token() || minsLeft() < (Object.keys(busy).length ? 3 : 10) && canSilent()) {
        const up = await reach();
        if (seq !== playSeq) return;
        if (!up && !token()) { flash('現在連不上網路，這支還沒存到 iPad，不能播。', true); return false; }
        if (up && canSilent()) { pend(); silentLogin(); return; }
      }
      if (!token()) { if (confirm('登入已過期，要播放還沒存到 iPad 的影片需要重新登入 Google。現在登入？')) { pend(); login(); } return false; }
      if (navigator.onLine === false) { flash('現在沒有網路，這支還沒存到 iPad，不能播。', true); return false; }
      // 沒存過的片：經 service worker 串流，點了馬上播，不先下載
      // 先問雲端這支還在不在、有沒有換過，順便確認 Google 還認這個登入（token 可能提早失效，App 只看到期時間會誤判）。
      // 5 分鐘內確認過登入就不等它回答，先開片；回答說換過了再換上新的
      const wait = Date.now() - authOkAt > 300000, ask = fileNow(f), st = wait ? await ask : 'ok';
      if (seq !== playSeq) return;
      if (st === 'new') return startFile(f, x, view, res);
      if (st === 'gone') return replaced(f, x, view, res, seq);
      if (!wait) ask.then(s => { if (seq !== playSeq) return; if (s === 'new') playFile(f, x, view, res); else if (s === 'gone') replaced(f, x, view, res, seq); });
      if (st === 'login') {
        if (canSilent()) { pend(); silentLogin(); return; }
        updateHeader(); if (confirm('登入已失效，要播放還沒存到 iPad 的影片需要重新登入 Google。現在登入？')) { pend(); login(); } return false;
      }
      const ready = await streamReady();
      if (seq !== playSeq) return;
      if (ready) {
        const src = new URL('stream/' + encodeURIComponent(f.id) + '?size=' + (f.size || 0) + '&md5=' + encodeURIComponent(f.md5Checksum || ''), location.href).href;
        openPlayer(Object.assign(opts, {
          src, stream: true,
          // 播到一半斷掉、原因是登入過期（暫停講解很久才會遇到）：換一張回到同一秒。Google 不肯自動換，就等老師點畫面再去手動登入
          relogin: async (r, { tap, check }) => {
            if (token() && (!check || await authAlive())) return false;
            if (seq !== playSeq || !tap && !canSilent()) return null;
            if (!await reach()) return false;   // 網路還不通：留在這裡繼續重試
            if (seq !== playSeq) return null;
            pend(r); if (canSilent()) silentLogin(); else login();
            return true;
          },
          onError: mid => token() ? (mid ? '影片播放中斷。' : '這支影片載入不了。') + '點畫面再試一次。' : mid ? '登入到期了。點畫面重新登入，登入後回到這一秒。' : '登入已過期，請關閉後按右上「登入 Google」。'
        }), x, view);
        return;
      }
      // 退路：SW 裝不起來或沒回應，先下載整支再播
      if (!await download(f, title)) return false;
      if (seq !== playSeq) return;
    }
    const c = await caches.open(VCACHE);
    const r = await c.match(vkey(use));
    if (!r) { cached.delete(use.id + '|' + use.md5Checksum); render(); flash('這支存的檔案不見了，再點一次會從雲端播。', true); return false; }
    // 由 service worker 從存好的檔案一段一段給（離線也行）；它沒在管這一頁才退回 blob: 網址（WebKit 用 blob: 跳轉偶爾卡死）
    let url = vkey(use).replace('/__video/', '/saved/');
    const ready = navigator.serviceWorker && navigator.serviceWorker.controller && await Promise.race([fetch(url, { headers: { Range: 'bytes=0-1' } }).then(r => r.status === 206, () => false), nap(1500)]);
    if (!ready) url = URL.createObjectURL(await r.blob());
    if (seq !== playSeq) { if (!ready) URL.revokeObjectURL(url); return; }
    openPlayer(Object.assign(opts, { src: url, key: use.id + ':' + use.md5Checksum }), x, view);
  }

  // ---------- 管理頁 ----------
  const mb = b => (b / 1048576).toFixed(b > 1e9 ? 0 : 1) + ' MB';
  const openG = new Set();   // 管理頁展開著的章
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
        const md = new URL(k.url).searchParams.get('md5') || '', key = KEYS.get(id) || (meta[id] && meta[id].k), f = MAP && MAP.files[key];
        rows.push({ id, url: k.url, name: (meta[id] && meta[id].name) || id, size: (meta[id] && meta[id].size) || 0, tag: !MAP ? '' : !f ? '雲端已移走' : f.id !== id || f.md5Checksum !== md ? '舊版' : '', f, leaf: LEAF.get(key) });
      }
    }
    // 依課程順序一章一組，可以整章刪；一支片放在兩章的（目錄有三百多支），歸到存得比較多的那一章
    const order = new Map(), n = {}, groups = new Map(), nm = p => p.join(' › ');
    const walk = (t, p) => { if (Array.isArray(t)) order.set(nm(p), order.size); else for (const [k, v] of Object.entries(t)) walk(v, [...p, k]); }; walk(TREE, []);
    for (const r of rows) for (const p of r.leaf ? r.leaf.ps : []) n[nm(p)] = (n[nm(p)] || 0) + 1;
    for (const r of rows) r.g = r.leaf ? r.leaf.ps.map(nm).reduce((a, b) => n[b] > n[a] ? b : a) : '不在目錄上的';
    const no = r => order.has(r.g) ? order.get(r.g) : 1e9;
    rows.sort((a, b) => no(a) - no(b) || a.name.localeCompare(b.name, 'zh-Hant'));
    for (const r of rows) { if (!groups.has(r.g)) groups.set(r.g, []); groups.get(r.g).push(r); }
    const sum = l => l.reduce((a, r) => a + r.size, 0);
    const olds = rows.filter(r => r.tag === '舊版' && !isCached(r.f)), shell = 'caches' in window ? (await caches.keys()).find(k => k.startsWith('shell-')) : '';
    if (path !== 'manage') return;
    const used = sum(rows);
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
        ${many || olds.length ? `<p>${many ? '正在存，請停在這個 App。' : `有 ${olds.length} 支雲端已經換過新版。沒有網路時會播這裡的舊版。`}</p><div class="toolbar"><button class="btn ${many ? 'del' : ''}" id="bNewer">${many ? '✕ 停止下載' : `⬇ 全部換成新版（${mb(olds.reduce((a, r) => a + (r.f.size || 0), 0))}）`}</button></div>` : ''}
        ${rows.length ? [...groups].map(([g, l]) => `<details data-g="${esc(g)}"${openG.has(g) ? ' open' : ''}><summary class="row"><span class="nm">${esc(g)}</span><span class="sz">${l.length} 支　${mb(sum(l))}</span><button class="btn del" data-delg="${esc(g)}">整章刪除</button></summary>${l.map(r => `<div class="row"><span class="nm">${esc(r.name)}${r.tag ? ` <span class="chip new">${r.tag}</span>` : ''}</span><span class="sz">${r.size ? mb(r.size) : ''}</span><button class="btn del" data-del="${esc(r.url)}" data-name="${esc(r.name)}">刪除</button></div>`).join('')}</details>`).join('') : '<p>還沒有下載任何影片。</p>'}
      </div>
      <div class="panel"><h2>版本</h2><p>App：${esc((shell || '').slice(6) || '未存')}　目錄產生時間：${esc(CAT.built || '')}</p></div>`;
    m.querySelectorAll('details').forEach(d => d.ontoggle = () => d.open ? openG.add(d.dataset.g) : openG.delete(d.dataset.g));
    const wipe = async l => {
      const c = await caches.open(VCACHE), me = lsGet(LS.meta, {});
      for (const r of l) { await c.delete(r.url); delete me[r.id]; }
      lsSet(LS.meta, me); await loadCachedSet(); renderManage();
    };
    m.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { if (confirm(`確定刪除「${b.dataset.name}」？之後要播需要重新下載。`)) wipe(rows.filter(r => r.url === b.dataset.del)); });
    m.querySelectorAll('[data-delg]').forEach(b => b.onclick = e => {
      e.preventDefault(); const l = groups.get(b.dataset.delg), two = l.filter(r => r.leaf && r.leaf.ps.length > 1).length;
      if (confirm(`確定刪除「${b.dataset.delg}」存在 iPad 的 ${l.length} 支（${mb(sum(l))}）？${two ? `其中 ${two} 支別章也有，會一起刪掉。` : ''}之後要播需要重新下載。`)) wipe(l);
    });
    if ($('bNewer')) $('bNewer').onclick = () => many ? stopMany() : downloadMany([...new Map(olds.map(r => [r.f.id, r.f])).values()]);
    if ($('bDelAll')) $('bDelAll').onclick = async () => {
      if (!confirm(`確定刪除全部 ${rows.length} 支已下載的影片（${mb(used)}）？之後要播需要重新下載。`)) return;
      await caches.delete(VCACHE); lsSet(LS.meta, {});
      await loadCachedSet(); renderManage();
    };
    $('bRescan').onclick = () => token() ? scanDrive().catch(onErr) : goLogin();
    if ($('bLogout')) $('bLogout').onclick = () => { logout(); renderManage(); };
    if ($('bLogin2')) $('bLogin2').onclick = goLogin;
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
    const n = CAT ? marks(LS.list).length : 0; $('listN').textContent = n ? ` ${n}` : '';
  }

  // ---------- 啟動 ----------
  async function init() {
    if ('serviceWorker' in navigator && QS.get('nosw') !== '1') swReg = navigator.serviceWorker.register('sw.js').catch(() => null);
    if (swReg) { claimPage().catch(() => {}); navigator.serviceWorker.onmessage = e => { if (e.data && e.data.type === 'need-login') Player.needLogin(); }; }
    Player.bind();
    $('bHome').onclick = () => go([]);
    $('bBack').onclick = goBack;
    $('bFind').onclick = () => { if (path !== 'find') go('find'); $('q').focus(); $('q').select(); };
    $('bList').onclick = () => go('list');
    $('bLogin').onclick = goLogin;
    $('bManage').onclick = () => go('manage');
    $('bDev').onclick = () => $('devFile').click();
    $('devFile').onchange = e => {
      const f = e.target.files[0]; if (!f) return;
      nowPlay = null;
      Player.open({ title: '🧪 ' + f.name, src: URL.createObjectURL(f), key: 'dev:' + f.name + ':' + f.size, onClose: () => render(), onHome: () => go([]) });
      e.target.value = '';
    };
    const cardLeaf = el => { const d = el.closest('[data-play]').dataset; return { s: d.subj, n: d.play }; };
    const cardFile = el => { const x = cardLeaf(el); return fileOf(x.s, x.n); };
    // 連點兩下時，第二下會落在剛換上來的畫面上（關掉影片又點到下面那支、進一層變進兩層）：
    // 上一下點擊換了畫面，0.35 秒內又點在同一個位置的不算；換位置點的照算，熟路徑時可以點很快
    let shown = false, swapAt = 0, tapX = -99, tapY = -99, tapAt = 0;
    new MutationObserver(() => { const on = !$('player').hidden; if (on !== shown) { shown = on; swapAt = Date.now(); } }).observe($('player'), { attributes: true, attributeFilter: ['hidden'] });
    document.addEventListener('click', e => {
      if (!e.detail && !e.clientX && !e.clientY) return;   // 鍵盤或程式觸發的
      const near = Math.hypot(e.clientX - tapX, e.clientY - tapY) < 48, t = Date.now();
      if (near && ((swapAt >= tapAt && t - swapAt < 350) || (wentAt >= tapAt && t - wentAt < 350 && e.target.closest('main')))) { e.stopPropagation(); e.preventDefault(); return; }
      tapX = e.clientX; tapY = e.clientY; tapAt = t;
    }, true);
    document.body.addEventListener('click', e => {
      const up = e.target.closest('[data-up]'); if (up) return moveUp(+up.dataset.up);
      const st = e.target.closest('[data-star]');
      if (st) {
        const x = cardLeaf(st); toggleList(x);
        if (path === 'list') return render();
        const on = inList(x); st.classList.toggle('on', on); st.textContent = on ? '★' : '☆'; st.setAttribute('aria-label', on ? '從課堂清單拿掉' : '加入課堂清單');
        return;
      }
      const g = e.target.closest('[data-go]'); if (g) return go(JSON.parse(g.dataset.go));
      if (e.target.closest('[data-update]')) return updateList();
      const cx = e.target.closest('[data-cancel]');
      if (cx) { const f = cardFile(cx); if (f && ctl[f.id]) ctl[f.id].abort(); return; }
      const us = e.target.closest('[data-unsave]');
      if (us) {
        const name = us.closest('[data-play]').dataset.play, f = cardFile(us);
        if (f && confirm(`把「${label(name)}」從 iPad 刪掉？之後有網路照樣可以直接播。`)) removeDownload(f).then(() => { flash(`已從 iPad 刪除「${label(name)}」。`, false, true); render(); });
        return;
      }
      const sv = e.target.closest('[data-save]');
      if (sv) {   // 單支「存到 iPad」：只下載不播
        const f = cardFile(sv);
        if (f) download(f).then(ok => { if (ok) flash('已存到 iPad，之後沒網路也能播。', false, true); if ($('player').hidden) render(); });
        return;
      }
      const c = e.target.closest('[data-play]');
      if (c && !c.classList.contains('off')) {
        const f = cardFile(c);
        if (!f) { if (!MAP) { if (confirm('要先登入 Google 才能播影片。現在登入？')) goLogin(); } else updateList(); return; }
        playFile(f, cardLeaf(c));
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
    const here = lsGet(LS.here, null), back = !fresh && here && Date.now() - here.at < 1800e3 ? here : null;
    if (back && Array.isArray(path) && !path.length && okPath(back.path)) { path = back.path; findQ = back.q || ''; }
    go(okPath(path) ? path : []);
    if (back && back.play && back.play.res && !lsGet(LS.pend, null)) lsSet(LS.pend, Object.assign({}, back.play, { at: Date.now() }));
    window.addEventListener('pagehide', saveHere);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveHere(); });
    for (const n of ['online', 'offline']) window.addEventListener(n, () => { if ($('player').hidden) render(); });
    // 從背景回到 App：通行證快到期就趁沒在播、沒在下載時換好，上課中不會斷
    document.addEventListener('visibilitychange', () => {
      const idle = () => document.visibilityState === 'visible' && $('player').hidden && !opening && !Object.keys(busy).length && !scanning && document.activeElement !== $('q') && minsLeft() < 10 && canSilent();
      if (idle()) reach().then(up => { if (up && idle()) silentLogin(); });
      else if (document.visibilityState === 'visible') checkNew();
    });

    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

    // 記下登入的帳號（只存在這台 iPad），自動續登入時告訴 Google 是哪個帳號
    if (token() && (fresh || !lsGet(LS.acct, null)))
      fetch(API + '/drive/v3/about?fields=user(emailAddress)', { headers: { Authorization: 'Bearer ' + token() } })
        .then(r => r.ok ? r.json() : null).then(j => { if (j && j.user && j.user.emailAddress) lsSet(LS.acct, j.user.emailAddress); }).catch(() => {});
    // 打開 App 時通行證沒了或剩不到 20 分鐘：先自動換新（上課前打開就換好，整堂課不會斷）
    if (!fresh && minsLeft() < 20 && canSilent()) {
      if (await reach()) { if ($('player').hidden) { silentLogin(); return; } }
      else if (!token()) flash('現在連不上網路。存在 iPad 的影片照樣能播。', true);
    }
    // 剛換完通行證回來：接著開剛剛點的那支
    const pend = lsGet(LS.pend, null); if (token()) localStorage.removeItem(LS.pend);   // 還沒登入就留著，手動登入回來再開（3 分鐘內）
    started = true;
    if (pend && (fresh || pend.res) && Date.now() - pend.at < 180000 && pend.n) {
      const x = leafOf(pend), f = x && fileOf(x.s, x.n); if (f && (fresh || isCached(f) || (token() && navigator.onLine !== false))) playFile(f, x, pend.view, pend.res);
    }
    if (token() && (fresh || mapStale())) scanDrive().catch(onErr);
    else if (token()) checkNew();
    else if (!token() && !MAP) flash('第一次使用：按右上「登入 Google」讀取雲端的動畫清單。');
  }
  init().catch(onErr);
})();
