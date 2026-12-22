# 課堂動畫（iPad 網頁 App，PWA）

一對一上課時用 iPad 播教學動畫。iPad Safari 打開網址 →「分享 → 加入主畫面」就像一般 App。
影片放在老師的 Google 雲端硬碟「教學動畫備份/」。沒存過的片點了直接串流播（不等整支下載）；按「存到 iPad」或「整章下載」存過的片，之後離線也能播。

> 這個資料夾裡**所有畫面文字、檔名、manifest、圖示都不放品牌字樣**（上課畫面保持中性）。
> 改任何畫面文字後，用 `grep -rn -i -E "<品牌關鍵字>" .` 掃一次整個資料夾（關鍵字見上層 roadmap）。

## 架構

```
首頁（國小／國中／高中三排、六科）
  └ 科目 → 分組（生物／理化／地科、學測／分科…、新上架）→ 冊 → 章「第N章 章名」→ 影片卡片
                                                                       │ 點
           ┌───────────────────────────────────────────────────────────┘
           ▼
  已存到 iPad？──是──► Cache → blob → URL.createObjectURL ──────────────┐
           │否                                                         │
           ▼                                                           ▼
  SW 已接管？──是──► video.src = ./stream/<id>?size=… ──────────────► 播放器
           │否（第一次開 App）      │ sw.js 攔下，帶 Bearer＋Range        ├ 有偵測結果：精確範圍
           ▼                       ▼ 轉發 Drive alt=media，206 傳回     ├ 沒有：4.1 秒起、結尾前 8 秒停先播，
  退路：Drive alt=media 整支下載 → 存 Cache → 走上面「是」                │   另一個隱藏 video 背景算精確值再換上
                                                                       └ 右上黑框依影片實際顯示區（含 letterbox）疊上
```

- **目錄**：`data/catalog.json` 是固定目錄樹（科目→…→章→片名）。登入後 App 讀 Drive「教學動畫備份/」各科資料夾，另外讀 `config.js` 的 `EXTRA_ROOTS`（「教學動畫備份_rclone/」裡的「高中物理分科」「高中化學分科」兩個資料夾，分科的片只備份在那裡）。⚠️ 雲端有**兩個同名**的「教學動畫備份_rclone」，Mac 的 Finder 會把其中一個顯示成「教學動畫備份_rclone (1)」，那是桌面程式加的，Drive API 用這個名字查不到（12-22 踩過：分科 308 支登入重讀後仍顯示找不到）。`EXTRA_ROOTS` 一律寫 Drive 網頁上看到的名稱；同名資料夾兩個都讀，同名的片取較新的。逐層往下、略過底線開頭的資料夾（例如 `_720p_1114`、`_舊版成片_1114`），再用「資料夾＋正規化片名」對到目錄的葉子。
  - **舊版不收**（`app.js` 的 `isOld()`）：檔名以底線開頭，或含 `_old`、`.old`、`修前`、`修正前`、`字幕前`、`_舊`。備份舊版時檔名要帶其中一種，否則會跟現役版混在一起。
  - **葉子的寫法**：一般片寫片名；數學寫含代號的檔名（`高數甲-25-1-1_…`）；放在別的資料夾的片寫「資料夾/片名」（`高中物理分科/…`）。畫面上只顯示片名。
  - 正規化：去 `.mp4`、去 `YYYYMMDD_高物_` 這類前綴、NFKC、去空白、轉小寫（`app.js` 的 `norm()`，跟 `build_catalog.py` 的 `display_name()` 要一致）。**數學片只用代號對**（`國數-1-1-1`、`高數學測-…`、`高數B-…`、`高數甲-…`），片名改過也對得到，同名的不同支也分得開。
  - **Drive 裡有、目錄裡沒有的片 → 自動出現在該科的「新上架」分組**（分科資料夾的進「新上架（分科）」），新動畫不用改程式也看得到。例外是 `config.js` 的 `HIDE_UNLISTED`：檔名這樣開頭、還沒排進目錄的片不顯示，目前是 `高數乙-`（整本還沒上架）。
  - 科目、冊、章上的支數是**不重複支數**：同一支片排在好幾章只算一支。
  - 對應結果存在 localStorage（`drivemap`），沒網路也能顯示目錄；超過 12 小時、或目錄換過版（`catalog.json` 的 `built` 變了），而且登入還有效時，開 App 自動重掃（`config.js` 可改）；沒登入時先用手上的舊清單對新目錄，對不到的片標「請登入更新清單」，頁面上方出現「登入並更新清單」。**「雲端找不到這支」只在清單是新的、雲端真的沒有時才出現**，看到就代表檔案或資料夾名稱有問題。管理頁有「重新讀取雲端清單」。
