// 播放器：只播片頭與片尾之間那一段，右上疊黑框。
// 片頭片尾偵測照 work/20261118-2257-一對一教學App/detect.py：
//   畫面縮成 96x54 灰階，取四個角落各一小塊；最小值 >= 235 算「純白」（片頭 Logo、片尾白底），
//   平均亮度 > 200 算還在淡出。
//   start = 片頭白底結束後、角落平均亮度掉到 200 以下的時間點（detect.py 的 intro_fade_end）
//   end   = 片尾白底開始的時間點（detect.py 的 outro_white_start）；片尾問候語念在白底上，白底一出現就停。
(function () {
  const W = 96, H = 54;
  const MASK = { l: 0.843, t: 0.041, w: 0.123, h: 0.104 };   // 右上浮水印，相對影片畫面
  const SEG_VER = 2;                                          // 偵測演算法版本，改演算法時加 1 讓舊快取失效
  // 還沒偵測過的片先用經驗值開播，背景算出精確值再換上：
  //   全部成片片頭 Logo 約 4 秒；片尾白底實測在結尾前 3～9 秒，先保守停在結尾前 8 秒（寧可早停，不播到片尾問候）
  const GUESS_START = 4.1, GUESS_TAIL = 8;

  // ---------- 偵測 ----------
  function cornerStats(ctx) {
    const d = ctx.getImageData(0, 0, W, H).data;
    // 同 detect.py：a[2:8,2:12]、a[2:8,-12:-2]、a[-8:-2,2:12]、a[-8:-2,-12:-2]
    const boxes = [[2, 8, 2, 12], [2, 8, W - 12, W - 2], [H - 8, H - 2, 2, 12], [H - 8, H - 2, W - 12, W - 2]];
    let mn = 255, sum = 0, n = 0, h = 0;
    for (const [y0, y1, x0, x1] of boxes)
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4;
          // detect.py 的 ffmpeg gray 是全範圍（實測片頭白底約 253），canvas 也是全範圍，門檻直接沿用 235／200
          const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          if (g < mn) mn = g; sum += g; n++;
        }
    for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 7 + d[i + 2] * 13) | 0;   // 整張圖的指紋
    return { sig: h, white: mn >= 235, mean: sum / n, min: mn, blank: !d[(5 * W + 5) * 4 + 3] };   // blank：透明＝影片還沒畫出來
  }

  // WebKit 播已存的檔案時，跳轉偶爾卡死：資料都在（readyState >= 2）卻永遠不發 seeked，再跳也沒用，只能換一個新的 <video>
  function seekTo(v, t) {
    return new Promise((res, rej) => {
      let n = 0;
      const end = f => { clearTimeout(to); clearInterval(chk); v.removeEventListener('seeked', ok); f(); };
      const ok = () => end(res);
      const to = setTimeout(() => end(() => rej(new Error('seek 逾時'))), 20000);   // 串流時主畫面也在抓資料，8 秒常不夠
      const chk = setInterval(() => { n = v.seeking && v.readyState >= 2 ? n + 1 : 0; if (n >= 5) end(() => rej(Object.assign(new Error('跳轉卡死'), { jam: true }))); }, 500);
      v.addEventListener('seeked', ok);
      v.currentTime = t;
    });
  }

  // stream=true 時影片是邊下載邊播的串流：只讀片頭幾秒與片尾十幾秒的片段，不預載整支
  async function detectSegment(src, stream) {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    let v = null, gone = false, again = 0, sig = null;         // gone：換片或關閉就停手，不留著佔網路與解碼器
    const free = () => { if (!v) return; v.removeAttribute('src'); v.load(); v.remove(); v = null; };
    stopDet = () => { gone = true; free(); };
    const make = async () => {
      free();
      const x = v = document.createElement('video');
      x.muted = true; x.playsInline = true; x.preload = stream ? 'metadata' : 'auto';
      x.setAttribute('playsinline', ''); x.setAttribute('muted', '');
      x.style.cssText = 'position:fixed;left:-9999px;top:0;width:96px;height:54px;opacity:0;pointer-events:none';
      document.body.appendChild(x);
      x.src = src;
      await new Promise((res, rej) => {
        if (x.readyState >= 1) return res();
        x.addEventListener('loadedmetadata', res, { once: true });
        x.addEventListener('error', () => rej(new Error('影片載入失敗')), { once: true });
        setTimeout(() => rej(new Error('影片載入逾時')), 15000);
      });
      // iPad Safari：沒播過的影片有時 drawImage 是空的，先播一下再暫停
      await Promise.race([x.play().catch(() => {}), sleep(2000)]); x.pause();
      if (gone) throw new Error('已換片');
    };
    try {
      await make();
      const dur = v.duration;
      if (!isFinite(dur) || dur <= 0) throw new Error('讀不到片長');
      const sample = async t => {
        t = Math.max(0, Math.min(dur - 0.05, t)); let waited = false;
        for (;;) {
          if (gone) throw new Error('已換片');
          try { await seekTo(v, t); break; }
          catch (e) { if (gone || !e.jam || ++again > 6) throw e; await make(); }
        }
        // 不准自動播放時（省電模式等），WebKit 第一次跳轉抓到的是透明的空畫面，不能當成「不是白底」：
        // 先等它畫出來，等不到就挪 0.1 秒再抓；還是空的就放棄這次，不下結論
        for (let k = 0; k < 40; k++) {
          if (gone) throw new Error('已換片');
          ctx.clearRect(0, 0, W, H); ctx.drawImage(v, 0, 0, W, H);
          const s = cornerStats(ctx);
          if (!s.blank) {
            // 跟上一次抓的一模一樣：可能真的沒變，也可能畫面還沒換過來，等一下再抓一次
            const same = s.sig === sig && !waited; sig = s.sig;
            if (same) { waited = true; await sleep(80); continue; }
            return s;
          }
          if (k === 5) await seekTo(v, t > 1 ? t - 0.1 : t + 0.1);
          await sleep(50);
        }
        throw new Error('抓不到畫面');
      };
      const done = s => !s.white && s.mean <= 200;   // 片頭淡出結束
      // 跳轉完成了、畫出來的偶爾還是上一格（實測把片頭 4.08 秒找成 4.27、或整個漏掉片尾）：
      // 二分到 0.03 秒之後兩側各再看一次，對不上就把範圍放寬重找。past(畫面) 在 lo 是假、在 hi 是真，回傳 hi
      const edge = async (lo, hi, past) => {
        for (let k = 0; ; k++) {
          let a = lo, b = hi;
          while (b - a > 0.03) { const m = (a + b) / 2; if (past(await sample(m))) b = m; else a = m; }
          if (k >= 4 || !past(await sample(a)) && past(await sample(b))) return b;
          const w = 0.25 * 2 ** k; lo = Math.max(0, lo - w); hi = Math.min(dur - 0.05, hi + w);
        }
      };
      const white = async (t, t2) => (await sample(t)).white || (await sample(t2)).white;   // 「不是白底」要看兩格才算數

      // 片頭：0 起每 0.25 秒往後找，最多 30 秒
      let start = 0, introFound = false;
      if (await white(0, 0.2)) {
        let prev = 0, from = 0.25;
        // 片頭幾乎都是 4.04～4.08 秒：3.75 秒還沒完就從那裡找起，少跳十幾次（串流時每跳一次就是一次連線）
        if (dur > 20 && !done(await sample(3.75))) { prev = 3.75; from = 4; }
        for (let t = from; t <= Math.min(30, dur / 2); t += 0.25) {
          if (done(await sample(t))) {
            start = await edge(prev, t, done); introFound = true; break;
          }
          prev = t;
        }
      }

      // 片尾：從尾端往前每 0.5 秒找，找到第一個「不是白底」的點，最多 60 秒
      let end = dur, outroFound = false;
      if (await white(dur - 0.05, dur - 0.25)) {
        let prev = dur - 0.05, from = dur - 0.5;
        // 片尾白底量過 4.9～6.5 秒：結尾前 4.5 秒已經是白的，就從那裡往前找
        if (dur > 20 && (await sample(dur - 4.5)).white) { prev = dur - 4.5; from = dur - 5; }
        for (let t = from; t >= Math.max(start + 1, dur - 60); t -= 0.5) {
          if (!(await sample(t)).white) {
            end = await edge(t, prev, s => s.white); outroFound = true; break;
          }
          prev = t;
        }
      }
      if (end - start < 3) throw new Error('偵測出的片段太短');
      return { v: SEG_VER, start: +start.toFixed(2), end: +end.toFixed(2), dur: +dur.toFixed(2), introFound, outroFound };
    } finally {
      if (!gone) free();
    }
  }

  // 片尾淡成白底約 0.2～0.35 秒、旁白在那之前就結束（7 支實測）：提早 0.45 秒停，停住的畫面才是完整的最後一張
  const FADE = 0.45;
  const trim = s => s.outroFound ? Object.assign({}, s, { end: s.end - FADE }) : s;
  function savedSegment(key) {
    try {
      const s = JSON.parse(localStorage.getItem('seg:' + key) || 'null');
      // 第 1 版可能把空畫面誤判成「沒有片頭片尾」：兩頭都找到的才沿用，其餘重算
      if (s && (s.v === SEG_VER || s.v === 1 && s.introFound && s.outroFound)) return trim(s);
    } catch (e) {}
    return null;
  }
  async function getSegment(key, src, stream) {
    const old = savedSegment(key); if (old) return old;
    const s = await detectSegment(src, stream);
    try { localStorage.setItem('seg:' + key, JSON.stringify(s)); } catch (e) {}
    return trim(s);
  }

  // ---------- 播放器 ----------
  const $ = id => document.getElementById(id);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let stopDet = null;                              // 停掉正在背景跑的片頭片尾偵測
  let cur = null;                                  // 這次開片的參數（open 的 opts）
  let seg = null, url = null, raf = 0;
  let want = null;                                 // 正在跳往的時間；沒在跳轉時是 null
  let lastT = 0, playing = false;                  // 最後播到哪、老師要的是播還是停（斷線接回用）
  let retry = 0, dead = false, failed = false, atGuessEnd = 0;         // atGuessEnd：停在預估結尾的時刻
  const fmt = s => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const lsNum = (k, d) => { try { const x = localStorage.getItem(k); return x !== null && isFinite(+x) ? +x : d; } catch (e) { return d; } };
  const lsPut = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };

  // 影片實際顯示區（object-fit: contain 之後）
  function videoRect() {
    const v = $('vid'), st = $('stage'), vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return null;
    const bw = st.clientWidth, bh = st.clientHeight, k = Math.min(bw / vw, bh / vh), w = vw * k, h = vh * k;
    return { x: (bw - w) / 2, y: (bh - h) / 2, w, h };
  }
  function placeMask() {
    const m = $('mask'), r = videoRect();
    if (!r) { m.style.display = 'none'; return; }
    Object.assign(m.style, {
      left: (r.x + MASK.l * r.w) + 'px', top: (r.y + MASK.t * r.h) + 'px',
      width: (MASK.w * r.w) + 'px', height: (MASK.h * r.h) + 'px',
      display: $('cMask').checked && $('vid').style.visibility !== 'hidden' ? 'block' : 'none'
    });
    drawInk();
  }

  const clampT = t => Math.max(seg.start, Math.min(seg.end, t));
  // 斷線到接回之間，影片自己的時間與播放狀態都不可信（重載時會變 0、變暫停），一律看 lastT 與 playing
  const broken = () => recovering || dead || !!$('vid').error;
  const now = () => want !== null ? want : broken() && lastT ? lastT : $('vid').currentTime;
  const isOn = () => recovering ? playing : !dead && !$('vid').paused;

  function render() {
    const v = $('vid');
    if (!seg) return;
    const len = seg.end - seg.start, t = now(), pc = x => Math.max(0, Math.min(1, (x - seg.start) / len)) * 100;
    $('barFill').style.width = pc(t) + '%';
    $('barKnob').style.left = pc(t) + '%';
    let buf = t; for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= t + 0.5 && v.buffered.end(i) > buf) buf = v.buffered.end(i);
    $('barBuf').style.width = pc(buf) + '%';
    $('tNow').textContent = fmt(t - seg.start);
    $('tAll').textContent = fmt(len);
    const on = isOn();
    $('cPlay').classList.toggle('on', on);
    $('cPlay').setAttribute('aria-label', on ? '暫停' : '播放');
  }

  function tick() {
    const v = $('vid');
    if (seg && !v.paused && !v.seeking && !broken()) {
      lastT = v.currentTime;
      if (v.currentTime >= seg.end - 0.04) finish();
      else if (v.currentTime < seg.start - 0.2) v.currentTime = seg.start;
    }
    render();
    raf = requestAnimationFrame(tick);
  }

  const TAP = '準備好了，按 ▶ 開始';
  function msg(t) { const m = $('pMsg'); m.hidden = !t; m.textContent = t || ''; }
  function note(t) { const n = $('pNote'); n.textContent = t || ''; n.hidden = !t; }

  let tellT = 0;
  function tell(t) { note(t); clearTimeout(tellT); tellT = setTimeout(() => { if ($('pNote').textContent === t) note(''); }, 8000); }

  function segNote(s) {
    const notes = [];
    if (!s.introFound) notes.push('沒找到片頭');
    if (!s.outroFound) notes.push('沒找到片尾');
    return notes.length ? notes.join('、') + '，這段照原片播。' : '';
  }

  // ---------- 控制列：播放時 3 秒沒動作就收起，暫停時一直在 ----------
  let idleT = 0, dragging = false;
  const AUTOHIDE = () => $('cHide').checked;
  function wake() {
    const p = $('player'); p.classList.remove('idle');
    clearTimeout(idleT);
    idleT = setTimeout(() => {
      if (!$('vid').paused && !dragging && !popOpen() && !inkOn && AUTOHIDE()) p.classList.add('idle');
    }, 3000);
  }
  const popOpen = () => !$('popRate').hidden || !$('popVol').hidden;
  function pop(id) {                               // 一次只開一個小視窗；再按一次就關
    for (const x of ['popRate', 'popVol']) $(x).hidden = x !== id || !$(x).hidden;
    wake();
  }

  // ---------- 播放／暫停／跳轉 ----------
  function play() {
    const v = $('vid'); if (failed && cur) { open(cur); return; }   // 一開始就載入不了：點畫面從頭再開
    if (!seg) return;
    if (dead) { retry = 0; playing = true; clearInk(); recover(true); return; }
    clearInk(); setInk(false); $('pEnd').hidden = true; atGuessEnd = 0;
    if (vol !== 100 && !wired) wireAudio();        // 上次調過音量：第一次按 ▶ 時套用
    if (now() >= seg.end - 0.1) seekTime(seg.start);
    playing = true; if (!recovering) v.play().catch(() => {}); wake();   // 重連中：接回後那邊會播
  }
  function pause() { playing = false; $('vid').pause(); wake(); savePos(); }
  function toggle() { if (dead || failed || !isOn()) play(); else pause(); }
  function finish() {
    const v = $('vid'); v.pause(); v.currentTime = seg.end; playing = false; atGuessEnd = seg.guess ? Date.now() : 0;
    dropPos(cur.key);
    $('eNext').hidden = !cur.next;
    if (cur.next) $('eNextT').textContent = cur.next.title;
    $('pEnd').hidden = false; wake();
  }
  // 連點 ±10 秒：前一次跳轉還沒完成時，從「要去的時間」往下加，不從還沒更新的 currentTime 算，每一下才都算到
  function seekTime(t) { const v = $('vid'); want = clampT(t); lastT = want; v.currentTime = want; $('pEnd').hidden = true; clearInk(); render(); }
  function seekRel(d) { if (!seg) return; seekTime(now() + d); wake(); }

  const RATES = [0.75, 1, 1.25, 1.5];
  let rate = 1;                                    // 換片時沿用，重開 App 回到 1 倍
  function setRate(r) {
    rate = r; const v = $('vid'); v.defaultPlaybackRate = r; v.playbackRate = r; v.preservesPitch = true;
    $('cRate').textContent = r + '×';
    document.querySelectorAll('[data-rate]').forEach(b => b.classList.toggle('sel', +b.dataset.rate === r));
  }

  // ---------- 上次看到哪 ----------
  const POS = 'pos';
  const posAll = () => { try { return JSON.parse(localStorage.getItem(POS)) || {}; } catch (e) { return {}; } };
  function dropPos(k) { const a = posAll(); if (a[k]) { delete a[k]; lsPut(POS, JSON.stringify(a)); } }
  function savePos() {
    if (!seg || !cur) return;
    const t = now(), a = posAll();
    if (t < seg.start + 10 || t > seg.end - 10) return;
    a[cur.key] = { t: +t.toFixed(1), at: Date.now() };
    const ks = Object.keys(a); if (ks.length > 200) ks.sort((x, y) => a[x].at - a[y].at).slice(0, ks.length - 200).forEach(k => delete a[k]);
    lsPut(POS, JSON.stringify(a));
  }
  let resT = 0;
  function offerResume(t) {                        // 一律從頭播，上次的位置給一顆按鈕，8 秒後自己消失
    const b = $('pResume'); clearTimeout(resT);
    b.hidden = !t; if (!t) return;
    b.textContent = '從上次的 ' + fmt(t - seg.start) + ' 接著播';
    b.onclick = () => { b.hidden = true; seekTime(t); play(); };
    resT = setTimeout(() => { b.hidden = true; }, 8000);
  }

  // ---------- 螢幕不要睡著（暫停講解時 iPad 才不會自己關螢幕） ----------
  let lock = null, holding = false;                // holding：正在存影片，螢幕一睡下載就斷
  async function keepAwake(on) {
    try {
      if (!on) { if (holding) return; const l = lock; lock = null; if (l) await l.release(); return; }
      if (!navigator.wakeLock || document.visibilityState !== 'visible' || (lock && !lock.released)) return;
      lock = await navigator.wakeLock.request('screen');
      if (!cur && !holding) keepAwake(false);      // 等待期間已經關掉播放器
    } catch (e) { /* 不支援或被系統拒絕：照系統設定睡 */ }
  }

  function hold(on) { if (holding === on) return; holding = on; keepAwake(on || !!cur); }

  // ---------- 開片 ----------
  // 跳到 t 之前先藏起影片：不然載入時會露出第 0 秒的片頭 Logo（上課畫面不放片頭）
  let loadNo = 0, giveUp = null;                   // 第幾次載入；giveUp 讓換片、關閉時不用等舊的
  async function loadAt(src, pickT, strict) {      // strict：接回斷線時用，跳不到原位置就算失敗
    const v = $('vid'), no = ++loadNo; if (giveUp) giveUp();
    v.style.visibility = 'hidden'; $('mask').style.display = 'none';
    let off;
    try {
      await new Promise((res, rej) => {
        const bad = () => rej(new Error('影片載入失敗')), to = setTimeout(bad, 20000);   // 網路卡住、沒成功也沒報錯
        off = () => { clearTimeout(to); v.removeEventListener('loadedmetadata', res); v.removeEventListener('error', bad); if (giveUp === bad) giveUp = null; };
        v.addEventListener('loadedmetadata', res); v.addEventListener('error', bad); giveUp = bad;
        v.src = src;
      });
    } catch (e) { if (no !== loadNo) return false; throw e; } finally { off(); }
    if (no !== loadNo) return false;
    const t = pickT(v.duration);
    v.playbackRate = rate;
    v.currentTime = t;
    await new Promise(res => {
      const done = () => { clearTimeout(to); v.removeEventListener('seeked', done); v.removeEventListener('error', done); if (giveUp === done) giveUp = null; res(); };
      const to = setTimeout(done, strict ? 8000 : 4000);
      v.addEventListener('seeked', done); v.addEventListener('error', done); giveUp = done;
    });
    if (no !== loadNo) return false;
    if (v.error || (strict && v.readyState < 2)) throw new Error('影片載入失敗');
    const show = () => { v.style.visibility = ''; placeMask(); };
    if (v.currentTime >= seg.start - 0.3) show();
    else v.addEventListener('timeupdate', function f() {
      if (no !== loadNo || v.currentTime >= seg.start - 0.3) { v.removeEventListener('timeupdate', f); if (no === loadNo) show(); }
    });
    return true;
  }

  // 開片流程（下載好的 blob 與串流都走這條）：
  //   已有偵測結果 → 直接用精確範圍播；
  //   沒有 → 先用經驗值（4.1 秒起、結尾前 8 秒停）馬上開播，另一個隱藏 video 在背景算精確值，算好就換上並存起來。
  // opts：relogin（登入過期時換一張再回到這一秒）、title, sub（第幾支）, src, key, stream, prev/next {title, go}, onClose, onHome, onError, refresh（重交登入給串流代理），
  //   res {t, ink}：App 被系統清掉後重開，停在當時那一秒、畫記還在，等老師按播放
  async function open(opts) {
    close(true);
    cur = opts; const { src, key, stream } = opts;
    url = src; retry = 0; dead = false; failed = false; noAuth = false; atGuessEnd = 0; playing = !opts.res || !!opts.res.play; lastT = 0;
    $('pTitle').textContent = opts.title;
    $('pSub').textContent = opts.sub || '';
    $('cPrev').disabled = !opts.prev; $('cNext').disabled = !opts.next;
    note(''); offerResume(0); $('pEnd').hidden = true;
    $('player').hidden = false;
    msg('載入中⋯'); wake(); keepAwake(true);
    const known = savedSegment(key);
    const t0 = Date.now(); let ok = false, over = false;                  // over：這次載入有結果了（開播或放棄）
    // 3 秒還沒開播就去問網路通不通，照實講，老師才知道要不要換一支（自己還是會一直試）
    if (stream && opts.reach) sleep(3000).then(async () => {
      if (over || cur !== opts) return;
      const going = () => !over && cur === opts;
      let up = await opts.reach();
      if (going()) msg(up ? '網路很慢，還在載入⋯' : '現在連不上網路，還在試⋯ 存在 iPad 的影片可以馬上播。');
      while (!up && going()) { await sleep(2000); up = going() && await opts.reach(); if (up && going()) { msg('網路回來了，正在載入⋯'); if (giveUp) giveUp(); } }   // 一通就重抓，不等那條卡住的連線逾時
    });
    for (let i = 0; !ok; i++) {
      try {
        ok = await loadAt(src, dur => {
          seg = known || { start: Math.min(GUESS_START, dur / 4), end: Math.max(dur - GUESS_TAIL, dur / 2), guess: true };
          return opts.res ? clampT(opts.res.t) : seg.start;
        });
        if (!ok) return;                           // 載入期間已關閉或換片
      } catch (e) {
        if (url !== src) return;
        if (stream && opts.reach && !await opts.reach()) {   // 網路不通：一直等，通了就重抓，不放棄
          if (!await waitNet(opts, '現在連不上網路，還在試⋯ 存在 iPad 的影片可以馬上播。')) return;
          i = -1;
        }
        if (url !== src) return;
        if (!stream || i >= 2) { over = true; seg = null; failed = !src.startsWith('blob:'); msg((opts.onError && opts.onError()) || (failed ? '影片載入失敗。點畫面再試一次。' : '影片載入失敗，請關閉後再點一次。')); wake(); return; }
        await sleep(700 * Math.max(i, 0) + 300); if (url !== src) return;
        if (opts.refresh) await opts.refresh(); if (url !== src) return;
      }
    }
    over = true; if (known) note(segNote(seg));
    msg('');
    window.__seg = seg;   // 測試用
    if (opts.res) { strokes = (opts.res.ink || []).slice(); drawInk(); }
    const p = posAll()[key]; if (!opts.res && p && p.t > seg.start + 10 && p.t < seg.end - 10) offerResume(p.t);
    if (stream && playing && Date.now() - t0 > LATE) { playing = false; msg(TAP); }   // 等太久才開成：老師可能已經在講別的，不自己出聲
    if (playing) { try { await $('vid').play(); } catch (e) { if (url === src && e.name === 'NotAllowedError') { playing = false; msg(TAP); } } }   // 準備太久，瀏覽器不准自動出聲
    if (url !== src) return;
    cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); wake();
    if (known) return;
    getSegment(key, src, stream).then(s => {
      if (url !== src) return;
      seg = s; window.__seg = seg;
      note(segNote(s));
      const v = $('vid');
      if (want !== null) seekTime(want);            // 跳轉途中換成精確範圍：目標時間也夾進新範圍
      if (Date.now() - atGuessEnd < 3000 && s.end > v.currentTime + 0.5) play();   // 剛剛才停在保守的預設結尾：後面還有內容就接著播。停超過 3 秒，老師可能已經在講了，不再出聲
      else if (v.currentTime > s.end) finish();
      render();
    }).catch(() => { /* 偵測失敗：維持預設範圍（結尾前 8 秒停） */ });
  }

  // 等網路通：每 2 秒問一次。回 false＝等的途中關掉或換片了
  const LATE = 30000;                              // 等超過 30 秒才接上，就停著等老師按，不突然出聲
  async function waitNet(c, text) {
    msg(text); wake();
    do { await sleep(2000); if (cur !== c) return false; } while (!await c.reach());
    if (cur !== c) return false;
    msg('網路回來了，正在載入⋯'); return true;
  }

  // 串流中斷：記住播到哪，重新接上。網路不通就一直等；網路通卻連 3 次接不上，才請老師點畫面再試
  let recovering = false;
  async function recover(tap) {                    // tap：老師點畫面要求再試
    if (!cur || !seg || recovering) return;
    const src = url, c = cur;
    recovering = true; dead = false; const t0 = Date.now();
    try {
      while (retry < 3) {
        retry++; msg(c.stream ? '網路斷了一下，正在接回來⋯' : '正在接回來⋯');
        await sleep(700 * retry); if (url !== src) return;
        if (c.stream && c.reach && !await c.reach()) { if (cur !== c || !await waitNet(c, '現在連不上網路，一通就會回到這一秒。')) return; retry = 1; }
        if (url !== src) return;
        const go = c.relogin ? await c.relogin({ t: +(lastT || seg.start).toFixed(2), ink: strokes, play: playing }, { tap, check: noAuth || retry > 1 }) : false;
        if (url !== src) return;
        if (go) { msg('登入到期，正在換新，馬上回到這裡⋯'); return; }
        if (go === null) break;                    // 登入沒了又不能自動換：不用再試，直接請老師點
        if (c.refresh) await c.refresh(); if (url !== src) return;
        try { if (!await loadAt(src, () => clampT(lastT || seg.start), true)) return; } catch (e) { continue; }
        noAuth = false; msg('');
        if (playing && Date.now() - t0 > LATE) { playing = false; msg(TAP); }
        if (playing) $('vid').play().catch(() => {});
        return;
      }
      dead = true; msg((c.onError && c.onError(true)) || '影片播放中斷。點畫面再試一次。'); wake();
    } finally { recovering = false; }
  }

  // 每秒看一次：串流卡住 10 秒、連一點新資料都沒進來就當作斷線去接（iPad 的 Safari 斷線時常常只停在緩衝、不報錯）
  // 代理說登入失效時不用等滿 10 秒，卡 1 秒就去換（還有緩衝就先播完手上的）
  let jam = 0, stuck = 0, smooth = 0, seenBuf = 0, seenT = 0, noAuth = false;
  function watch() {
    const v = $('vid');
    if (!cur || !v.seeking || v.readyState < 2 || dragging) jam = 0;   // 跳轉卡死（見 seekTo）：同一支重新載入，回到要去的那一秒
    else if (++jam >= 3) { jam = 0; recover(); }
    if (!cur || !cur.stream || !seg || !playing || giveUp || recovering || dead) { stuck = smooth = 0; return; }
    let b = 0; for (let i = 0; i < v.buffered.length; i++) b += v.buffered.end(i) - v.buffered.start(i);
    const move = Math.abs(v.currentTime - seenT) > 0.2 && !v.seeking, more = Math.abs(b - seenBuf) > 0.05;
    seenT = v.currentTime; seenBuf = b;
    if (move && ++smooth >= 10) retry = 0;         // 順順播了 10 秒才算接穩，重試次數歸零
    if (move || more || v.paused) stuck = 0; else { smooth = 0; if (++stuck >= (noAuth ? 1 : 10)) { stuck = 0; recover(); } }
  }

  function close(silent) {
    const v = $('vid'), cb = cur;
    if (cur) savePos();
    if (stopDet) { stopDet(); stopDet = null; }
    url = null; cur = null; loadNo++; if (giveUp) giveUp(); recovering = false;
    v.pause(); v.removeAttribute('src'); v.load();
    cancelAnimationFrame(raf); clearTimeout(idleT); clearTimeout(resT); clearTimeout(waitT);
    if (cb && cb.src.startsWith('blob:')) URL.revokeObjectURL(cb.src);
    seg = null; want = null; playing = false;
    setInk(false); clearInk(); pop(null); clearTimeout(idleT);
    $('player').hidden = true;
    if (!silent) { keepAwake(false); if (cb && cb.onClose) cb.onClose(); }
  }

  async function hop(to) {                         // 上一支／下一支
    if (!to) return;
    savePos(); $('vid').pause(); $('pEnd').hidden = true; msg('載入中⋯');
    if (await to.go() === false) msg('');
  }

  // ---------- 畫記：暫停後直接在畫面上圈、寫；一播放或跳轉就清掉 ----------
  let inkOn = false, strokes = [], stroke = null, wiped = null, inkRaf = 0, color = '#ff3b30', penSeen = false, penAt = 0;
  function setInk(on) {
    if (on && !seg) return;
    if (on && !$('vid').paused) pause();
    if (on && Date.now() - penAt > 60e3) penSeen = false;   // 觸控筆一分鐘沒用（沒電、沒帶）：重開畫記就能改用手指
    inkOn = on; $('ink').classList.toggle('on', on);
    $('inkbar').hidden = !on; $('ctrl').hidden = on;
    if (on) { $('pEnd').hidden = true; pop(null); drawInk(); }
    else if (cur) wake();
  }
  function clearInk() { if (strokes.length || stroke || wiped) { strokes = []; stroke = wiped = null; drawInk(); } }
  // 座標存成「相對影片畫面」的比例，轉向或改尺寸後筆跡仍在原位。
  // 寫完的筆跡先畫在另一張底圖，寫字時只貼底圖再畫手上這一筆：每動一下就全部重畫的話，寫滿一面之後會跟不上筆
  const done = document.createElement('canvas');
  function line(g, s, r) {
    const P = s.p.map(([x, y]) => [r.x + x * r.w, r.y + y * r.h]);
    g.lineCap = g.lineJoin = 'round'; g.strokeStyle = s.c; g.lineWidth = Math.max(3, r.w * 0.0045);
    g.beginPath(); g.moveTo(P[0][0], P[0][1]);
    if (P.length === 1) g.lineTo(P[0][0] + 0.1, P[0][1]);
    for (let i = 1; i < P.length - 1; i++) g.quadraticCurveTo(P[i][0], P[i][1], (P[i][0] + P[i + 1][0]) / 2, (P[i][1] + P[i + 1][1]) / 2);
    if (P.length > 1) g.lineTo(P[P.length - 1][0], P[P.length - 1][1]);
    g.stroke();
  }
  const inkK = () => Math.min(2, window.devicePixelRatio || 1);
  function drawInk() {                             // 全部重畫：改尺寸、復原、清掉時用
    const c = $('ink'), st = $('stage'), r = videoRect(), k = inkK();
    const w = Math.round(st.clientWidth * k), h = Math.round(st.clientHeight * k);
    for (const x of [c, done]) if (x.width !== w || x.height !== h) { x.width = w; x.height = h; }
    const g = done.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, w, h); g.setTransform(k, 0, 0, k, 0, 0);
    if (r) for (const s of strokes) line(g, s, r);
    paintInk();
  }
  function paintInk() {                            // 底圖加上手上這一筆
    cancelAnimationFrame(inkRaf); inkRaf = 0;
    const c = $('ink'), r = videoRect(), k = inkK(), g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, c.width, c.height);
    $('iUndo').disabled = !strokes.length && !wiped; $('iClear').disabled = !strokes.length;
    if (!r) return;
    if (strokes.length) g.drawImage(done, 0, 0);
    g.setTransform(k, 0, 0, k, 0, 0); if (stroke) line(g, stroke, r);
  }
  function addStroke(s) {
    strokes.push(s); wiped = null;
    const g = done.getContext('2d'), k = inkK(), r = videoRect(); g.setTransform(k, 0, 0, k, 0, 0); if (r) line(g, s, r);
  }
  function bindInk() {
    const c = $('ink'); let pid = null, how = '';
    const pt = e => { const b = c.getBoundingClientRect(), r = videoRect(); return [(e.clientX - b.left - r.x) / r.w, (e.clientY - b.top - r.y) / r.h]; };
    c.addEventListener('pointerdown', e => {
      if (!inkOn || pid !== null && !(e.pointerType === 'pen' && how === 'touch')) return;   // 手掌比筆先碰到：筆一下來就換筆，手掌那一點丟掉
      if (e.pointerType === 'pen') { penSeen = true; penAt = Date.now(); }
      else if (penSeen && e.pointerType === 'touch') return;   // 用過觸控筆之後，手掌碰到不算
      pid = e.pointerId; how = e.pointerType; try { c.setPointerCapture(pid); } catch (x) {}
      stroke = { c: color, p: [pt(e)] }; paintInk();
    });
    c.addEventListener('pointermove', e => {
      if (e.pointerId !== pid || !stroke) return;
      for (const x of (e.getCoalescedEvents && e.getCoalescedEvents().length ? e.getCoalescedEvents() : [e])) stroke.p.push(pt(x));
      if (!inkRaf) inkRaf = requestAnimationFrame(paintInk);
    });
    const up = e => { if (e.pointerId !== pid) return; pid = null; if (stroke) { addStroke(stroke); stroke = null; paintInk(); } };
    c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
    document.querySelectorAll('[data-ink]').forEach(b => b.onclick = () => {
      color = b.dataset.ink; document.querySelectorAll('[data-ink]').forEach(x => x.classList.toggle('sel', x === b));
    });
    $('cInk').onclick = () => setInk(true);
    $('iUndo').onclick = () => { if (wiped) { strokes = wiped; wiped = null; } else strokes.pop(); drawInk(); };
    $('iClear').onclick = () => { const s = strokes; clearInk(); if (s.length) wiped = s; paintInk(); };   // 按錯了按「復原」整面回來
    $('iDone').onclick = () => setInk(false);      // 收起工具列，筆跡留著，按播放才清
    $('iPlay').onclick = play;
  }

  // ---------- 音量 ----------
  // iPad Safari 的 video.volume 是唯讀（永遠 1），只能接 Web Audio 的 GainNode 調。
  // 注意：影片一接上 AudioContext，聲音就只從 context 出；context 若被暫停會整個無聲，
  // 所以只在使用者點擊當下、確定 context 已在跑才接，接不上就退回 video.volume（電腦有效）。
  let actx = null, gain = null, wired = false;
  const VOL_KEY = 'vol';
  let vol = lsNum(VOL_KEY, 100);
  let muted = false;
  function applyVol() {
    const v = $('vid'), g = muted ? 0 : vol / 100;
    if (wired && gain) { gain.gain.value = g; v.volume = 1; v.muted = false; }
    else { v.volume = Math.min(1, g); v.muted = g === 0; }
    const off = muted || vol === 0;
    $('cVol').value = vol; $('vPct').textContent = off ? '靜音' : vol + '%';
    $('cMute').textContent = off ? '開聲音' : '靜音';
    $('cSound').classList.toggle('off', off);
  }
  function wireAudio() {   // 只在使用者動音量時呼叫（點擊當下）；沒動過音量就維持原生播放，最不容易出事
    try {
      // iPad 的 Web Audio 預設會被側邊靜音鍵／靜音模式消音，改成「播放」類別才跟影片一樣有聲
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
      if (!actx) { const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return applyVol(); actx = new AC(); }
      const wire = () => {
        if (!wired && actx.state === 'running') {
          const src = actx.createMediaElementSource($('vid'));
          gain = actx.createGain(); src.connect(gain); gain.connect(actx.destination); wired = true;
        }
        applyVol();
      };
      if (actx.state === 'running') wire(); else actx.resume().then(wire, applyVol);
    } catch (e) { /* 接不上就用 video.volume */ }
    applyVol();
  }
  function wakeSound() { if (wired && actx.state !== 'running') actx.resume().catch(() => {}); }
  function setVol(x) { vol = Math.max(0, Math.min(150, x)); muted = false; lsPut(VOL_KEY, vol); wireAudio(); }

  let waitT = 0;
  function bind() {
    const v = $('vid');
    applyVol(); setRate(1);
    $('cHide').checked = lsNum('autohide', 1) === 1;
    // 接上 Web Audio 後，iPad 切到背景回來 context 會被暫停（無聲），回到前景、開始播、點畫面、按鍵盤都順手喚醒
    for (const n of ['pointerdown', 'keydown']) document.addEventListener(n, wakeSound, true);
    v.addEventListener('playing', wakeSound);
    $('cVol').oninput = () => setVol(+$('cVol').value);
    $('cMute').onclick = () => { if (vol === 0 && !muted) return setVol(100); muted = !muted; wireAudio(); };
    $('cPlay').onclick = toggle;
    $('cBack').onclick = () => seekRel(-10);
    $('cFwd').onclick = () => seekRel(10);
    $('cPrev').onclick = () => cur && hop(cur.prev);
    $('cNext').onclick = $('eNext').onclick = () => cur && hop(cur.next);
    $('eAgain').onclick = () => { seekTime(seg.start); play(); };
    $('eClose').onclick = $('pClose').onclick = () => close();
    $('pHome').onclick = () => { const f = cur && cur.onHome; close(true); keepAwake(false); f && f(); };
    $('cRate').onclick = () => pop('popRate');
    $('cSound').onclick = () => pop('popVol');
    document.querySelectorAll('[data-rate]').forEach(b => b.onclick = () => { setRate(+b.dataset.rate); pop(null); });
    $('cMask').onchange = placeMask;
    $('cHide').onchange = () => { lsPut('autohide', $('cHide').checked ? 1 : 0); wake(); };
    // 點影片：播放／暫停。控制列收起時點最上或最下那一條，只叫出控制列、不暫停
    $('stage').addEventListener('click', e => {
      if (inkOn || !cur) return;
      if (popOpen()) { pop(null); return; }
      if (!$('pEnd').hidden) return;               // 播完停在重點畫面：用手指著講也不會重播，要重播按按鈕
      const h = $('stage').clientHeight, y = e.clientY - $('stage').getBoundingClientRect().top;
      if ($('player').classList.contains('idle') && (y < 88 || y > h - 88)) { wake(); return; }
      toggle();
    });
    $('player').addEventListener('pointermove', e => { if (e.pointerType === 'mouse') wake(); });
    for (const id of ['ctrl', 'ptop']) $(id).addEventListener('pointerdown', wake);

    v.addEventListener('loadedmetadata', placeMask);
    v.addEventListener('seeking', () => { if (seg && (v.currentTime < seg.start - 0.05 || v.currentTime > seg.end + 0.05)) v.currentTime = clampT(v.currentTime); });
    v.addEventListener('seeked', () => { if (!v.seeking && !dragging) want = null; });
    // 換片、載入失敗：跳轉不會再完成，舊的目標時間要丟掉，不能帶到下一支
    for (const n of ['emptied', 'error']) v.addEventListener(n, () => { want = null; });
    v.addEventListener('ended', () => { if (seg) finish(); render(); });
    v.addEventListener('error', () => { if (url && seg && !giveUp) recover(); });   // giveUp 有值＝正在載入，由載入的那邊處理
    v.addEventListener('waiting', () => { clearTimeout(waitT); waitT = setTimeout(() => { if (cur && !dead && $('pMsg').hidden) msg('緩衝中⋯'); }, 600); });
    for (const n of ['playing', 'seeked', 'canplay']) v.addEventListener(n, () => { clearTimeout(waitT); if ($('pMsg').textContent === '緩衝中⋯') msg(''); });
    v.addEventListener('play', () => { if ($('pMsg').textContent === TAP) msg(''); wake(); }); v.addEventListener('pause', wake);
    setInterval(() => { if (cur && !v.paused) savePos(); }, 5000);
    setInterval(watch, 1000);
    window.addEventListener('pagehide', savePos);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') savePos(); else { if (cur || holding) keepAwake(true); wakeSound(); } });
    window.addEventListener('resize', placeMask);
    window.addEventListener('orientationchange', () => setTimeout(placeMask, 300));
    if (window.ResizeObserver) new ResizeObserver(placeMask).observe($('stage'));

    // 進度條：只對應 [start, end]。拖的時候畫面數字立刻跟手，影片每 0.2 秒才真的跳一次（串流時不會塞滿請求）
    const bar = $('bar'); let seekAt = 0, seekT = 0;
    const toT = e => { const r = bar.getBoundingClientRect(); const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); return seg.start + p * (seg.end - seg.start); };
    const commit = () => { clearTimeout(seekT); seekT = 0; seekAt = Date.now(); if (seg && want !== null) v.currentTime = want; };
    bar.addEventListener('pointerdown', e => { if (!seg) return; dragging = true; try { bar.setPointerCapture(e.pointerId); } catch (x) {} seekTime(toT(e)); seekAt = Date.now(); wake(); });
    bar.addEventListener('pointermove', e => {
      if (!dragging || !seg) return;
      want = clampT(toT(e)); lastT = want; render(); wake();
      if (Date.now() - seekAt > 200) commit(); else if (!seekT) seekT = setTimeout(commit, 200);
    });
    const end = () => { if (!dragging) return; dragging = false; commit(); wake(); };
    bar.addEventListener('pointerup', end); bar.addEventListener('pointercancel', end);

    document.addEventListener('keydown', e => {
      if (!cur || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      const f = { ' ': toggle, k: toggle, arrowleft: () => seekRel(-10), arrowright: () => seekRel(10),
        arrowup: () => setVol(vol + 10), arrowdown: () => setVol(vol - 10), m: () => $('cMute').onclick(),
        n: () => hop(cur.next), p: () => hop(cur.prev), d: () => setInk(!inkOn),
        escape: () => inkOn ? setInk(false) : popOpen() ? pop(null) : close() }[k];
      if (!f) return;
      e.preventDefault(); if (document.activeElement) document.activeElement.blur();
      f(); if (cur) wake();
    });
    bindInk();
  }

  // 現在停在哪、畫了什麼（App 被系統清掉前存起來）
  const state = () => !cur ? null : seg ? { t: +now().toFixed(2), ink: strokes } : cur.res || { t: 0, ink: [] };
  window.Player = { state, hold, tell, streaming: () => !!(cur && cur.stream && isOn()), needLogin: () => { if (cur && cur.stream) noAuth = true; }, open, close, bind, detectSegment, placeMask };
})();
