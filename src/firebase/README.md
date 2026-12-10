# Firebase 雲端同步、討論區與公告設定

網站沒有 Firebase 設定時會維持原本的免登入、本機保存。完成下列設定後，頂部會出現「跨裝置同步」按鈕；按下去先打開說明卡，在卡上按「用 Google 登入」才前往 Google。

## 架構

- 瀏覽器只用 Firebase Auth（Google 登入）。Firestore 的讀寫全部經過網站的伺服器：瀏覽器 → `/api/cloud/*`（`src/pages/api/cloud/[...path].ts`，一個 Vercel 函式）→ `firebase-admin` → Firestore。伺服器程式在 `src/server/cloud/`，瀏覽器這一端在 `src/lib/cloud-api.ts`。
- 需要登入的 API，瀏覽器帶上 Firebase 的登入憑證（ID token），伺服器在本機驗證簽章，不讀 Firestore；帳號一律取自憑證，不取自請求內容。
- 伺服器的每一次 Firestore 讀寫都經過 `src/server/cloud/metered.server.ts` 計數，計入每日用量上限（第 3 節）。ESLint 在 `src/server/cloud` 與 `src/pages/api/cloud` 擋下繞過它的讀取、查詢、交易、批次寫入，以及直接寫在文件上的常見寫法；其他伺服器程式不能匯入 Firestore 的 Admin SDK。ESLint 看不到型別，存在變數裡的文件直接呼叫 `set(data, options)`、`update(data)` 時擋不到，所以新的 Firestore 呼叫一律經過 `ctx.fs`，審查時也要看這一點。
- ESLint 也擋下 `firebase-admin` 與 `src/server/cloud` 進入瀏覽器程式，以及 `scripts/` 以外的 `firebase/firestore`、`firebase/storage`。
- Admin SDK 不經過 Firestore 規則，所以 `firestore.rules` 與 `storage.rules` 拒絕瀏覽器的一切讀寫：Firebase 的網頁設定本來就公開，只要還能直連，別人就能繞過伺服器和它的上限。規則要在新版網站上線 1–2 天後才發布（第 5 節）。
- 文件的格式和改動前一樣，所以規則發布前，還開著的舊版分頁照常運作。伺服器專用的資料放在 `users/{uid}/meta/*`（變更標記、發文次數）和 `usageLedger/*`（每日用量帳本）。
- Cloud Storage 不再使用：分享到討論版只分享文字，圖片留在本機筆記（見「Cloud Storage 與舊圖片」）。
- 為什麼這樣做、上限的算法、費用估算和做過的決定，見 [docs/firestore-abuse-protection.md](../../docs/firestore-abuse-protection.md)。

## 1. 建立 Firebase 專案

1. 在 Firebase Console 建立專案。
2. 新增 Web App，不需要啟用 Firebase Hosting。
3. 在 Authentication 的 Sign-in method 啟用 Google。
4. 建立 Cloud Firestore Standard edition 資料庫，並記下資料庫的位置（第 5 節要把 Vercel 函式設在附近）；不要使用允許所有人存取的測試規則。

## 2. 環境變數

### 瀏覽器：Google 登入

本機開發時複製根目錄的 `.env.example` 為 `.env.local`，填入 Firebase Web App 顯示的設定值：

```dotenv
NEXT_PUBLIC_FIREBASE_API_KEY=...
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
NEXT_PUBLIC_FIREBASE_PROJECT_ID=your-project
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=...
NEXT_PUBLIC_FIREBASE_APP_ID=...
```

這些值不是管理員密鑰，會出現在瀏覽器程式碼中，只用來在瀏覽器以 Google 登入。`NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` 已經不用了，Vercel 上的這個變數可以刪除。

### 伺服器：只設在 Vercel 的 Production

不可加 `NEXT_PUBLIC` 前綴，說明也寫在 `.env.example`。

| 變數 | 預設 | 用途 |
| --- | --- | --- |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | — | 服務帳戶金鑰：整份 JSON，或先轉成 base64。沒有設定時 `/api/cloud` 一律回 503，網站其他部分照常。 |
| `CLOUD_DAILY_READ_LIMIT`、`CLOUD_DAILY_WRITE_LIMIT` | 500000、100000 | 全站每天最多讀取、寫入（含刪除）Firestore 幾次（第 3 節）。設 0 以外的值時，讀取不要低於約 5000、寫入約 500：一次載入同時先扣約 4900 讀，寫入要放得下最大的一次上傳。這只夠一個執行個體：它服務過一次載入後手上約留 6400 讀，別的執行個體當天就租不到；每多一個同時在跑、或當天被回收的執行個體，約多要 6500 讀（兩個約 12000）。 |
| `CLOUD_ACCOUNT_DAILY_READ_LIMIT`、`CLOUD_ACCOUNT_DAILY_WRITE_LIMIT` | 20000、5000 | 每個帳號每天的上限，每個伺服器執行個體各自計算。每個請求先扣掉最多可能花的量、做完退回，所以讀取不要低於約 5000、寫入約 500（作答紀錄一頁先扣 1700，載入時跟進度一頁的 1280 等讀取同時進行），否則那些讀取每次都會被擋。每個分頁載入時各自先扣約 5000，所以 20000 放得下同時載入的四個分頁（這個帳號當天在那個執行個體上還沒用多少時）；同時開更多分頁時，部分分頁顯示「同步暫停」，訊息跟全站額度用完時一樣（時間是重置時間），但約 30 分鐘內就自己再試。 |
| `CLOUD_IP_DAILY_READ_LIMIT`、`CLOUD_IP_DAILY_WRITE_LIMIT` | 20000、2000 | 不需登入的請求（討論區與公告的讀取、公告已讀回條）每個 IP 每天的上限（IPv6 以 /64 計），每個執行個體各自計算。每次讀取先預留一頁的最大用量，熱門題目與同 IP 的其他訪客可能同時取頁。 |
| `CLOUD_IP_ANON_PER_MINUTE`、`CLOUD_IP_AUTH_PER_MINUTE` | 120、600 | 每個 IP 每分鐘的請求數：不需登入的 API、需要登入的 API，每個執行個體各自計算。同一分鐘超過 1 萬個位址時，新來的位址改依網段（IPv6 /48、IPv4 /24）共用一份。 |

