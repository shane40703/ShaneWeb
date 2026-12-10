# 站內公告操作

公告只在網站開啟時顯示，不是手機系統通知，不需要通知權限或登入。開著的頁面每 5 分鐘檢查一次新公告，切回頁面或恢復連線時也會檢查；背景分頁不檢查。

## 上線設定

公告由網站的伺服器讀取（`/api/cloud/announcements`），瀏覽器不直接連 Firestore。伺服器使用 Vercel Production 的 `FIREBASE_SERVICE_ACCOUNT_KEY`（說明見 `.env.example`）；沒有設定時不會顯示公告，測試模式的標示會出現「公告連線失敗，將重試」。

伺服器的查詢仍需要 `pushMessages` 複合索引，`firestore.indexes.json` 要保持部署：

```sh
firebase deploy --only firestore:indexes --project shaneweb
```

若 Console 已有其他複合索引，保留它們；不要答應刪除不在本機檔案內的既有索引。

伺服器讀寫不受 Firestore 規則限制。專案裡的 `firestore.rules`、`storage.rules` 已改成拒絕瀏覽器的一切讀寫，但要等新版網站上線 1–2 天、還開著的舊版頁面都重新整理過後才發布（`firebase deploy --only firestore:rules,firestore:indexes --project shaneweb`；Storage 的規則另外用 `--only storage` 發布，原因見 README 第 5 節第 7 步）；在那之前 Console 上的舊規則讓舊版頁面照常收公告、送回條。程式修改不會自動發布 Firebase 規則，完整的上線順序見 [src/firebase/README.md](src/firebase/README.md)。

若網站比金鑰或索引先上線，當時已開著的頁面收不到公告，也不會一直重試，要重新整理（或斷線後再連上）才會開始接收；之後新開的頁面不受影響。GA 使用既有 `NEXT_PUBLIC_GA_MEASUREMENT_ID`。

## 發一則公告

Firebase Console → Firestore Database → 資料 → 建立集合 `pushMessages`，新增自動 ID 文件，填以下三欄：

| 欄位 | Firebase 型別 | 內容 |
| --- | --- | --- |
| `message` | string | 公告文字，可換行，1～2000 字元；不支援 HTML |
| `expiresAt` | timestamp | 未來的到期時間；注意 Console 顯示的時區，不要填字串 |
| `status` | string | 先填 `test`，確認後改 `live`；大小寫須一致 |

只填這三欄，不要另加欄位：每筆顯示與已讀的回條都會讀整份公告文件，加了長的欄位，每筆回條都多算用量（每多 4 KB 多算 1 次）。

1. 開啟 `https://exam-tw.vercel.app/?push_test=1`，角落會出現「測試模式」。
2. 新增 `test` 文件，等 1 分鐘以上再重新整理頁面（測試清單的快取最多約 1 分鐘才更新）；右下方會出現公告，按「已讀」後不再顯示。不重新整理的話，開著的頁面最慢約 7 分鐘出現。
3. 確認文字、期限和手機顯示，將同一文件的 `status` 改成 `live`。正式訪客開著的頁面通常幾分鐘內、最慢約 12 分鐘收到（正式清單的快取最多約 6 分鐘才更新，頁面每 5 分鐘檢查一次），作者也能再收到一次正式版本。
4. 完成測試後開啟 `https://exam-tw.vercel.app/?push_test=0` 關閉。開關保存在目前瀏覽器，不同瀏覽器各自設定。

未填／錯填 `status`、空白文字、無效／過期時間均不顯示。正式模式的公告清單只包含 `live`；測試模式包含 `test`、`live`。一次最多取 20 則未到期的公告，依到期時間先後逐則顯示。想撤下可將到期時間改成過去，或刪除文件；開著的頁面最慢約 12 分鐘撤下（原本的到期時間一到，頁面也會自己撤下）。沒有明顯更快的撤下方法：在 Vercel 清除快取也快不了多少，每個執行個體自己留的副本最多 5 分鐘，會再放回快取；重新部署能讓新開的頁面在部署完成後就看不到（新部署不沿用舊的快取），開著的頁面仍要等下一次檢查（約 5 分鐘），而且會丟掉執行個體手上沒用完的額度（docs/firestore-abuse-protection.md 10.5 第一項）。

**測試開關不是作者驗證**：知道網址的人都能開啟，測試訊息不能放機密。網站沒有新增、編輯或刪除公告的功能，伺服器只讀取公告；作者從 Console 操作依 IAM 權限。

## 已讀與統計

人次記在公告文件底下的子集合 `stats`，不必手動建立：測試版本看 `stats/test`，正式版本看 `stats/live`。

| 欄位 | 意義 |
| --- | --- |
| `delivered` | 顯示人次 |
| `read` | 已讀人次 |

更早的版本把人次寫在公告文件本身（`testDelivered` / `testRead`、`delivered` / `read`），這些欄位保留不動、也不再增加；總人次是公告文件上的舊欄位加上 `stats` 的數字，詳見 [docs/announcement-read-optimization.md](docs/announcement-read-optimization.md)。

「人次」定義：同一瀏覽器、同一文件 ID、同一個 test/live 階段各計一次。公告實際渲染於前景頁面才回報顯示；按「已讀」才回報已讀。到期或作者撤下不算已讀。多則公告逐則顯示，不會把還沒顯示的排隊訊息算進去。

