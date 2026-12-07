# 保留租額度帳本，補強而不換掉

「讓每個執行個體用一筆交易向帳本預租一批額度、放在記憶體裡花」不是 AI 自創的 hack。它在分散式系統裡有名字、有前例：資料庫叫 escrow（1986），電信預付費叫 credit-control（IETF RFC 8506）。**CockroachDB Serverless 在 2021 年就用幾乎相同的結構（每個 pod 用一筆交易向系統表領一批額度）替客戶設「一期最多付多少」的上限。** 但「拿 Firestore 文件當這本帳」查不到任何官方範例或公開實作。網路上用 Firestore 做的限流器都是一個使用者一份文件、每次請求讀寫一次；Google 自己 2019 年的限流教學則把熱計數器放在 Redis。另一方面，**截至 2026 年 12 月，Blaze 上沒有任何對 Firestore 有效的硬上限**：預算只發通知；Firebase spend caps 不支援 Firestore，官方文件還寫明它「不是硬上限」；以程式停用帳單的官方範例也寫明不保證。所以在伺服器上擋，是唯一能做到「當天就停、只停 Firestore、絕不超過」的位置。你的實作在「不超支」這件事上是對的：租出總數不超過上限、出錯就拒絕、額度綁太平洋日期、先扣最壞情況。它跟成熟設計的差距在「浪費」：不回報實際用量，沒用完的不退回，租用量只看自己用得多快而不看帳本還剩多少。**建議保留，不要換成 Redis。** 上線前補四件小事：確認 Fluid compute 真的開著；帳本記下實際用量，並讓租用量隨剩餘額度縮小；設 Google Cloud 預算警示；改用只有 Firestore 資料權限的服務帳戶。等帳本的數字顯示作廢的額度常常超過上限的兩成，才做「退回」或改用 Upstash。

## 「租額度」有三十年前例，Firestore 上卻找不到一例