- 金鑰從 Firebase Console → 專案設定 → 服務帳戶 → 產生新的私密金鑰取得。只放在 Vercel 的 Production 環境變數；不要放進 `.env.local`，也不要 commit（`.gitignore` 擋下常見的金鑰檔名）。外洩等於整個資料庫外洩，要定期更換。
- 上限的值不是整數或是負數時用預設值。設 0 表示一律不允許（要重新部署才生效），控制文件（第 3 節）也打不開。
- Preview 部署與本機開發沒有金鑰：雲端功能顯示「雲端同步暫時無法使用，紀錄都保存在這台裝置。」，討論區顯示「共享投稿暫時無法使用。」，這是預期的。要在本機試雲端功能，用模擬器（第 7 節），不要在本機放正式金鑰。

## 3. 每日用量上限

這是 Firestore 費用的硬上限，誤差是 0（前提是第 5 節第 8 步清掉直連時期寫入的超大文件）：

- **用量帳本** `usageLedger/{太平洋時間的日期}`：每個伺服器執行個體用交易向帳本「租」一批額度（先租 100 次讀取、20 次寫入，用得快就加倍，最多一次 2 萬讀、4 千寫），在手上扣用；每次操作先扣掉最多可能花的量，做完再還回沒用到的。一天租出的總數永遠不超過上限，帳本自己的讀寫（每次租用 2 讀 1 寫）也算在內；執行個體被回收時手上沒用完的額度當作用掉（做完退回的額度留在手上給下一個請求用，所以手上的量是它最近同時保留過的量，加上最後一次多租的部分：服務過一次登入後的載入約 6400 讀，兩個人同時載入約 16000；討論區依實際請求的投稿、題號標記、回覆頁分別預留）。所以 Firestore 的實際用量 ≤ 租出的總數 ≤ 上限。租用的交易結果不明而重試時，已經寫進去的那次也算，只會多記、不會少記。
- **依大小計**：一份 4 KB 以內的文件讀或寫一次算 1 次，更大的每 4 KB 多算 1 次（`SIZE_UNIT_BYTES`）。Firestore 還依位元組收傳輸費（伺服器在 Vercel，讀到的都算傳出 Google Cloud）和儲存費，這樣上限也管住它們。改寫交易裡先讀過的同一份文件時，只算它變大的部分（至少 1 次），跟 Firestore 一樣每次寫入算 1 次，所以常改寫的大文件（未完成作答進度）每次只算 1 次。
- **讀取先保留最多可能的量**：查詢先保留「`limit` 份 × 那種文件最大的大小」，讀完依實際大小更正；單份讀取（介面偏好、難題標記、刪除紀錄、進度、單則投稿）一律保留 Firestore 的上限 1 MiB，因為舊規則沒有限制它們的大小。只有清單讀取（作答紀錄、投稿、回覆）讀到直連時期寫入、比伺服器上限還大的舊文件時會超出：超出的部分在回應送出前就記進帳本（帳本 3 秒內記不完時先回應，由同一個執行個體下一次租用記帳），必要時超過當天上限，讓所有執行個體停止租用；所以超出的量最多是那一刻同時在讀的那幾次（帳本慢、執行個體又剛好被回收時更多）。第 5 節第 8 步清掉這些文件之後就不會再有。
- **每種額度的最後 1%**（最多 2,000 次租用的量：預設 4,000 讀、1,000 寫）只給帳本記錄租用（`leaseReserve`），所以寫入用完時讀取照常。反過來不成立：讀取用完時，除了介面偏好，所有上傳與發文也要先讀，所以也停。
- **不需登入的請求**（討論區與公告的讀取、公告已讀回條）另用一個池子，最多租每日上限的五分之一（`anonymousLimits`，記在帳本的 `anonymousReads`、`anonymousWrites`），所以它們被灌爆時，個人同步與發文照常（升 Blaze 之後；還在 Spark 時，這五分之一不比 Spark 每天的免費額度少，又跟登入後的使用共用 Spark 的額度，灌爆仍可能讓全站的雲端功能停到重置，見 docs/firestore-abuse-protection.md 3.3）。這個池子用完時回 reason `anonymous-budget`，瀏覽器只顯示讀不到，不停用發文。
- 每天在太平洋時間午夜重置（台灣冬季 16:00、夏季 15:00），跟 Firestore 免費額度同一天。
- **額度用完**：API 回 503（`resource-exhausted`，reason `daily-budget`）和 `Retry-After`（到下次重置的秒數），而且不碰 Firestore。「跨裝置同步」顯示「同步暫停」，紀錄都保存在這台裝置，正好在重置時間自動繼續（這台裝置的時鐘比伺服器快、那一次仍被拒絕時，未完成作答進度 5 秒後再試，其他同步 5–30 分鐘後），在那之前每 30 分鐘也會再試一次；討論區的送出投稿、回覆、按讚、檢舉、分享到討論版停用到重置時間（沒有可以先試的請求），在那之前重新整理頁面，或編輯、刪除自己的投稿成功（沒改內容就儲存的編輯不算），就會恢復可按。網站其他部分照常。Firestore 自己的額度用完（reason `firestore-quota`，例如在 Spark 上當天的免費額度用完；帳本自己的讀取也被拒絕，所以要租額度的請求也是這個原因）時，同步一樣顯示重置時間；討論區的按鈕只停用 5 分鐘，因為在 Blaze 上這只是短暫的限流（已經停用到重置時間的，不會因此提早恢復）。
- **故障一律停止**：帳本讀不到、寫不進去，或 10 秒內沒有回應，都當作額度已滿（503 `unavailable`，reason `ledger`）；Firestore 以自己的額度拒絕帳本的租用時回 `firestore-quota`（見上一點），不是 `ledger`。一個請求最多租三次，三次都不夠時也一樣（幾乎不會發生：再租時讀取和寫入都租它需要的全部）。同步與讀取遇到 `ledger` 稍後自動再試；討論區的按鈕顯示「無法連線到伺服器，請檢查網路連線後再試。」，要再按一次。
- **控制文件** `usageLedger/control`，在 Firebase Console 手動建立或修改，不必重新部署：
  - `paused: true`：暫停新的租用，直到改成 `false` 或刪掉。各執行個體手上已經租到的額度還會用完（大約是它同時保留過的量，再加最多一次的租用量：平常幾百到幾千，四個人同時載入時約 3 萬讀），總數仍在上限內。
  - `readLimit`、`writeLimit`：只在 `day` 欄位寫的那一天有效（太平洋時間的日期字串，例如 `2026-11-28`），覆蓋那天的上限；隔天自動回到環境變數的上限。沒有 `day` 或不是當天時不生效。台灣 16:00（夏季 15:00）以前太平洋時間還是前一天，這時寫台灣的日期，要到當天 16:00（夏季 15:00）才生效，今天的調高沒有作用；要立刻生效，寫當天 `usageLedger` 文件的名稱（太平洋時間的日期）。環境變數設 0 時一律是 0。
  - 調高上限或解除暫停後，伺服器最多 15 分鐘生效；已經暫停的同步每 30 分鐘自己再試一次，最慢約 45 分鐘恢復（討論區的按鈕要重新整理），重新整理則立刻再試。打錯字一律當作暫停或零額度，不會因為設定錯誤變成沒有上限。
  - 要立刻全部停：設 `paused: true`（不必重新部署）；或把 `CLOUD_DAILY_READ_LIMIT`、`CLOUD_DAILY_WRITE_LIMIT` 設為 0 並重新部署，新的執行個體沒有舊額度。