- **登入**：Google OAuth 2.0 implicit redirect flow（`response_type=token`，scope `drive.readonly`），整頁導去 Google 再導回 App，從網址 `#access_token` 取 token 存 localStorage（含到期時間，約 1 小時）。**不用彈窗**：iPad「加入主畫面」的獨立視窗裡彈窗常拿不回結果。token 過期時已下載的影片照樣能播，只有下載新片才要求重新登入。
- **串流（2026-11-19 加）**：`<video>` 自己帶不了 Authorization header、Drive 也不收網址帶 token，所以由 service worker 當代理：
  - 播放沒存過的片時，`app.js` 先用 `postMessage`（MessageChannel 等回覆，2 秒逾時）把 token、到期時間、API 位址交給 SW；SW 存記憶體＋IndexedDB（`sw-auth`），被系統關掉重啟後從 IndexedDB 取回。SW 只接受 `https://www.googleapis.com`（測試模式另允許 127.0.0.1／localhost）。
  - `video.src` 設成同源的 `./stream/<fileId>?size=<bytes>&md5=…`；SW 攔到後帶 `Authorization: Bearer` 與原本的 `Range` 轉發到 `drive/v3/files/<id>?alt=media`，回 206。同源網址也讓 canvas 不被汙染，片頭片尾偵測照樣能用。
  - ⚠️ **Drive 的 CORS 不公開 `Content-Range`**（`Access-Control-Expose-Headers` 只有 Content-Length 等，2026-11-19 實測），網頁讀不到。所以 SW 用「要求的起點＋Content-Length＋檔案總長（網址的 `size`，沒有就查 `fields=size`）」自己組 `Content-Range`，並固定補 `Accept-Ranges: bytes`、`Content-Type: video/mp4`。`bytes=-N`（取最後 N 位元組）先換成明確起訖再轉發。上游若對 Range 回 200，SW 自己切出那段回 206（iPad Safari 對 Range 請求回 200 會播不了）。
  - `/stream/` 一律不進外殼快取；回應帶 `Cache-Control: no-store`。
  - **退路**：SW 還沒接管頁面（第一次開 App，`controller` 為 null）或沒回應，照舊先整支下載再播；下次開啟就是串流。
  - **不自動在背景存檔**：串流時同時整支下載會跟播放搶頻寬（一支 30–80 MB 要多下載一次），而且下載函式會把整支放在記憶體再寫進快取，iPad 上邊播邊吃記憶體不穩。所以存檔只靠卡片右下「⬇ 存到 iPad」和「整章下載」，上課前在有 Wi-Fi 時按。
  - token 約 1 小時過期；過期後沒存過的片無法串流（播放中斷時畫面提示重新登入），已存的片照樣能播。
- **下載快取**：Cache API `class-videos-v1`，key 是 `__video/<fileId>?md5=<md5Checksum>`。Drive 上的檔案換版（md5 變了）就當新片重抓，舊版自動刪掉。啟動時呼叫 `navigator.storage.persist()`。
- **播放器**（`player.js`）：
  - **先播再算**：沒有偵測結果的片，先用經驗值開播（從 4.1 秒起，全部成片片頭 Logo 約 4 秒；停止點先用片長減 8 秒，實測片尾白底在結尾前 3～9 秒，寧可早停），同時另開一個隱藏 video 背景偵測，算好就換上精確範圍並存起來。串流時偵測用的 video 設 `preload=metadata`，只讀片頭幾秒與片尾十幾秒的片段。偵測失敗就維持預設範圍（畫面下方小字註明）。
  - 片頭片尾偵測照 `detect.py`：96x54、四角各一小塊，最小值 ≥235 算純白；片頭從 0 往後每 0.25 秒找「不白且平均亮度 ≤200」的點（二分法細化到 0.03 秒）＝start；片尾從尾端往前每 0.5 秒找最後一個不白的點，細化後的「白底開始」＝end（片尾問候語念在白底上，白底一出現就停）。結果依 `fileId:md5` 存 localStorage（`seg:` 開頭），第二次開直接用精確範圍。
  - 進度條只代表 [start, end]，拖不到外面；±10 秒、播放／暫停都夾在範圍內；到 end 自動停，再按 ▶ 從 start 重播。
  - 右上黑框：相對影片畫面 left 84.3%、top 4.1%、width 12.3%、height 10.4%（1080p 約 x1618–1854、y44–156），依 `object-fit: contain` 的實際顯示區計算；轉向、改尺寸時重算。可用「右上黑框」勾選框暫時關掉（不記憶，每次開片都預設開）。
