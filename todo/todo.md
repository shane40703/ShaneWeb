# Todo

已完成的需求請見[歷史紀錄](歷史紀錄/todo-歷史紀錄.md)。
尚待確認的需求請見[待討論](待討論/todo-待討論.md)。

## 1.121 - 2026-11-28

狀態：已實作待審核

寫一份文件 我要把直接讀取firestore的部分都改成透過nextjs api 這樣才能防止濫用 還是有其他方式防止前端大量讀寫使firestore流量爆表 可以設上限的話也可以 主要是怕費用爆表
Spark太少了
我想要硬上限
我想要上限設在nextjs nextjs有spending limit firestore都透過nextjs存取 也等於有一個上限
我需要改動前的e2e test 然後改動後也跑一次 確保改動都沒有改壞任何東西 現在firestore的websocket連線可以改用polling 過程中有需要決策的部分不需要問我 把你的決策記錄下來在文件裡 做好之後我一次看 開始實作
補充需求：（自己的讚與檢舉）改成讓用戶自己重新整理網頁得到最新狀態 不需要自動更新
補充需求：（每 60 秒自動讀一次各則貼文的「回覆與讚」）我想要移除這個功能
補充需求：投稿列表也改成重新整理才更新

文件：[docs/firestore-abuse-protection.md](../docs/firestore-abuse-protection.md)（第六節是上線時你要做的事，第八節是我替你做的決定，第十節是測試與審查紀錄）

- [x] 跨裝置同步、網站公告、歷屆試題（討論版）的投稿、回覆、讚、檢舉與分享，都改由網站的伺服器讀寫；瀏覽器只保留 Google 登入，不再直接連 Firestore。
- [x] 每天的雲端用量有上限：預設 50 萬次讀取、10 萬次寫入；太平洋時間午夜重置，也就是台灣冬季 16:00、夏季 15:00。用完時「跨裝置同步」顯示「同步暫停」和恢復時間，紀錄都留在這台裝置，時間到自動繼續；討論區的按鈕停用，並寫出可以再發文的時間。
- [x] 不需登入的使用（討論區與網站公告的讀取、公告已讀回條）最多用掉每日額度的五分之一；用完時只停這些，登入後的同步與發文照常。
- [x] 補充調整：即時更新改成定時檢查：跨裝置同步在載入、回到分頁、恢復連線時和每 5 分鐘檢查一次；網站公告每 5 分鐘。背景分頁不檢查。很大的作答進度每 5 分鐘上傳一次，卡片提醒換裝置或登出前先按「立即同步」。
- [x] 補充調整：討論區的投稿、回覆、讚，以及自己按過的讚與檢舉，打開網頁時讀一次，之後不自動更新，重新整理網頁才會看到別人新的內容和別的裝置按的讚；回覆和讚沒讀到時，按「載入回覆與按讚」再試。自己發的投稿、回覆和按的讚會立刻顯示，重新整理後也看得到；按讚後的讚數就是按下後的數字。
- [x] 分享到討論版只分享文字，圖片留在自己的筆記裡。
- [x] 每個帳號的發文次數有上限，例如投稿每分鐘 1 則、每天 30 則；到了上限會寫出可以再試的時間，例如「今天的發文次數已達上限，16:00 後可以再試。」
- [x] 隱私權頁面改寫成新的資料流向。
- [x] Firestore 與 Storage 的規則改成拒絕瀏覽器的一切讀寫，也準備好清掉直連時期超大文件的腳本；發布規則（新版上線 1–2 天後）、清理和升 Blaze 由你來做（文件第六節第 7、8 步）。

### ai agent 實作時的決定

- 編號用 1.121：1.120 是 11/13 記下的錯題抽題需求。
- 上限數字、更新頻率、功能取捨與技術選擇都列在文件第八節；能用設定或改一處程式調整的，寫了怎麼改。
- 規則要等新版上線 1–2 天後才發布：還開著舊版的分頁仍直接讀寫 Firestore，太早發布會讓它們同步失敗。
- 舊的 Storage 圖片沒有刪除，留給你決定（文件第七節）。
- 直連時期寫進去的超大文件，清理腳本預設只列出、不刪除；看過後加上 `--delete` 才刪（文件第六節第 8 步）。

## 1.122 - 2026-12-07

狀態：未實作

原始需求：把這個版本需要手動設定的東西放進 todo.md。