- 每個帳號、每個 IP 的上限（第 2 節）只限制單一來源能用掉多少，總費用由帳本管。發文頻率另有上限，記在 `users/{uid}/meta/discussionLimits`（見「共享詳解與討論」）。
- **不在帳本裡的用量**（都很小或不收費）：額度用完後各執行個體偶爾檢查是否解除（每次 2 讀，間隔 1、2、4、8、15 分鐘）和帳本交易整個失敗時已經發生的讀取，會記在下一次成功的租用裡，只有那天再也沒有成功的租用時才不在帳本裡；超出保留量的讀取要記帳時帳本剛好連不上、或 3 秒內記不完的話，也留到下一次成功的租用；你在 Firebase Console 的操作和第 5 節第 8 步的腳本（它直接讀寫 Firestore，不經過網站）；Firebase Auth（不收費）；Storage 舊圖片的下載（見「Cloud Storage 與舊圖片」）。

## 4. 什麼時候讀寫

- **個人同步**（作答紀錄、筆記、難題標記、介面偏好、未完成作答進度）：每個帳號一份變更標記 `users/{uid}/meta/syncMarker`，任何同步寫入都會更新它，記下哪一類資料變了。頁面載入時讀一次；回到分頁時（距離上次至少 30 秒）、恢復連線時，以及分頁開著而且可見時每 5 分鐘再讀一次。沒有變動時每次只花 1 次讀取；有變動才讀那一類資料變動的部分（作答紀錄與筆記從上次讀取的時間再往前 30 秒讀起，以免漏掉上次讀取時還查不到的寫入；重複讀到的在瀏覽器合併後不變）。
- **討論區**：投稿、回覆和讚都只在打開網頁後第一次顯示時讀一次，之後不自動更新（回到分頁、離開歷屆試題再回來也一樣），重新整理網頁才會再讀；回覆和讚第一次讀取失敗時，按「載入回覆與按讚」再試；投稿讀取失敗時，重新整理網頁。讀的是 CDN 快取的副本（60 秒）；有人投稿、分享、編輯、刪除時，伺服器會清掉那份試卷第一頁和那一題的快取（只在 Vercel 上有作用）；之後的題號標記頁只列哪幾題有投稿，只在多了或少了一則投稿時清（投稿、新增詳解的分享、刪除）；內容沒變的編輯和分享什麼都不清，回覆和讚也不清快取。每個執行個體自己也留一份公開的回應（只在 Vercel 上；討論區 15 秒，公告到快取過期為止），所以換區域、換請求標頭時，同一個網址在每個執行個體最多每 15 秒（公告每 5 分鐘）讀一次 Firestore。每次查詢只讀一頁（試卷 25 份投稿，之後的題號標記每頁 100 題；一題 25 份投稿、10 則回覆；讚只算數量，最多算到 10,000），先保留的量才小。討論區只留 15 秒，是因為清除快取只清得到寫入的那個執行個體：其他執行個體留著的寫入前那份，最多 15 秒就不再交給 CDN。
- **網站公告**：每 5 分鐘檢查一次，回到分頁（至少隔 30 秒）、恢復連線時也檢查。公告清單的 CDN 快取是 5 分鐘，測試模式 30 秒；操作方式見 [PUSH_MESSAGES.md](../../PUSH_MESSAGES.md)。
- **介面偏好**：最後一次變更 1 秒後上傳，離開頁面時立刻送出。
- **未完成作答進度**：有變更時約每分鐘上傳一次；有超過 16 KB 的（例如整個類別的練習）待傳時，全部每 5 分鐘最多一次，因為每次上傳都要先讀一次整份；切走或離開頁面、按「立即同步作答進度」時立刻送出，但直接關閉分頁時，超過約 60 KB 的送不出去，留在本機，下次開啟網站才傳。伺服器永久拒絕其中一份時（例如回到舊版網站後，舊版目錄裡沒有的新年度試卷），那份留在本機，其他份照常上傳，卡片顯示「部分未完成作答無法同步，進度仍保存在本機。」。內容本身被拒絕的，有新版本時再試；試卷不在目錄裡、或伺服器讀不懂它存著的那份時，按「立即同步作答進度」才再試。雲端之後有了同一份或更新的（別的裝置或分頁同步好的），或衝突時選了任一份（選本機的會再送一次），提示就消失。
- **背景分頁一律不檢查。**
- **失敗重試**：暫時性的錯誤從 1 分鐘起加倍、最長 30 分鐘；伺服器說了額度的恢復時間就等到正好那時（不再加上加倍的等待），但最多 30 分鐘就再試一次；時鐘比伺服器快、那一次仍被拒絕時，未完成作答進度 5 秒後再試（最多一分鐘，這些被拒絕的次數不算進加倍），其他同步 5–30 分鐘後；權限、設定這類重試也沒用的錯誤不自動重試，等恢復連線、回到分頁或按「立即同步」。背景檢查連續失敗三次才顯示同步失敗。寫入等伺服器回應最多 40 秒（比函式的 30 秒上限長），讀取 20 秒。