- 文件底下 `receipts` 子集合保存隨機瀏覽器代碼及階段、顯示、已讀狀態。網站的伺服器在同一個交易中寫入回條、把 `stats` 的人次加 1，不更動公告文件本身。`lastReceiptId` 是最後一筆計入的回條代碼，不要手改。
- 重新整理、重連和多分頁的回報都會去重。改同一文件的文字或延長期限不重設已讀；要發新公告請新增文件。
- 測試與正式的本機已讀鍵、雲端 receipt 完全分開。別將已發布文件來回切換狀態當作新公告。
- 已讀先保存在本機；斷線時不阻擋作答，也不嘗試送出，連線恢復後馬上送。送出失敗的回條會等待一段時間才重試：網路或暫時性錯誤從 1 分鐘起、每次加倍、最長 1 小時，其中斷線、逾時造成的失敗在連線恢復時不必等完，馬上重試（再失敗就接著加倍），多人同時回報造成的衝突、請求太頻繁或當日額度用完則要等完；伺服器指定了重試時間時（例如當日額度用完、要等到重置），會等到那時再送，但最多等到該類錯誤的最長等待時間。伺服器拒絕等無法靠重試解決的錯誤從 1 小時起、每次加倍、最長 24 小時，連線恢復也要等完。等待結束後，在連線恢復、回到頁面或每 30 秒的檢查時重試；同一瀏覽器的多個分頁一次只由一個分頁送出。若重試時已過期、撤下或換階段，就不再補計；不追補不存在的曝光。
- 清除網站資料、換裝置、不同網域／瀏覽器會算新的人次；儲存被禁止時只能保留本次頁面狀態。這不是精準的不重複自然人統計。
- 公開匿名回報不是防灌票：伺服器限制每個隨機代碼只能增加一次，也限制每個 IP 每分鐘的請求數和每天的讀寫量，但不能防止惡意產生新代碼；不要把數字作為付款或安全依據。不需登入的請求（回條、公告與討論區的讀取）最多只能用全站每日額度的五分之一，所以升 Blaze 後灌回條不會讓個人同步與發文停下來；還在 Spark 時，這五分之一（預設 10 萬讀、2 萬寫）不比 Spark 每天的免費額度（5 萬讀、2 萬寫）少，又跟登入後的使用共用 Spark 的額度，仍可能用完 Spark 的額度，讓全站的雲端功能停到台灣 16:00（夏季 15:00）。
- 公告可公開讀取，receipt 不可列舉，也不連結 Google 帳號；網站不提供讀取人次的功能，人次在 Console 查看。公告清單由 CDN 快取，訪客的檢查大多不會用到 Firestore；每筆回報約 2 次讀取、最多 2 次寫入，計入全站每日用量上限中不需登入的那五分之一，額度用完時回條留在本機稍後再送。熱門公告的 `stats` 可能有寫入競爭，伺服器會馬上重試。在 Console 瀏覽資料的讀取不經過網站，不受這個上限管制。看完人次就關掉 Console 的資料分頁：它即時更新，開著時每筆新回條都會讓它再讀，算進 Firestore 的用量（在 Spark 上跟網站共用每天 5 萬次的免費讀取）。
- 清理公告時注意 Firestore 刪父文件不會連帶刪除子集合。確認不需保留數據後，再由管理者清理 receipts；不要只清零計數卻保留 receipts。

## GA4

所有公告共用 `push_delivered`、`push_read` 兩個事件，以 GA 的「事件計數」加總，不建立每則公告專屬事件或自訂人次變數。不傳公告 ID、文字或瀏覽器代碼。

只有新回報成功的瀏覽器會送 GA 事件。測試事件帶事件層級 `debug_mode: true`；正式事件不帶此參數（即使目前瀏覽器開著測試模式）。GA 停用、阻擋器、網路中斷或頁面在回報前關閉可能使 GA 與 Firestore 數字不同。

要防止測試進正式報表，**作者需在 GA4 另行設定**：

1. 管理 → 資料收集與修改 → 資料篩選器 → 建立「開發人員流量」篩選器，選擇排除。
2. 先設 Testing，打開 DebugView，以 `test` 公告確認兩種事件及 `debug_mode`。
3. 確認後將篩選器設 Active。排除只影響啟用後的資料，啟用前先檢查，正式排除不能事後取回。

單靠前端 `debug_mode` 不等於已啟用資料篩選器。`?ga=off` 的瀏覽器不送任何 GA 事件，測試時如需恢復用 `?ga=on&push_test=1`。

參考：[GA4 開發人員流量](https://support.google.com/analytics/answer/13296662)、[DebugView](https://support.google.com/analytics/answer/7201382)、[Firestore 原子交易](https://firebase.google.com/docs/firestore/manage-data/transactions)、[Base UI Toast](https://base-ui.com/react/components/toast)。

## 開發驗證

```sh
npm run typecheck
npx vitest run src/lib/push-messages.test.ts src/lib/push-messages-api.test.ts src/components/push-messages.test.tsx src/server/cloud/announcements.test.ts src/lib/analytics.test.ts
# 需要 Firebase CLI 與 Java 21，只使用 demo 專案及 127.0.0.1:8089
# 公告清單、回條與人次在伺服器上的檢查
npm run test:api-emulator
# 規則拒絕瀏覽器的一切讀寫，包括公告、回條與 stats
npm run test:rules
# 另開 Next 伺服器（port 3300，再加 Auth 模擬器 127.0.0.1:9099），以真正的 HTTP 檢查公告清單的快取標頭與回條
SMOKE_MODE=dev npm run test:api-smoke
# next dev 同一個資料夾只能開一個：npm run dev 開著時，改用正式版的建置
npm run build && SMOKE_MODE=start npm run test:api-smoke
```

本機開發與 e2e 沒有 Firebase 設定時，網站不會檢查公告，也不會呼叫 `/api/cloud`。Storybook：`Components/基礎 UI/PushMessageToast`，使用示範文字、不連 Firebase。部署後仍需以兩個瀏覽器實測：一般模式不能收到 test；test → live 兩邊均能收到；已讀重整不重複；到期自動消失；GA DebugView 與 Console 計數各自正確。