1.121 上線要做的手動操作。以下都由網站管理者在 Vercel、Firebase 後台或終端機完成，不需要改程式。由上到下照順序做，順序不能換；每一步的完整說明在[文件第六節](../docs/firestore-abuse-protection.md#六上線順序你要做的事)。

### 正式部署前的設定

- [x] 在 Firebase Console 建立並下載新的服務帳戶金鑰，撤銷先前截圖中顯示的金鑰。新 JSON 檔請留在專案資料夾以外，後續清理舊資料時會用到。
- [x] 在 Vercel 設定 `FIREBASE_SERVICE_ACCOUNT_KEY`，值使用新下載的完整 JSON，類型為 Secret，環境為 Production。
- [x] 確認 Firestore 位於台灣（`asia-east1`），Vercel Functions 選擇香港（`hkg1`）。
- [x] 確認 Vercel Fluid Compute 已開啟。
- [x] 發布 Vercel Firewall 的 `API rate limit`。以 `/api/` 開頭的請求按 IP 計算，每 60 秒最多 300 次，超過回傳 429。
- [x] 在 Firestore 建立 `discussionPosts` 複合索引並確認已啟用。查詢範圍為集合，欄位依序為 `questionId` 遞增、`createdAt` 遞減。
- [x] 在 Vercel 的 Production 加入 Config 環境變數 `NODE_OPTIONS=--experimental-require-module`，讓 Firebase Admin SDK 的依賴可以載入。
- [ ] Vercel Pro 可以晚點再升：免費方案不會超額收費，用量超過時是整站暫停。跨裝置同步開始收費之前，或網站被暫停時，再升 Pro 並到 Settings → Billing → Spend Management 設花費上限（US$20，打開 Pause production deployments）。

### 正式部署及驗證

- [x] `main` 已推送，在 Vercel 重新部署到 Production 並套用新設定。
- [x] 修復後在正式站確認「跨裝置同步」卡片顯示「已同步」，舊作答紀錄和活動熱圖已恢復。
- [ ] 用電腦和手機登入同一個帳號，在一邊作答後按「立即同步作答進度」，另一邊重新整理確認看得到。
- [ ] 在一邊的討論區發一則投稿，另一邊重新整理網頁後看到（剛發文後可能要再重新整理一次）。
- [ ] 到 Firebase Console → Firestore → `usageLedger`，打開以今天日期命名的文件（台灣 16:00 以前是前一天的日期），`reads`、`writes` 會隨使用增加。
- [ ] 到 Vercel → 專案 → Logs，確認沒有 500。
- [ ] 有問題的話，用 Vercel 的 Instant Rollback 回到舊版。
- [ ] 提醒其他開發者：這幾天不要執行 `firebase deploy`，太早發布新規則會讓還開著舊版的人無法同步。

### 上線 1–2 天後（發布新規則）

- [ ] 執行 `firebase deploy --only firestore:rules,firestore:indexes --project shaneweb`。問要不要刪除索引時，兩次都直接按 Enter（不刪）。
- [ ] 執行 `firebase deploy --only storage --project shaneweb`。失敗的話先跳過，升 Blaze 之後再做一次。
- [ ] 到 Firebase Console 確認 Firestore 和 Storage 的規則都是全部拒絕。
- [ ] 過完一個完整的日子（台灣 16:00 到隔天 16:00）後，比較 `usageLedger` 那一天的 `reads` 和 Firebase Console → Firestore → 用量的讀取次數。帳本應該比較多；反而比較少，或多出好幾倍的話，回報給 AI agent。

### 升 Blaze

- [ ] 台灣 16:00 剛過時，在專案資料夾執行 `FIREBASE_SERVICE_ACCOUNT_KEY="$(cat /金鑰檔的完整路徑.json)" npx tsx scripts/find-oversized-documents.ts`，列出舊版留下的超大文件。
- [ ] 有列出的話，看過清單後在同一行最後加上 `--delete` 再執行一次，刪掉它們。
- [ ] 刪掉電腦上的金鑰檔。不要到 Google Cloud 刪金鑰，Vercel 還在用同一把。
- [ ] 決定以前分享到討論版的舊圖片要不要刪（文件第七節）。
- [ ] 到 Firebase Console 升級成 Blaze。
- [ ] Storage 的規則前面沒有發布成功的話，升級後馬上再發布一次，並確認是全部拒絕。
- [ ] 到 Google Cloud Console → 帳單 → 預算與快訊，設一個預算提醒（例如每月 US$5）。這只是通知，不會停止服務。
- [ ] 收到第一張帳單時，對照文件第五節的估算。