## 5. 上線順序

**順序很重要。** 下面每一步都要你在 Vercel 或 Firebase 操作，程式修改不會自動發布規則。步驟和 [docs/firestore-abuse-protection.md](../../docs/firestore-abuse-protection.md) 第六節一樣，編號也相同。

1. 升級 Vercel Pro，Settings → Billing → Spend Management → Add Budget，選 Team，金額 US$20（理由見那份文件第八節），打開 Pause production deployments。選 Project 的話，金額包含 Pro 內含的用量額度，等於內含的額度一用完就暫停。費用上限是這個金額加上用量帳本的每日額度（第 3 節），少了它，Vercel 本身的費用沒有上限。
2. Vercel 的 Environment Variables 加入 `FIREBASE_SERVICE_ACCOUNT_KEY`，**只勾 Production**。下載的 JSON 檔先放在專案資料夾以外的安全位置，第 8 步還要用一次。
3. Vercel 專案設定 → Functions → 區域：設在 Firestore 資料庫附近（第 1 節記下的位置）。每次同步都多一趟 Vercel 到 Firestore 的往返，離得遠會變慢。
4. Vercel Firewall 加兩條規則：`/api/cloud/*` 帶查詢字串就拒絕；`/api/*` 每個 IP 每分鐘限流（例如 300 次）。每條規則按 Save Rule 存好後，還要按右上的 Review Changes，再按 Publish 才生效。Vercel 的 Query 條件要指定參數名稱，找不到「任何查詢字串」的寫法時，第一條可以不加：伺服器在碰 Firestore 之前就拒絕這種網址，少了它只是每次多執行一次函式，費用在 Vercel 的花費上限內。伺服器自己也拒絕帶查詢字串或編碼過的快取網址（`npm run test:api-smoke` 在本機的 Next 伺服器上檢查），WAF 讓這些請求連函式都不必執行，也讓單一來源比較難用光全站的每日額度。
5. 先執行 `firebase deploy --only firestore:indexes --project shaneweb`，保留專案已有的索引。確認討論區的複合索引已啟用後，部署網站到 Production。部署後確認登入、同步、討論區、公告都正常，Vercel 的函式 log 沒有 `[cloud]` 錯誤（Spark 當天的免費額度用完時也會有，那不是新版壞了，見第 8 步）。這時舊規則還在，有問題可以直接用 Vercel 的 Instant Rollback 回到舊版。
6. 等 1–2 天，讓還開著的舊版分頁都重新整理過。
7. 發布全部拒絕的規則，Firestore 和 Storage 分兩次下指令：
   1. `firebase deploy --only firestore:rules,firestore:indexes --project shaneweb`，然後在 Firebase Console → Firestore Database → 規則確認已經是全部拒絕。CLI 列出「defined in your project but are not present in your firestore indexes file」的索引或 field overrides（單一欄位的索引設定）時，會分兩次問要不要刪除，兩次都回答 N（直接按 Enter 就是 N）：留著不影響新版，回到舊版時可能還用得到；不要加 `--force`。從這裡開始直連 Firestore 被擋住，用量帳本就是上限。索引那部分讓沒有查詢用到的大欄位不建索引（作答紀錄的每題作答與題號清單、筆記與投稿內文等），省下索引的儲存費。
   2. `firebase deploy --only storage --project shaneweb`，然後在 Console → Storage → 規則確認。要分開，是因為 Firebase CLI 先替每個目標做好準備才開始發布，而 Storage 的準備要查專案的 bucket；Spark 專案可能查不到（見「Cloud Storage 與舊圖片」），合在一起下的話，Firestore 的規則也會跟著發布失敗。這一步在 Spark 上失敗的話，留到第 8 步。