把一個總額切成幾份、先發給各個執行點自己花，是處理「消耗型額度」的標準手法，至少有四個成熟版本。O'Neil 1986 年的 escrow 交易先把一個數量「放進託管」，提交時沒用完的全部退回原欄位，中止時整筆退回（[O'Neil 1986](https://ics.uci.edu/~cs223/papers/p405-o_neil.pdf)）。電信預付費的 Diameter credit-control 由伺服器先保留一批單位給客戶端。客戶端每次更新都回報用了多少，伺服器扣掉實際用量，再保留下一批。每批有 Validity-Time；伺服器的監督計時器（建議設為有效期的 2 倍）到期時，就收回保留量（[RFC 8506](https://www.rfc-editor.org/rfc/rfc8506)）。YouTube 的 Doorman 把容量當「租約」發給客戶端，預設租約 60 秒、每 16 秒續約。它明說系統是「合作式」的，模擬中最高超出 106%（[Doorman 設計文件](https://github.com/youtube/doorman/blob/master/doc/design.md)）。**跟你的設計最像的是 CockroachDB Serverless。** 它的 RFC 開宗明義要讓按用量付費的使用者「設定一個計費週期最多願意付多少」。做法是每個 SQL pod 有自己的本機額度桶，定期從全域桶補充，而「每次呼叫都是一筆對系統表的交易」（[CockroachDB RFC](https://github.com/cockroachdb/cockroach/blob/master/docs/RFCS/20210604_distributed_token_bucket.md)）。也就是說，「用資料庫交易發一批額度給執行個體、在本機花」這個形狀，已經有資料庫廠商拿來管客戶的帳單上限。

但「這本帳放在 Firestore」找不到先例。Firestore 官方的分散式計數器與 Distributed Counter 擴充功能只計數，不擋任何東西（[分散式計數器](https://firebase.google.com/docs/firestore/solutions/counters)、[firestore-counter](https://github.com/firebase/extensions/blob/master/firestore-counter/README.md)）。Google 唯一碰到 Firestore 的限流教學（2019 年，所在的 repo 已封存）把限流狀態與熱計數器放在 **Redis**，只約每秒把結果寫回一份 Firestore 文件（[Google 封存教學](https://github.com/GoogleCloudPlatform/community/blob/master/archived/cloud-functions-rate-limiting/index.md)）。社群函式庫 firebase-functions-rate-limiter 用交易，一個使用者一份文件，每次檢查花 1 讀（擋下時）或 1 讀 1 寫（放行時）。它最後一次 npm 發布是 2022-06-13，實際上已無人維護（[GitHub](https://github.com/jblew/firebase-functions-rate-limiter)、[npm](https://registry.npmjs.org/firebase-functions-rate-limiter)）。這些都是「每個鍵、每次請求」的限流，沒有一個管全站的每日總額，更沒有租額度。這也說明了你為什麼需要租：每次請求都去 Firestore 檢查一次的話，檢查本身就是被計費的讀寫，等於把要管的用量翻倍。CockroachDB 也是嫌每次請求都問中央太重，才改成每個 pod 每 10–30 秒一筆交易（[CockroachDB RFC](https://github.com/cockroachdb/cockroach/blob/master/docs/RFCS/20210604_distributed_token_bucket.md)）。研究的限制是抓不到 Stack Overflow 的頁面，Firebase 員工在那裡的回答沒有逐一核對，所以結論是「沒找到」，不是「確定沒有」。

| | 你的設計 | CockroachDB Serverless | Diameter 預付費 | Doorman |
|---|---|---|---|---|
| 怎麼發額度 | Firestore 交易 | 系統表交易 | 伺服器保留 | 伺服器發租約 |
| 管的是 | 每日總額，不補充 | 會依速率補充的花費桶 | 預付餘額，不補充 | 速率、同時數 |
| 有效期 | 綁太平洋日期，換日就丟 | 依目標週期續租 | Validity-Time，逾時收回 | 預設 60 秒 |
| 回報實際用量 | 無 | 每次租用附上，帶序號去重 | 每次更新附上 | 定期續約 |
| 沒用完的 | 退回記憶體；執行個體回收時作廢 | 不退；當機時「寧可少算」 | 扣實際用量，其餘退回 | 可主動釋放，到期自動收回 |
| 每次發多少 | 100 讀起加倍到 2 萬讀 | 近期用量 × 10–30 秒，有上下限 | 伺服器決定，依最壞情況 | 依可用容量分配 |
| 中央連不上時 | 拒絕 | 改用備用速率繼續 | 業者選停止或繼續 | 業者選悲觀、樂觀或安全模式 |

表中 CockroachDB 的「每次租用附上用量、序號去重、備用速率」見它的 [api.proto](https://github.com/cockroachdb/cockroach/blob/master/pkg/kv/kvpb/api.proto)，「寧可少算」與「沒有退回欄位」見 [RFC](https://github.com/cockroachdb/cockroach/blob/master/docs/RFCS/20210604_distributed_token_bucket.md)。差距集中在「回報」與「退回」兩欄，以及租用量怎麼定。CockroachDB 也不退，但它的桶會依速率補充，作廢只是一個短暫的凹陷。你的每日額度不補充，作廢的部分當天就回不來了。「有效期」這一欄反而不必補。文獻裡的有效期主要用來防止舊額度在新的期間被花掉，你把記憶體裡的額度綁在太平洋日期、換日就丟，已經做到了。只加上有效期，帳本也不能安全地收回沒回報的額度：一個被凍結的執行個體醒來後可能還在花，把那份額度重新發出去就會超支。（這一點是研究筆記自己的推論，沒有文獻直接討論硬上限下不能收回的問題。）

## Blaze 至今沒有對 Firestore 有效的硬上限

Firebase〈避免意外帳單〉頁面明說預算警示不會暫停服務，進一步的建議是用預算通知以程式停用帳單（[Avoid surprise bills](https://firebase.google.com/docs/projects/billing/avoid-surprise-bills)）。這條路官方自己不打包票。預算通知一天送好幾次，第一次可能要等好幾個小時，用的還是估計值（[預算通知](https://docs.cloud.google.com/billing/docs/how-to/budgets-programmatic-notifications)）。停用帳單的範例會「關閉專案裡所有資源」，資源「可能無法挽回地被刪除」，連免費額度的服務也一起停，並且明寫照做「不保證」不超過預算（[停用帳單](https://docs.cloud.google.com/billing/docs/how-to/disable-billing-with-notifications)）。2026 年 9 月推出的 Firebase spend caps 仍是預覽版，只支援 AI Logic、App Hosting、Cloud Functions 與 Extensions。官方文件直接寫「spend caps 不是硬上限」：生效會延遲幾分鐘，延遲期間的費用照收（[Spend caps](https://firebase.google.com/docs/projects/billing/spend-caps)、[UserVoice 公告](https://firebase.uservoice.com/forums/948424-general/suggestions/46097443-allow-setting-a-maximum-amount-per-billing-cycle)）。App Engine 時代的每日花費上限從 2019 年起不能新設，之後全部移除（[App Engine 停用清單](https://docs.cloud.google.com/appengine/docs/standard/deprecations/shut-down?hl=en)）。調低 API 配額也不行：它算的是請求數，不是文件數，Google 明說它管的是請求量而不是花費（[Capping API usage](https://docs.cloud.google.com/apis/docs/capping-api-usage)），而一次查詢就能讀上千份文件。Firestore 的用量與限制頁面也沒有任何可以自訂的每日上限（[Usage and limits](https://firebase.google.com/docs/firestore/quotas)）。延遲的代價有真實案例：2020 年一個專案約兩小時讀了約 1,160 億次，帳單約 7.2 萬美元；7 美元的預算擋不住，帳單資料還晚了約一天（[The Register](https://www.theregister.com/2020/12/10/google_cloud_over_run/)）。

| 機制 | 對 Firestore 有效？ | 硬上限？ | 多久生效 | 觸發後 |
|---|---|---|---|---|
| Spark 免費額度 | 是 | 是 | 立即 | 當天停用 |
| Cloud Billing 預算與警示 | 是 | 否，只通知 | 數小時 | 寄信或送 Pub/Sub |
| 預算觸發停用帳單（官方範例） | 是 | 否，官方說不保證 | 數小時起 | 整個專案停，資源可能被刪 |
| Firebase spend caps（預覽） | 否 | 否，官方說不是硬上限 | 數分鐘 | 該服務停到月底 |
| 調低 API 配額 | 只算請求數 | 否 | 有延遲 | 回錯誤 |
| App Engine 每日花費上限 | — | 已移除 | — | — |
| Vercel Spend Management | 只管 Vercel 自己的費用 | 接近 | 每幾分鐘檢查 | 整個正式網站暫停 |
| 伺服器上的用量帳本（你的設計） | 是 | 是 | 立即 | 只停雲端功能 |

官方的態度等於「在你的應用程式裡自己做」。firebase-talk 上有人問怎麼防帳單攻擊，得到的回答是「沒有內建機制可以阻止」，最好的保護是收緊規則（[firebase-talk](https://groups.google.com/g/firebase-talk/c/Fuvnk5mPoSU)）；也有使用者轉述，Firebase 客服叫他用 Pub/Sub 和 Cloud Functions 自己做（[UserVoice](https://firebase.uservoice.com/forums/948424-general/suggestions/46097443-allow-setting-a-maximum-amount-per-billing-cycle)）。規則對伺服器卻無效，伺服器用的用戶端程式庫完全略過安全規則（[Security Rules](https://firebase.google.com/docs/firestore/security/get-started)）。所以在「全部經過 Next.js」的架構下，伺服器上的關卡不是取巧，而是唯一能放上限的位置。

把 Vercel、Upstash、Cloudflare、AWS 的文件湊起來，業界做法是分五層。第一層是只留一個入口，規則全部拒絕。第二層在邊緣先擋單一來源：Vercel WAF 在函式執行前就擋下，被擋的流量不收 CDN 與傳輸費（[WAF 費用](https://vercel.com/docs/vercel-firewall/vercel-waf/usage-and-pricing)）。第三層是花錢之前先查一個強一致的計數器，拿不到答案就拒絕。受管的閘道都說自己的配額只是盡力而為：AWS 直說「不要靠 usage plans 控制成本」（[AWS API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-api-usage-plans.html)），Cloudflare 說要嚴格就用 Durable Objects（[Cloudflare](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)）。第四層是一個不必重新部署就能扳的總開關。第五層是兩家帳單各自的警示或暫停。Vercel Spend Management 每幾分鐘檢查一次，可以暫停正式部署，但不包含 Marketplace 的整合（[Spend Management](https://vercel.com/docs/spend-management)）。你的方案已經有前四層（總開關就是 `usageLedger/control` 的 `paused`），第五層也有了 Vercel 那一半，缺的是 Google 那一半。

## 你的版本不會超支，問題在作廢的額度與三個沒驗證的前提

帳本的保證只靠一個不變式：每個執行個體只花它用交易租到的量。不管有幾個執行個體、活多久、在哪個區域，這都成立；執行個體突然消失，也只會少花，不會多花。出錯就拒絕，對應 Diameter 讓業者選擇的「停止服務」，以及 Doorman 的「悲觀模式」（[RFC 8506](https://www.rfc-editor.org/rfc/rfc8506)、[Doorman](https://github.com/youtube/doorman/blob/master/doc/design.md)）。這比 Google 自己的 API 配額嚴格：Cloud Endpoints 的配額有 ±30% 誤差（[Endpoints](https://docs.cloud.google.com/endpoints/docs/openapi/quotas-overview)），Service Infrastructure 還建議限流服務故障時全部放行（[Service Infrastructure](https://docs.cloud.google.com/service-infrastructure/docs/rate-limiting)）。目標是費用天花板而不是公平分配時，你的選擇是對的。

幾個細節也站得住。Node 的 Firestore 用戶端預設試 5 次，遇到 RESOURCE_EXHAUSTED 或 HTTP 409 時直接跳到最長的退避，下一次要等 30–90 秒（[transaction.js](https://unpkg.com/@google-cloud/firestore@9.4.1/build/src/transaction.js)、[backoff.js](https://unpkg.com/@google-cloud/firestore@9.4.1/build/src/backoff.js)）；`maxAttempts: 1` 加上自己從 0.25 秒起的重試，正好避開這個坑。Standard 版的讀寫依文件次數計費，跟大小無關，但傳輸費依回應大小計，儲存費也包含索引的開銷（[計費說明](https://firebase.google.com/docs/firestore/pricing)），所以依 4 KB 計次讓傳輸與儲存也有了上限。重試的交易嘗試收不收費，官方沒寫（[計費說明](https://firebase.google.com/docs/firestore/pricing)），每次嘗試都記是保守的那一邊。每日重置時間也對齊 Google 免費額度的太平洋午夜（[Usage and limits](https://firebase.google.com/docs/firestore/quotas)）。

代價在作廢。執行個體被回收時，手上沒花完的額度當作用掉。而且每次操作先扣最壞情況、沒用到的退回記憶體，所以手上的量不只是最後一次租的那一批。依設計文件，一個執行個體服務過一次登入後的頁面載入，手上約留 6,400 讀；一天有 20 個執行個體各服務一次載入就被回收的話，約作廢 13 萬讀，大約是 50 萬上限的四分之一（[設計文件 3.3](../docs/firestore-abuse-protection.md)）。網站平常一天用 2–4.5 萬讀（[設計文件第六節](../docs/firestore-abuse-protection.md)），所以平時這不成問題。問題在有人灌流量、或突發流量把請求分散到很多新的執行個體時。租用量只看自己用得多快就加倍到 2 萬讀，不看帳本還剩多少；接近用完時，幾個執行個體就能把剩下的全部拿走，被回收後一起作廢。文獻的做法是讓租用量隨剩餘額度縮小。CockroachDB 依近期用量，租足夠用一個目標週期（預設 10–30 秒）的量，並設上下限（[CockroachDB RFC](https://github.com/cockroachdb/cockroach/blob/master/docs/RFCS/20210604_distributed_token_bucket.md)）。bounded counter 永遠不給出超過可用量一半的權利（[Balegas et al. 2015](https://arxiv.org/abs/1503.09052)）。PostgreSQL 的序號快取可以接受作廢，是因為序號只要求不重複、不怕跳號（[PostgreSQL](https://www.postgresql.org/docs/current/sql-createsequence.html)），每日預算沒有這種餘裕。

第一個沒驗證的前提，是「一個執行個體同時服務很多請求」。這只在 Fluid compute 開著時成立。Fluid 從 2025-04-23 起才是新專案的預設，舊專案要自己在設定裡打開（之後要重新部署），或在 `vercel.json` 寫 `"fluid": true`（[Fluid compute](https://vercel.com/docs/fluid-compute)）。你的專案沒有 `vercel.json`，設計文件也沒提到 Fluid。開著時，一個執行個體常同時處理幾十個請求，高峰超過 250 個（[Vercel 部落格](https://vercel.com/blog/scale-to-one-how-fluid-solves-cold-starts)）。沒開時，每個同時進來的請求各自用一個執行個體，各自租額度、各自作廢，每 IP 與每帳號的記憶體限流也幾乎失效。另外，執行個體在請求之間會暫停，計時器不會跑；被終止前只有 500 毫秒的 SIGTERM 寬限（[Functions API](https://vercel.com/docs/functions/functions-api-reference)），不夠可靠地跑完一筆退回額度的 Firestore 交易。Vercel 的說法是，共享狀態要放在外部儲存，不能放在執行個體的記憶體（[Vercel KB](https://vercel.com/kb/guide/vercel-services-fluid-compute)）。全站上限遵守了這一點，帳本才是唯一的真相，記憶體裡只是預付的一份。每 IP 與每帳號的限流則沒有，實際上限約是「設定值 × 執行個體數」。設計文件把這兩種限流定位為「影響一個人能用掉多少，不影響總費用」，這個定位是對的，再搭配 WAF 規則就夠了。

另外兩個前提在帳本之外。一是資料庫版本：Enterprise 版的 Firestore 依大小計費，讀取每 4 KiB 一個單位，寫入卻是每 1 KiB 一個單位（[Enterprise 定價](https://firebase.google.com/docs/firestore/enterprise/pricing)）。你的程式寫入每 4 KB 才算 1 次，在 Enterprise 版上最多只算到實際的四分之一，所以要確認資料庫是 Standard 版。二是帳本只管得到經過你程式的流量：Firebase Console 資料檢視器的讀取照樣收費，而且帳單上分不出來（[計費問答](https://docs.cloud.google.com/firestore/docs/billing-questions)），你自己跑的腳本也不經過帳本。風險最大的是服務帳戶金鑰。它略過規則，也不經過你的程式，拿到它的人可以無上限地讀寫，而帳單警示要好幾個小時才會響。

## 換成 Redis 只是把自訂程式碼搬到另一家

如果「避免 hack」的意思是「用大家都在用的現成元件」，在 Vercel 上那個元件是 Upstash Redis 加 `@upstash/ratelimit`：Vercel KV 在 2024 年 12 月已經併入 Upstash，Vercel 的範本也指向它（[Redis on Vercel](https://vercel.com/docs/redis)）。它的每次檢查是一段原子執行的 Lua，單一區域的資料庫可以精確計數，每次也能扣不同的量（[Upstash 功能](https://upstash.com/docs/redis/sdks/ratelimit-ts/features)）。但它是**限流**函式庫，不是每日預算元件，要當硬上限得改掉三個預設。第一，檢查逾時（預設 5 秒）時它會放行請求（[Upstash 功能](https://upstash.com/docs/redis/sdks/ratelimit-ts/features)）。第二，固定窗格依固定的時間邊界切，不會對齊太平洋午夜（[Upstash 演算法](https://upstash.com/docs/redis/sdks/ratelimit-ts/algorithms)）。第三，預算低於 1,000 美元時，Upstash 自己的預算上限是把資料庫限流（[Upstash 定價](https://upstash.com/pricing/redis)），也就是你的限流器開始逾時，又回到第一點。此外，透過 Vercel Marketplace 買的整合不在 Vercel Spend Management 的範圍內（[Spend Management](https://vercel.com/docs/spend-management)）。最後你還是要寫一段自訂的 Lua（「已用加上這次超過上限就拒絕，否則加上去，並設到下一個太平洋午夜過期」），也還是要自己處理「逾時就拒絕」，只是程式從 Firestore 搬到了 Redis。

| 做法 | 每日上限精確？ | 多一個廠商與金鑰？ | 每月成本 | 主要問題 |
|---|---|---|---|---|
| 現行 Firestore 帳本加租額度 | 是 | 否 | 帳本本身只有每次租用 2 讀 1 寫 | 額度作廢 |
| Upstash，每個請求原子扣減 | 是（單一區域） | 是 | 推估 PAYG 約 US$4–7，或固定方案 US$10 | 預設逾時放行；Upstash 故障時雲端功能全停 |
| Upstash 加租額度 | 是 | 是 | 更低 | 一樣會作廢，一樣要自己寫 |
| Cloudflare Durable Object | 是 | 是 | 推估約 US$7–10 | 跨廠商多一跳 |
| Postgres 條件式 UPDATE（Neon） | 是 | 是 | 推估 US$19 起 | 計數器常被打，運算一直開著 |
| Vercel WAF 或 `@vercel/firewall` | 否 | 否 | 每百萬次放行 US$0.50 | 計數器各區域分開，窗格最長 10 分鐘，不能依成本扣 |
| Vercel Global Config 當計數器 | 否 | 否 | 每 100 次寫入 US$1 | 寫入最多 10 秒才傳到各地 |

Upstash 的推估，是用設計文件估的每月約 45 萬次 API 呼叫，每次「先扣、再更正」兩趟，乘上 PAYG 每 10 萬指令 US$0.20 算出來的。Upstash 的價格見[定價頁](https://upstash.com/pricing/redis)；Durable Objects、Neon、WAF 與 Global Config 的數字分別依據 [DO 定價](https://developers.cloudflare.com/durable-objects/platform/pricing/)、[Neon 定價](https://neon.com/pricing)、[WAF 限流](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting)與 [Global Config](https://vercel.com/docs/global-config)。

所以建議保留現行帳本。它唯一的外部依賴就是它要管的 Firestore，而 Firestore 掛了，雲端功能本來就不能用。換成 Redis 則多一個會讓全部雲端功能停擺的故障點，多一把金鑰，也多一張要另外設上限的帳單，這也是設計文件當初不選它的理由。帳本的衝突風險也低。官方沒有單一文件的固定寫入上限，只說取決於工作負載、建議實測（[最佳做法](https://firebase.google.com/docs/firestore/best-practices)），舊的經驗值是每秒持續寫入 1 次（[firestore-counter](https://github.com/firebase/extensions/blob/master/firestore-counter/README.md)）；租用量加倍到上限之後，就算忙碌時，每個執行個體也只是偶爾租一次。Redis 真正的優點在別處：它不會作廢額度，而且同一個 Redis 可以順便把每帳號的每日上限做成全站精確值。所以換不換應該由數據決定。觸發條件是：帳本記到的作廢量常常超過上限的兩成；Vercel log 裡常見帳本交易衝突（ABORTED 或 409）；或真的出現單一帳號跨執行個體用光額度。到那時再換：直接向 Upstash 購買，不經過 Marketplace，才能用它的預算上限；選和函式同一區域的單一區域資料庫（東京在 AWS 與 GCP 都有，見 [Upstash Global Database](https://upstash.com/docs/redis/features/globaldatabase)）；用自訂 Lua 扣減，逾時設 0.5–1 秒並一律拒絕；保留租額度，減少指令數。

## 上線前四件小事，第五件等帳本的數字

| 優先 | 做什麼 | 為什麼 | 工作量 |
|---|---|---|---|
| 1 | 在 Vercel → Settings → Functions 確認 Fluid compute 開著（剛打開的要重新部署），並在 repo 加 `vercel.json` 寫上 `"fluid": true`，讓這個前提寫進程式 | 沒開時，每個同時進來的請求各用一個執行個體，各自租額度、各自作廢，記憶體限流也失效 | 幾分鐘 |
| 2 | 每次租用時，順便把「上次以來實際用掉多少」寫進帳本。租用量改成「這個請求需要的量，加上近期約 30 秒的用量」，再以剩餘額度的一個比例為上限（例如十分之一，或 2 萬讀，取較小的） | 量得到每天作廢多少，也能和 Firebase Console 對帳；接近用完時，剩下的額度不會被幾個執行個體一次拿光 | 小，都在現有的那筆交易裡，不多任何讀寫 |
| 3 | 調整 Google Cloud 預算（升 Blaze 時 Firebase 會自動建立只發警示的預算），金額約 US$15／月，在 50%、90%、100% 時警示。不要接自動停用帳單 | Console、腳本、金鑰外洩、計量錯誤都在帳本之外，只有帳單看得到；自動停用帳單也要數小時才觸發，擋不住兩小時燒光的情況，還會停掉整個專案 | 幾分鐘 |
| 4 | 新建一個只有 `roles/datastore.user` 的服務帳戶（加 IAM 條件限定這個資料庫），換掉 firebase-adminsdk 的金鑰；同時確認資料庫是 Standard 版 | 金鑰外洩是唯一能繞過帳本的路，至少不要連其他 Firebase 服務的管理權一起交出去 | 約半小時 |
| 5（看數據） | 作廢量常超過上限兩成時，在回應送出後把手上多的額度退回帳本；或改用 Upstash | 補上成熟設計的「退回」 | 中 |

第 2 項讓帳本同時有「發出去多少」與「確定用掉多少」，兩者之差就是當天作廢或還沒回報的量，也是第 5 項做不做的依據。設計文件 10.6 已經安排上線後對照帳本與 Firebase Console 的用量。Console 的數字是估計值，正式數字以帳單為準（[Firestore 用量](https://firebase.google.com/docs/firestore/usage)）；兩邊差很多，就表示有程式路徑繞過了計量。

第 4 項換服務帳戶不用改程式。firebase-admin 的 Firestore 本來就接受服務帳戶金鑰；它只接受金鑰或應用程式預設憑證，其他憑證一律拒絕（[firebase-admin 原始碼](https://app.unpkg.com/firebase-admin@14.5.1/files/lib/firestore/firestore-internal.js)）。`roles/datastore.user` 是 Google 給服務帳戶讀寫資料用的預設角色，可以用 IAM 條件限定到一個資料庫（[Firestore IAM](https://docs.cloud.google.com/firestore/native/docs/security/iam)）。伺服器如果還用到 Firebase Auth 的管理功能或推播，要另外加對應的角色。完全不用金鑰的做法是 Vercel OIDC 加 Workload Identity Federation，Vercel 有官方步驟（[Vercel 連 GCP](https://vercel.com/docs/oidc/gcp)）。但 firebase-admin 的 Firestore 不能直接接它，可以之後再做。

第 5 項是唯一會讓帳本可用額度變多的改動。做錯了（例如重送時加回兩次）就會破壞硬上限，所以排在最後，而且要照文獻的規矩做：每筆退回帶執行個體 ID 和遞增序號，帳本記住每個執行個體最後一個序號，重複的不處理（[CockroachDB api.proto](https://github.com/cockroachdb/cockroach/blob/master/pkg/kv/kvpb/api.proto)）；先從記憶體扣掉再送出，送失敗就當作廢，方向永遠是少花。退回放在回應之後用 `waitUntil` 跑，它和函式共用同一個逾時（[@vercel/functions](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)）；不要指望 SIGTERM 的 500 毫秒。設計文件 10.5 已經把這個退回列為可選修正。每 IP 的限流照設計文件第六節第 4 步加 WAF 規則；Pro 方案的 WAF 可以用 IP 或 JA4 當鍵，窗格 10 秒到 10 分鐘（[WAF 限流](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting)）。記憶體裡的限流留著，當作免費的第一道篩子。

## 結論

這次研究改變的不是「要不要帳本」，而是風險在哪裡。這個設計的每一個簡化，包括作廢、不退回、記憶體限流、出錯就拒絕，錯的方向都是「少服務」，不是「多花錢」。所以它的弱點是可用性問題，而且可以用帳本自己記下的數字量出來。這正是它和 hack 的分別：hack 的正確性靠運氣，它的正確性只靠一個交易不變式。真正可能沒有上限的費用都在帳本外面：一把能繞過一切的金鑰、Console 與腳本、資料庫的版本，以及任何繞過計量包裝的程式路徑。把力氣花在守住這些邊界，比把帳本搬到 Redis 更能降低收到意外帳單的機會。

另一個值得記住的是順序。成熟設計裡最標準的一塊，是「退回沒用完的額度」，而它也是唯一可能削弱硬上限的補強。上限是平常用量的十倍以上，先量、再決定要不要做，才同時符合「不用 hack」和「絕不超支」這兩個要求。