- **離線**：`sw.js` 快取 App 本身的檔案（網路優先、`cache: 'reload'` 安裝，沒網路才用快取），不攔 googleapis 或任何外部請求，也不碰影片快取；另外負責上面的 `/stream/` 串流代理。

## 檔案用途

| 檔案 | 用途 |
|---|---|
| `index.html` | 唯一頁面；含 apple-touch-icon、apple-mobile-web-app-capable |
| `app.css` | 版面（間距 8 的倍數、圓角 8、字級最小 14、標題字重 800、一律淺色底） |
| `app.js` | 目錄導覽、登入、Drive 對應、下載快取、整章下載、管理頁 |
| `player.js` | 播放器、片頭片尾偵測、黑框 |
| `config.js` | **CLIENT_ID（部署前要換）**、Drive 資料夾名稱、另外要讀的資料夾、先不顯示的片、清單自動重掃間隔 |
| `sw.js` | Service worker：App 外殼離線快取＋`/stream/` 串流代理；部署新版時改 `VERSION` |
| `manifest.webmanifest` | 名稱「課堂動畫」、standalone、淺色 theme、圖示 |
| `icons/icon-180/192/512.png` | 通用播放圖示，`make_icons.py` 產生 |
| `data/catalog.json` | 目錄樹，`build_catalog.py` 產生（App 讀這份） |
| `data/catalog_sample.json` | 目錄來源：國中自然每章有哪些片 |
| `data/jr_sci_chapters.json` | 目錄來源：國中自然章名與生物／理化／地科分組 |
| `data/hs_map.json` | 目錄來源：高中物理、高中化學（學測、分科）每章有哪些片 |
| `data/math_chapters.json` | 目錄來源：數學各冊章名 |
| `data/math_films.json` | 目錄來源：國中數學、高中數學每章有哪些片 |
| `build_catalog.py` | 產生 `data/catalog.json` |
| `make_icons.py` | 產生圖示 |
| `_shots/` | 本機自驗截圖（不必部署） |

## 測試模式

網址加 `?dev=1`：右上多一顆「🧪 本機影片」，選一支本機 mp4 直接進播放器（不必登入），用來測片頭片尾偵測與黑框。

其他測試參數（正式環境不受影響）：
- `?dev=1&api=http://127.0.0.1:PORT`：把 Drive 端點換成本機假伺服器（只接受 127.0.0.1／localhost）。串流端對端測試的假 Drive 伺服器與 playwright 腳本在 `work/20261119-1651-串流測試/`（`run_test.py` 起兩個只綁 127.0.0.1 的伺服器、跑完自動關）。
- `?nostream=1`：不走串流，強制「先下載再播」的退路。
- `?nosw=1`：不註冊 service worker。

本機預覽（一定綁 127.0.0.1，用完關掉）：

```bash
cd <這個資料夾> && python3 -m http.server 8765 --bind 127.0.0.1
# 開 http://127.0.0.1:8765/?dev=1 ，用完 Ctrl+C
```

## 更新目錄

平常新增動畫**不必動 App**：備份到 Drive「教學動畫備份/<科目>/…」後，App 重新讀清單時會放進該科「新上架」。

### 新片怎麼排進章節

1. **先確認片子已在 Drive**，而且放在 App 會讀的資料夾（各科資料夾，或兩個分科資料夾）。資料夾名不能以底線開頭；檔名去掉日期前綴後就是片名，國中自然的檔名要是中文片名。
2. **改 `data/` 的來源檔**，把片加進它那一章的清單：

   | 科目 | 改哪個檔 | 寫什麼 |
   |---|---|---|
   | 國中自然 | `catalog_sample.json`（新的章先在 `jr_sci_chapters.json` 加章名） | 片名 |
   | 高中物理、高中化學 | `hs_map.json` | 學測資料夾的片寫片名；分科資料夾的片寫 `高中物理分科/片名`、`高中化學分科/片名` |
   | 國中數學、高中數學 | `math_films.json`（新的章先在 `math_chapters.json` 加章名） | Drive 檔名去掉 `.mp4`，代號要留著 |