8. 升級 Blaze 之前依序做下面四件事，然後才升級 Blaze。腳本每讀一份文件花 1 次讀取；在 Spark 上這些讀取跟網站共用每天 5 萬次的免費額度（網站平常一天就用 2–4.5 萬次），就算跑完，網站當天也少了這麼多次，可能晚上就用完、雲端功能停到隔天 16:00，所以每次都在剛重置後跑。文件可能上萬份時（例如作答紀錄很多），1、2 兩件改在升 Blaze 後馬上做也可以：每 10 萬份文件約 US$0.03–0.06，那幾分鐘裡當天上限也不會用完，超大文件不會造成超出。在 Spark 上當天的免費額度用完時（腳本或網站用完都一樣），網站的雲端功能暫停到台灣 16:00（夏季 15:00）：卡片顯示「同步暫停」和恢復時間，討論區讀不到新內容時顯示「今天的雲端額度已用完，暫時無法讀取共享投稿，額度恢復後重新整理網頁即可。」，發文的按鈕停用幾分鐘；Vercel 的函式 log 一直出現 `[cloud] usage ledger lease failed` 和 `[cloud] Firestore error answered as resource-exhausted`（`code` 是 8 或 429）。這不是新版壞了，不要 Rollback，重置後自己恢復。
   1. 第 2 步的金鑰檔已經刪了的話，先在 Firebase Console → 專案設定 → 服務帳戶再產生一把。在台灣 16:00（夏季 15:00）每日額度剛重置後，在專案資料夾裡執行 `FIREBASE_SERVICE_ACCOUNT_KEY="$(cat /金鑰檔的完整路徑.json)" npx tsx scripts/find-oversized-documents.ts`。它列出直連時期寫入、比伺服器上限還大的作答紀錄、投稿與回覆（網站自己從來不會寫這麼大的文件）。中途額度用完的話，腳本停下並說讀到第幾份（已經列出的就是找到的，什麼都沒刪），網站的雲端功能也會暫停到下一次重置；這時不要在 Spark 上重跑，升 Blaze 後再跑。
   2. 有列出的話，看過清單後執行 `FIREBASE_SERVICE_ACCOUNT_KEY="$(cat /金鑰檔的完整路徑.json)" npx tsx scripts/find-oversized-documents.ts --delete`（`--delete` 放在最後），把它們刪掉（投稿連同它的回覆、讚和檢舉），最後印出 `Deleted 3.` 這樣的一行（3 是刪掉的份數）。它會先把全部文件再讀一遍，讀完才刪，所以在 Spark 上等下一次重置後馬上跑，或升 Blaze 後再跑。不清掉的話帳本照常運作，但讀到它們時同時在進行的讀取可能超過當天上限（第 3 節）。
   3. 用的是第 2 步那一把（Vercel 也在用）的話，只刪掉金鑰檔，不要到 Google Cloud 刪金鑰。如果是為了這一步另外產生的金鑰，先打開金鑰檔記下 `private_key_id`，再到 Google Cloud Console → IAM 與管理 → 服務帳戶 → 點 `firebase-adminsdk` 開頭的帳戶 → 金鑰，刪掉 ID 跟它相同的那一把（只刪檔案的話金鑰仍然有效；不要刪到 Vercel 正在用的那一把，刪了網站的雲端功能會全部停止），最後才刪掉金鑰檔。金鑰檔都不要留在專案資料夾。
   4. 決定 Storage 舊圖片怎麼處理（見「Cloud Storage 與舊圖片」）。要撤銷 token 或刪除檔案的話，在升 Blaze 之後、確認 Storage 的規則之後馬上做：在 Spark 上兩個 Console 都看不到 bucket。

   升級之後，第 7 步的 Storage 規則沒有發布成功的話，先再執行一次 `firebase deploy --only storage --project shaneweb`，在 Console 確認 Storage 的規則已經是全部拒絕，再做其他事（包括留到 Blaze 上跑的腳本）：升級後 bucket 恢復存取，還在的舊規則讓任何人讀取、讓登入者上傳圖片（每檔 2 MB 以內），這些都不在上限內。Firestore 的規則發布之前就升級的話，直連仍然沒有上限。

- **第 7 步的順序跟平常相反。** 平常先發布規則再部署網站；這次規則會拒絕所有直連，要等網站全部改用 API、舊分頁都換掉之後才能發布。先發布的話，還在跑舊程式的分頁無法同步，也讀不到討論區和公告。
- **第 7 步之後要回到舊版**：已經升了 Blaze 的話，舊規則等於沒有上限，先在 Firebase Console 把方案改回 Spark。依 Firebase 文件，這樣降級不刪資料：Storage 的檔案還在，只是讀不到；Firestore 回到每天的免費額度（當天在 Blaze 上已經用掉的讀取算不算進去，文件沒有說明；算的話，雲端功能可能停到 16:00）。開始前用 `git status firestore.rules storage.rules` 確認這兩個檔案沒有還沒 commit 的修改（下面的 `git show … >` 和最後的 `git checkout` 會直接蓋掉它們），然後把舊規則寫回檔案並發布：`git show 09cbca4e:firestore.rules > firestore.rules`、`git show 09cbca4e:storage.rules > storage.rules`，再 `firebase deploy --only firestore:rules --project shaneweb` 與 `firebase deploy --only storage --project shaneweb`（Storage 這一步在 Spark 上失敗也沒關係，Spark 本來就存取不到 bucket）；接著 Rollback 網站，最後 `git checkout firestore.rules storage.rules`。順序跟上線時相反：先規則、再網站。之後檔案裡又是全部拒絕的規則，所以回到舊版期間不要再發布規則：要部署索引只用 `firebase deploy --only firestore:indexes --project shaneweb`，不要用第 7 步那行、`--only firestore` 或不加 `--only`，否則全部拒絕的規則會再上線，舊版網站就無法同步、讀不到討論區。
- `firestore.indexes.json` 要保持部署（`firebase deploy --only firestore:indexes --project shaneweb`）：公告查詢使用 `pushMessages` 複合索引。熱門題目的投稿分頁使用 `discussionPosts(questionId ASC, createdAt DESC)`，請在發布新版網站前確認這個索引已啟用；`fieldOverrides` 讓沒有任何查詢（新舊版程式都一樣）用到的大欄位不建單欄位索引。以後要用這些欄位查詢，先把對應的例外拿掉。

## 6. 設定網域

- 在 Authentication > Settings > Authorized domains 加入正式網站網域。
- 在 Vercel 專案的 Environment Variables 加入 `.env.example` 裡的五個 `NEXT_PUBLIC_FIREBASE_*`，以及只勾 Production 的伺服器變數（第 2 節），然後重新部署。
- 在 Google Cloud Console 的 APIs & Services > Credentials，打開 OAuth 2.0 Client「Web client (auto created by Google Service)」，在 Authorized redirect URIs 加入 `https://<正式網站網域>/__/auth/handler`。目前 `exam-tw.vercel.app` 和 `shane-web.vercel.app` 都開得到本站，兩個都要加；換網域時也要加新的一筆；沒加的話，按「跨裝置同步」再按「用 Google 登入」會停在 Google 的 `redirect_uri_mismatch` 錯誤頁。

### Google 登入的方式

- 登入不開彈出視窗，整個頁面轉到 Google，登入完回到原本那一頁。iPhone 主畫面 App 的彈出視窗關掉時網站無從得知，按鈕會一直停在「登入中」，所以全站改用轉導。
- Google 選帳號的畫面一直在 Google，搬到本站的是 Firebase 的中繼頁（`/__/auth/`）。轉導回來後，Firebase 要透過中繼頁讀結果。中繼頁若在 `firebaseapp.com`，就是嵌在本站裡的第三方頁面，Safari、Chrome 都會把它的儲存空間隔開，結果會遺失。所以網站在 https 下把自己的網域當成 `authDomain`（`resolveFirebaseAuthDomain`），`next.config.ts` 再把 `/__/auth/` 轉給 `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`。這個變數要維持 `<project>.firebaseapp.com`，改成本站網域會變成轉給自己。
- 本機用 http 開發時，Firebase 只能組出 https 的中繼頁網址，所以仍用 `firebaseapp.com`，轉導回來不會登入。要在本機測登入，需改用 https，並把本機的 `/__/auth/handler` 網址也加進 Authorized redirect URIs。

## Cloud Storage 與舊圖片

- 網站已經不用 Storage：分享到討論版只分享文字（筆記有圖片時提示「文字已共享；圖片僅保存在本機筆記。」），討論區的投稿表單下也寫著「目前僅共享文字，圖片保存在本機筆記。」；`storage.rules` 拒絕一切讀寫。
- 舊的共享投稿裡可能還有存在 Storage 的圖片網址。2026-02-03 起，Spark 方案的專案不能存取任何 Cloud Storage bucket（API 回 402 或 403；檔案還在，但升級 Blaze 之前都讀不到）。所以在 Spark 上，這些舊投稿的圖片本來就已經顯示不出來，上傳圖片也在這次改成只分享文字之前就已經失效。
- 升級 Blaze 後這些圖片會重新讀得到。`*.appspot.com` 的預設 bucket 免費保留：儲存 5 GB，每天下載 1 GB、上傳 2 萬次、下載 5 萬次；超過的用量要付費。
- 這些下載網址帶有 token。依社群回報（不是 Firebase 的文件），用帶 token 的網址下載不會檢查 `storage.rules`，所以要當作這些下載不在用量上限內。在意的話，升級 Blaze 後、確認 Storage 的規則之後馬上在 Firebase Console 撤銷這些檔案的 token，或刪除這些檔案（舊投稿的圖片會消失，刪除無法復原）；在 Spark 上兩個 Console 都看不到 bucket，升級前做不到。
- 以上在 2026-11-28 查證：<https://firebase.google.com/docs/storage/faqs-storage-changes-announced-sept-2024>。

## 7. 本機測試

需要 Firebase CLI 與 Java 21 以上（例如 `PATH=/opt/homebrew/opt/openjdk/bin:$PATH npm run test:rules`）。都只用 `demo-` 開頭的專案和 127.0.0.1 上的模擬器，不用金鑰，也不會連到正式資料庫。

- `npm run test:api-emulator`：每條 `/api/cloud` 路由和用量帳本，透過真正的路由程式與 Admin SDK，對 Firestore 模擬器檢查。
- `npm run test:rules`：規則拒絕瀏覽器的一切讀寫。網站用過的每個集合，未登入和資料擁有者各試一次讀取、列表查詢與寫入；同一批請求先在全部允許的規則下確認是合法的請求。另外比對 `firestore.rules`、`storage.rules` 的內容（不算註解）正好是全部拒絕的那幾行，所以清單以外的路徑也不會被打開；`storage.rules` 沒有模擬器，只靠這項檢查。
- `SMOKE_MODE=dev npm run test:api-smoke`：用這份程式在 port 3300 開一個 Next 伺服器（`next dev`；`SMOKE_MODE=start` 改用 `next start`，要先 `npm run build`），連 Firestore 與 Auth 模擬器（127.0.0.1:9099）、不用金鑰、每日上限調低，再用真正的 HTTP 走過登入、個人同步、討論區、公告、快取標頭、只接受一種寫法的網址，最後用完當天的寫入額度，確認回 503、`Retry-After` 指向下一個太平洋時間午夜，而且實際用量沒有超過帳本租出的額度。結束時只停掉自己開的伺服器；port 3300 已被占用時直接停止，不碰其他程式。`next dev` 同一個資料夾只能開一個，所以 `npm run dev` 開著時要用 `SMOKE_MODE=start`。
- 在網址加上 `?fsdebug=1`，這個分頁會在 console 記下每次 `/api/cloud` 呼叫的狀態，以及伺服器算的 Firestore 用量（回應的 `X-Cloud-Cost`）；`?fsdebug=0` 關閉。