3. `python3 build_catalog.py`：印出各科支數，跟網站已上架的支數比對。數學章號對不到章名時會直接停下來報錯。
4. `sw.js` 的 `VERSION` 改一個新字串（iPad 才會換新外殼與目錄）。
5. 推上 main 就會部署（見下），再打開線上的 `data/catalog.json` 看 `built` 是不是剛剛的時間。

高中數乙整本上架時：在 `math_films.json` 的「高中數學」加 `"分科/數乙"`，照數甲的寫法列出各章的片；排進目錄就會顯示，`HIDE_UNLISTED` 可以留著擋還沒上架的。

## 部署（預定 GitHub Pages）

網址形如 `https://<帳號>.github.io/<repo>/`。程式裡所有路徑都是相對路徑，放子路徑可以直接用。repo 名稱與帳號名稱也不要帶品牌字樣。

1. 建一個 GitHub repo（可以 Private＋Pages，或 Public；影片不在 repo 裡，repo 只有程式與目錄）。
2. 把本資料夾內容放到 repo 根目錄（`_shots/`、`make_icons.py` 可不放）。
3. Settings → Pages → Source 選 main branch / root。
4. 等 Pages 網址可開後，做下面〈OAuth 用戶端〉，把 CLIENT_ID 填進 `config.js` 再推一次。
5. iPad Safari 開網址 → 登入 Google → 分享 →「加入主畫面」。

## OAuth 用戶端（老師在 Google Cloud Console 建）

1. 建（或選）一個專案 → 「API 和服務 → 程式庫」啟用 **Google Drive API**。
2. 「OAuth 同意畫面」：使用者類型「外部」，發布狀態維持「測試」，**測試使用者加入老師放影片的那個 Google 帳號**（測試狀態下 token 一樣是約 1 小時，只是同意畫面會顯示「未經驗證」，自己用沒關係）。範圍加 `https://www.googleapis.com/auth/drive.readonly`。
3. 「憑證 → 建立憑證 → OAuth 用戶端 ID」，類型選 **網頁應用程式**：
   - **已授權的 JavaScript 來源（Authorized JavaScript origins）**：`https://<帳號>.github.io`（只到網域，不含路徑、結尾不加斜線）
   - **已授權的重新導向 URI（Authorized redirect URIs）**：`https://<帳號>.github.io/<repo>/`（**結尾要有斜線**，要跟 App 算出來的完全一樣：網址去掉 `index.html` 後的目錄路徑）
   - 本機測登入時另加 `http://127.0.0.1:8765` 與 `http://127.0.0.1:8765/`（不需要可以不加）
4. 把產生的用戶端 ID（`xxxx.apps.googleusercontent.com`）填進 `config.js` 的 `CLIENT_ID`。用戶端 ID 不是密碼，放在公開網頁裡是正常的；**不需要也不要放用戶端密碼**。

## 已知限制與待驗證

- 2026-12-22 的全科目錄只在 Mac 的 Chrome（headless）用假 Drive 測過；iPad 沒有實機測這一版。最需要在 iPad 上確認的三件事：
  1. 加入主畫面後，登入導去 Google 再導回來，token 有沒有留在 App 裡（iOS 的主畫面 App 與 Safari 的 localStorage 是分開的，要在主畫面 App 裡登入）。
  2. 隱藏 video 的 canvas 取像在 iPad 上有沒有取到畫面（程式已先 play/pause 一次；若偵測失敗，畫面會小字註明並整支播）。
  3. 大檔（80 MB 上下）從 Cache 讀成 blob 播放的順暢度。
  4. 串流：沒存過的片點了是否 1～2 秒內開播、拖進度條是否順、片頭片尾範圍算好後有沒有換上（畫面下方「正在找片頭片尾⋯」字樣消失）。iOS Safari 對 SW 回的 206 要求嚴，本機只用 Mac Chrome 模擬過。
- 下載（存到 iPad／整章下載／首次開的退路）時整支先放在記憶體再寫進快取，單支幾百 MB 以上可能吃緊（目前成片約 30–80 MB）。串流播放不受此限。
- iPad 的儲存空間上限由系統決定；沒取得永久保存時，空間不足系統可能清掉影片，管理頁有顯示狀態。
- Drive 若出現同科同名的兩支片，取修改時間較新的那支。