## 同步範圍

- 未登入：繼續保存於目前瀏覽器。
- 第一次 Google 登入：合併本機與雲端的作答紀錄（歷屆試題模擬考與選擇題練習），依 `attempt.id` 去除重複。
- 登入後交卷：保留本機資料並上傳；伺服器拒絕的紀錄會留在本機，不會被當成其他裝置刪除。
- 刪除作答紀錄：伺服器在同一個交易裡刪除紀錄，並記進帳號的刪除紀錄（`users/{uid}/deletions/attempts`，保留最新 1000 筆）。其他裝置看到後也刪掉；已刪除的紀錄再傳上來時，伺服器會拒絕。
- 文字筆記依每題的 `updatedAt` 合併：伺服器保留較新的版本，較舊的上傳不會蓋掉較新的，較新的新增、修改或刪除會同步到其他登入裝置。
- 筆記圖片目前仍只保存在本機；Data URL 不寫入 Firestore，以免超過文件大小限制。
- 舊版隨機出題的紀錄原本就不保存，因此不會同步。
- 難題標記以登入帳號的完整題號清單同步，每次只上傳變更的部分。
- 題目與選項字體大小、淺色／深色模式及自訂配色會跟隨登入帳號同步；帳號已有雲端設定時，以雲端版本套用到新裝置。
- 每日抽題練習與歷屆試題模擬考的未完成進度會同步至 `users/{uid}/progress`。包含題目／選項順序、已選與已確認答案、刪去標記、已保存時間及接續題號；不包含題目圖片或筆記圖片。
- 「常錯題目」依歷屆試題模擬考與選擇題練習的交卷紀錄逐次累計，稍後答對不會刪除過去的答錯次數。

### 電腦／手機接續作答

兩邊登入相同 Google 帳號。原裝置停止操作並確認頂部同步完成，再在另一台裝置的每日練習或模擬考設定頁選擇「繼續作答」；不要按「重新選科／設定」放棄原題組。原裝置可以停在題目頁：它之後鎖定螢幕或切走時記下的時間不算作答，讀到另一台的新進度時就換成那一份，不會出現「作答進度衝突」。網站更新後，原裝置開著的頁面要先重新整理一次：更新前開啟的頁面照舊以時間較晚的為準，可能蓋掉另一台的作答。每日練習保存目前一組；模擬考依科目／年度各自保存。剛開啟但尚未作答、計時或換題的空白每日練習不會覆蓋雲端進度。

- 本機變更約每分鐘上傳一次（有很大的進度待傳時，例如整個類別的練習，全部改為每 5 分鐘一次）；切走或離開頁面、按「立即同步作答進度」時立刻送出，失敗時稍後自動再試；很大的進度在直接關閉分頁時送不出去，登出時也不會先送。關閉瀏覽器、換裝置或登出前，請先按「立即同步作答進度」並確認同步完成；離線進度會留在本機，下次開啟並連線後重試。另一台裝置的新進度，在重新載入、回到分頁時，或最多約 5 分鐘內出現（有很大的進度待傳時，兩台都開著最多約 10 分鐘；切走原本那台時立刻送出）。
- 同一組進度以整份草稿為單位，伺服器寫入前會比對版本；不會逐題合併兩台裝置同時編輯的內容，因此請避免兩台同時作答。這台的改動上傳時，一併送出這台裝置最後從雲端取得的版本：雲端已經是另一台裝置後來上傳、這台還沒讀到的不同進度時（交卷後清除草稿也一樣），不論哪台時鐘較快，都不會直接蓋掉它的作答。兩台從那個版本之後都作答過（選答案、刪去選項、交卷、重新開始或換一組練習）、內容也不同，就在「跨裝置同步」顯示「作答進度衝突」，由你選擇保留本機或雲端的進度；只有一台作答過，就以那一台的為準，不必選。打開一題、換題、離開或切走頁面時記下的時間和停在哪一題不算作答：另一台作答過時，這台記下的這些會被那一份取代。一台剛作答就關閉分頁、闔上筆電或斷線時，它的上傳可能到了雲端、回應卻沒回來；另一台接著作答後，這台仍會問一次。這時雲端那份已含這台的作答，這台在那之後沒再作答的話，選「保留雲端進度」。換裝置前確認頂部同步完成就不會發生。裝置時間應保持自動校正。
- 完成、重設或刪除使用保留的空值版本，避免較舊的未修改草稿重新出現。正在作答的裝置接收更新時不會強制跳題；設定頁的接續位置則跟隨最新版本。
- 未登入的首次草稿可加入第一個登入帳號；切換帳號後，上一帳號的草稿保留於該帳號的本機暫存，不上傳到新帳號。登出後在同一瀏覽器繼續編輯的草稿仍歸屬原帳號。

### 作答快捷鍵

每日練習與模擬考都支援 ↑↓ 選答案、←→ 換題、空白鍵刪去／恢復目前選項。方向鍵遇到已刪去的選項會停在「恢復」按鈕，按空白鍵即可恢復，不會把已刪去的選項選為答案。刪去已選答案會先取消選取；恢復不會自動選回。每日練習確認答案後不允許再修改。

Ctrl＋Enter（Mac：⌘＋Enter）在模擬考可交卷，仍走原本的未作答確認流程；每日練習每題都可用同一快捷鍵確認答案，再按一次前往下一題，最後一題則完成練習。尚未選答案時不會確認或跳題。長按不重複觸發；筆記輸入框、對話框保留原本鍵盤行為，方向鍵換題不會交卷。

## 共享詳解與討論

- 所有人都能讀取公開投稿與回覆，由網站的伺服器提供，CDN 快取約 1 分鐘。別人新的投稿、回覆和讚，要重新整理網頁才會看到：投稿會清快取，但剛發文後的第一次重新整理可能還是舊的，再重新整理一次就有；回覆和讚不清快取，重新整理後最慢約 6 分鐘才看得到，期間可能要再重新整理一次。很久沒人讀的試卷，第一次讀到的可能是幾分鐘前的內容，再重新整理一次就是新的。
- Google 登入後才能投稿、回覆、按讚或檢舉；自己的投稿、編輯、刪除、回覆和讚立刻顯示，在這一頁一直顯示到重新整理；8 分鐘內重新整理的話，新的一頁也顯示自己的版本，不會被較舊的快取蓋掉。所以在這些頁面裡，別的裝置之後對同一則的編輯或刪除看不到（8 分鐘後重新整理就看得到）；在這裡按讚、回覆、檢舉或編輯時伺服器說它已刪除的話，它就立刻消失。
- 自己按過哪些讚、檢舉過哪些投稿，和回覆、讚一樣，每則在打開網頁後第一次顯示時讀一次，之後不自動更新；在別的裝置或分頁按的讚和檢舉，重新整理網頁後才會顯示。在這裡按讚或收回後，讚數就是按下後的數字，直到重新整理。
- 投稿與回覆以匿名名稱顯示，但伺服器會保存 Firebase UID 以驗證作者權限；只有作者能編輯或刪除自己的投稿和回覆。
- 投稿使用軟刪除，避免遺留的子集合被錯誤顯示。
- 每篇投稿最多 5,000 字、每則回覆最多 2,000 字，由伺服器檢查（`src/server/cloud/discussions.server.ts`）。
- 每個帳號的發文頻率上限：投稿每分鐘 1 則、每天 30 則（分享到討論版也算投稿）；回覆每 10 秒 1 則、每天 100 則；檢舉每天 20 則；讚每天 300 個；編輯與刪除每天 100 次（沒改內容就儲存的編輯不算）。
- 共享投稿只支援文字，筆記裡的圖片保存在本機。
- Firebase 未設定時，開發環境仍會使用既有的本機投稿備援。

## 社群連結與歷史回報

- 問題回報表單已改為社群頁（現在是 `/line` LINE 社群與 `/threads` Threads 兩頁）；舊 `/report` 與 `/community` 網址會轉到 `/line`，不再送出回報。
- 社群頁不需要登入、不寫入 Firestore；Threads 連結與本機 QR Code 指向同一個公開主頁。
- 既有 `contentReports` 雲端資料、本機舊回報及其管理介面保留，不因移除表單而刪除使用者資料。
- `contentReports` 沒有 API，規則也拒絕瀏覽器讀寫；歷史雲端回報仍可在 Firebase Console 查看。

## 使用統計（Google Analytics）

- 只在 Vercel 的 Production 設定 `NEXT_PUBLIC_GA_MEASUREMENT_ID`；沒有這個變數時網站不會載入 GA，本機與 Preview 都不會送資料。
- 程式直接使用 gtag，不經過 `firebase/analytics`；評估 ID 來自連結到 Firebase 專案的 GA4 資源（G- 開頭）。所有呼叫都集中在 `src/lib/analytics.ts`。
- 每個頁面只傳路徑和 `utm_` 參數，`?question=`、`?q=`、`?result=` 不會送出，整頁載入時來自本站的 referrer 也會先清理；同一頁換題不算新的頁面瀏覽。歷屆試題討論版每題有自己的網址，但 GA 一律記成 `/exams` 和固定標題，所以統計資料不含題號。每題的搜尋成效看 Search Console。gtag.js 抽樣送出的診斷請求（`/td`、`/a`）會帶載入時的網域和路徑，無法用設定關閉，隱私權政策有說明。
- 社群貼文都連到首頁並帶 `utm_` 參數。第一筆頁面瀏覽記下來源後，`src/components/analytics.tsx` 會把首頁網址列的這些參數拿掉，複製網址分享時才不會把來源一起帶走。其他頁面不處理：每日抽題練習會把網址變動當成使用者操作，重設選好的科目。

| 事件 | 送出時機 |
| --- | --- |
| `practice_start` | 開始一組練習或一份試卷；法規克漏字在本輪第一次提交或看答案時 |
| `question_answered` | 確認答案、模擬考第一次選答、歷屆試題討論版選答後看解答 |
| `answer_revealed` | 沒有作答就看答案（含申論題） |
| `practice_complete` | 完成練習、交卷、法規克漏字的最後一題 |
| `paper_download` | 紙本練習卷的 PDF 下載成功 |

| 參數 | 值 |
| --- | --- |
| `practice_area` | `daily`、`exams`、`review` |
| `practice_mode` | `daily_quiz`、`mock_exam`、`law_cloze`、`paper`、`exams`、`wrong_retry`、`difficult_retry` |
| `subject` | 科目 ID |

- 用網址的 `?ga=off` 可以讓目前瀏覽器不再送出統計（例如作者自己的瀏覽器），設定會記住（還沒設定評估 ID 時也一樣），之後用 `?ga=on` 恢復。
- Google Search Console 用「HTML 標記」驗證：把標記 `content` 的值設成 Vercel Production 的 `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION`，重新部署後驗證。`vercel.app` 網域無法用 DNS 驗證，GA 代碼也不在 `<head>` 內，所以不能用這兩種方式。
- GA4 資料串流的「加強型評估」（Enhanced measurement）必須保持關閉：網站自己送頁面瀏覽，開著會重複計算；而且 `?q=` 是題號，會被當成站內搜尋事件。
