# Enforcing a global usage quota / rate limit from Next.js API routes on Vercel Functions (state of knowledge: 2026-12-04)

Scope note: notes cover (a) Vercel's function instance model as it bears on keeping quota state in instance memory, (b) the standard building blocks for global counters and limits that work from Vercel, with cost, latency, consistency and failure behaviour, and (c) what Vercel, Upstash, Cloudflare and Google officially recommend. Every Vercel docs page fetched shows a `last_updated` date, which is given next to each citation. Vercel renamed products during 2026 (Edge Config is now **Global Config**). Prices and defaults change often, so recheck anything you plan to rely on. Labels used: **[Official]** = vendor documentation, changelog or vendor source code; **[Vendor blog]** = vendor marketing or engineering blog; **[Community]** = third-party or anecdotal; **Inferences** = my own reasoning.

---

## 1. Vercel Fluid compute and the function instance model (defaults, concurrency, lifetime, shutdown, guidance on global state)

### Takeaway
Fluid compute has been the default for **new** projects since **2025-04-23**. Existing projects must opt in (dashboard toggle or `"fluid": true` in `vercel.json`). Under Fluid, one Node.js instance serves many concurrent requests. Vercel publishes no cap on this; it has observed "dozens" per instance, with peaks above 250. Instances are **paused between requests**, so no CPU runs and timers don't fire. Instances are recycled with no published lifetime. Termination sends `SIGTERM` with only **500 ms** of grace. Vercel endorses in-memory state only as a cache. Its own guidance says shared state belongs in an external store such as Redis, not in instance memory.

### Cited Findings
**Default and enabling**
- [Official] "As of April 23, 2025, fluid compute is enabled by default for new projects." You can enable it in Project → Settings → Functions → Fluid Compute toggle → Save → **redeploy**, or with `vercel.json` `{"fluid": true}` "for specific environments or deployments". When it is enabled in the dashboard it applies to all deployments of the project. — [Vercel Docs: Fluid compute, last_updated 2026-08-24](https://vercel.com/docs/fluid-compute)
- [Official] "Fluid compute is enabled by default for new projects created on or after April 23, 2025. For existing projects, you can enable it from the Functions settings." — [Vercel Docs: What is Compute?, 2026-08-11](https://vercel.com/docs/fundamentals/what-is-compute)
- [Official] The changelog "Fluid compute is now the default for new projects" tells users to "Enable Fluid for your existing projects". I found no changelog entry that forces migration of existing projects. — [Vercel changelog](https://vercel.com/changelog/fluid-compute-is-now-the-default-for-new-projects) (seen through search results; not fetched in full)
- [Official] Fluid supports the Node.js, Python, Edge, Bun and Rust runtimes. Optimized concurrency is available only on Node.js and Python. — [Fluid compute docs](https://vercel.com/docs/fluid-compute)

**Concurrency per instance**
- [Official] "In the traditional serverless model, one instance processes one request at a time… Fluid compute starts a new instance only when no running instance has spare capacity. Additional requests reuse existing instances while they're still processing work, so one instance serves many invocations concurrently." — [What is Compute?](https://vercel.com/docs/fundamentals/what-is-compute)
- [Official] Functions-limits table: "Concurrency: Scales automatically based on demand". No per-instance number is published. — [Vercel Functions Limits, 2026-08-24](https://vercel.com/docs/functions/limitations)
- [Vendor blog] Instances "regularly handle dozens of requests concurrently". "Peaks exceed 250 concurrent requests per instance". "Most instances handle at least 3 concurrent requests, and many handle 11 or more." — [Vercel blog "Scale to one: How Fluid solves cold starts", Malte Ubl & Tom Lienard, 2025-09-18](https://vercel.com/blog/scale-to-one-how-fluid-solves-cold-starts)
- [Official] 1,024 file descriptors are "shared across all concurrent executions (including runtime usage)". This is one practical ceiling on concurrent outbound connections per instance. — [Functions Limits](https://vercel.com/docs/functions/limitations)
- [Community] One third-party "agent skill" page shows a `"concurrency": 10` setting in `vercel.json`. I could not confirm it in any Vercel doc, so treat it as unverified. — via search (tonsofskills.com), not an official source

**Lifetime, pausing, pre-warming, recycling**
- [Official] "When the first request arrives, Vercel starts an instance… After all requests complete, the instance is paused, and no CPU or memory charges apply until the next invocation." Provisioned memory is "Billed for the entire instance lifetime" and "Billing continues until the last in-flight request completes." — [Fluid compute pricing, 2026-06-16](https://vercel.com/docs/functions/usage-and-pricing)
- [Official] "Between requests, an instance is paused, and you pay nothing." Shared state should go in an external store such as Redis, not instance memory, "because instances are paused between work". Connections can close "when an instance is recycled or a duration limit is reached". — [Vercel KB: How Vercel Services run on Fluid compute, 2026-06-30](https://vercel.com/kb/guide/vercel-services-fluid-compute)
- [Vendor blog] "We always keep at least one function instance running" (scale to one). On Pro/Enterprise, the current production deployment stays warm if it was invoked in the last 14 days. Pre-warming prevents about a third of potential cold starts. 99.37% of requests see no cold start. — [Scale to one blog, 2025-09-18](https://vercel.com/blog/scale-to-one-how-fluid-solves-cold-starts)
- [Official] Pre-warmed instances exist on production deployments. Bytecode caching applies to production only. "Cold starts can still happen, such as during periods of low traffic." — [What is Compute?](https://vercel.com/docs/fundamentals/what-is-compute)
- [Official] Vercel publishes no maximum instance lifetime or idle timeout. None of the fetched pages states one.
- [Official, AWS comparison] Lambda freezes environments between invocations. It "terminates execution environments every few hours to allow for runtime updates and maintenance—even for functions that are invoked continuously. You should not assume that the execution environment will persist indefinitely." Background callbacks that did not finish "resume if Lambda reuses the execution environment". — [AWS Lambda: execution environment lifecycle](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtime-environment.html) (undated page)

**Shutdown signals and hooks**
- [Official] "A SIGTERM signal is sent to a function when it is about to be terminated, such as during scale-down events… Your code can run for up to 500 milliseconds (30 seconds for container images) after receiving a SIGTERM signal. After this period, the function instance will be terminated immediately." This is supported on Node.js, Bun, Rust, Python and container images. — [Functions API Reference, 2026-08-11](https://vercel.com/docs/functions/functions-api-reference)
- [Official] Graceful shutdown was announced on **2025-09-08**: "up to 500 milliseconds" for Node.js and Python. — [Vercel changelog](https://vercel.com/changelog/vercel-functions-now-support-graceful-shutdown)
- [Community] One report says SIGTERM is logged on successful invocations when `maxDuration = 1800` on Next.js 16 with Fluid. The thread had no answer. — [Vercel Community thread](https://community.vercel.com/t/max-duration-of-1800s-causes-successful-functions-to-log-sigterm/47317)
- [Official] On an uncaught exception or unhandled rejection, "Fluid compute logs the error and lets current requests finish before stopping the process." — [Fluid compute docs](https://vercel.com/docs/fluid-compute)
- [Official] Request cancellation is opt-in through `"supportsCancellation": true` in `vercel.json`. When it is enabled, a client disconnect terminates the function, and "the execution context can be reclaimed at any time after cancellation. If you have work that must complete (such as flushing logs, writing to a database…), wrap it in waitUntil or after." — [Functions API Reference](https://vercel.com/docs/functions/functions-api-reference)
- [Official] `attachDatabasePool(pool)` "ensures that idle pool clients are properly released before functions suspend". It supports pg, mysql2, MariaDB, MongoDB, ioredis and Cassandra. — [@vercel/functions API reference, 2026-09-03](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)

**Official statements on in-memory or global state**
- [Official] "Fluid compute lets multiple invocations share the same physical instance and its global state. Functions can reuse resources across invocations, such as in-memory caches and established database connections." — [What is Compute?](https://vercel.com/docs/fundamentals/what-is-compute). This presents in-memory state as a performance cache, not as a source of truth.
- [Official] Shared state belongs in Redis or another external store, not instance memory. — [Vercel KB, 2026-06-30](https://vercel.com/kb/guide/vercel-services-fluid-compute)

**Regions, durations and pricing context**
- [Official] Functions run in one region by default (`iad1`). Pro can deploy to up to 3 regions and Enterprise to all. Fluid defaults are 300 s duration on Hobby (also its maximum), and 300 s default / 800 s maximum on Pro and Enterprise (1,800 s in beta). Memory is 2 GB/1 vCPU by default (4 GB/2 vCPU maximum on Pro). — [Fluid compute docs](https://vercel.com/docs/fluid-compute); [Functions Limits](https://vercel.com/docs/functions/limitations)
- [Official] Pro on-demand prices: invocations $0.60 per million; Active CPU from $0.128/h (iad1); provisioned memory from $0.0106/GB-h. Hobby includes 4 CPU-h, 360 GB-h and 1M invocations per month. — [Fluid compute pricing](https://vercel.com/docs/functions/usage-and-pricing); [Fair use guidelines, 2026-11-12](https://vercel.com/docs/limits/fair-use-guidelines)

### Inferences
- The owner's assumption that "one instance serves many concurrent requests" holds **only when Fluid is enabled**, and on Node.js only. A project created before 2025-04-23 that never toggled Fluid still runs one request per instance, so every in-memory pool and limiter would be per-request-ish and constantly cold. The owner should check the toggle.
- The assumption that an instance "lives for a while" is true on average, but nothing guarantees it. Three things work against it. First, instances are **paused** between requests, so `setInterval` / `setTimeout` lease-renewal or flush timers do not run while idle; they resume, late, on the next request. Second, instances are recycled with no published lifetime. Third, scale-out creates extra instances and scale-down kills them with 500 ms notice. Multi-region (Pro, up to 3 regions) and AZ failover each add separate instance sets.
- 500 ms after SIGTERM is enough to fire one HTTP request. It is not dependable for a Firestore transaction that returns unused leased quota to the ledger, especially if Firestore is far from the function region. Any quota leased into an instance must therefore be treated as **consumed** when the instance dies. That is safe for a hard cap but wastes budget.
- A per-IP or per-account limiter held in memory enforces roughly `limit × (instances) × (regions)`. That is acceptable as a cheap first filter but cannot be relied on as a guarantee. Fluid's concurrency makes it better than it was under one-request-per-instance, but not exact.

### Gaps
- Vercel publishes no number for maximum concurrency per instance, idle-instance lifetime, or maximum instance age.
- I could not confirm whether SIGTERM is delivered on every recycle or only on "scale-down"-type events. No document says whether paused instances are ever killed without SIGTERM.

---

## 2. `waitUntil` (`@vercel/functions`) and Next.js `after()`: guarantees and limits

### Takeaway
`waitUntil(promise)` keeps the invocation alive after the response is sent. It shares the function's **`maxDuration`** deadline and is **cancelled on timeout**. It is the official way to finish post-response work such as Upstash's analytics `pending` promise. It is reliable only within that deadline and is not a durable queue: if the instance crashes, the work is lost.

### Cited Findings
- [Official] "Extends the lifetime of the request handler for the lifetime of the given Promise… Promises passed to `waitUntil()` will have the same timeout as the function itself. If the function times out, the promises will be cancelled." It is available in Node.js and Edge. — [@vercel/functions API reference, 2026-09-03](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)
- [Official] `getDeadline()` "Returns the shared invocation deadline… This includes request processing and asynchronous `waitUntil` tasks." — [same page](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)
- [Official] For Next.js 15.1 and later, Vercel recommends the built-in `after()` from `next/server` "**instead** of `waitUntil()`". `after()` does not block the response, and `maxDuration` extends its timeout. — [same page](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)
- [Official] The `context` parameter `{ waitUntil }` on handlers is deprecated in favour of `@vercel/functions`. — [Functions API Reference](https://vercel.com/docs/functions/functions-api-reference)
- [Official] Work that must complete after a client disconnect (with cancellation enabled) should be wrapped in `waitUntil` or `after`. — [Functions API Reference](https://vercel.com/docs/functions/functions-api-reference)
- [Official, AWS comparison] Lambda has "no independent post-invoke phase". Unfinished callbacks only resume if the environment is reused. — [AWS Lambda lifecycle](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtime-environment.html)

### Inferences
- For a Pages Router API route, `waitUntil` from `@vercel/functions` is the tool to use. My understanding of the Next.js docs is that `after()` is documented for App Router surfaces (Server Components, Server Actions, Route Handlers, Middleware), but I did not re-verify this.
- `waitUntil` does not stop an instance from being frozen. Rather, the invocation counts as in-flight until the promise settles, so provisioned memory keeps billing. Waiting on a slow Firestore transaction inside `waitUntil` therefore costs memory-time.
- Under a hard cap, never move the **quota check** into `waitUntil`. Only bookkeeping may run there, such as analytics or returning leftover tokens. Anything that must happen before spending Firestore money has to be awaited inline.

### Gaps
- No document states what happens to `waitUntil` promises when SIGTERM arrives before `maxDuration`. They presumably get the same 500 ms.

---

## 3. Upstash Redis and `@upstash/ratelimit`

### Takeaway
`@upstash/ratelimit` is the library Vercel's templates point to. It does each check-and-update **atomically in a single Lua `EVAL`**, so a single-region database gives exact global counting under concurrency. It supports fixed window, sliding window and token bucket, and variable cost per request (`limit(id, { rate: n })`). By default it **fails open**: after a 5 s timeout the request is allowed. Multi-region mode can exceed the limit "by a small margin". Pay-as-you-go costs $0.20 per 100K commands, and Upstash offers its own **hard monthly budget cap**: when the budget is reached the database is rate-limited and the bill stops. That means your limiter starts timing out, so you must handle failures **fail-closed** yourself.

### Cited Findings
**Algorithms and atomicity**
- [Official] Fixed window: "Very cheap"; "Can cause high bursts at the window boundaries to leak through." Sliding window: "only an approximation, because it assumes a uniform request flow in the previous window". Token bucket: "Expensive in terms of computation" and "Not yet supported for `MultiRegionRatelimit`". Window resets follow "fixed time boundaries (which depend on the period), not on when the first request was made." — [Upstash ratelimit: Algorithms](https://upstash.com/docs/redis/sdks/ratelimit-ts/algorithms) (undated)
- [Official source code] Each algorithm is a single Lua script run through EVAL, so the read, increment and expiry happen atomically.
  - **Fixed window** always runs `INCRBY key incrementBy` and sets `PEXPIRE` on the first hit. The script does not reject; the caller compares. **Rejected requests therefore still consume count.**
  - **Sliding window** checks the weighted count first and returns `-1` **without incrementing** when over the limit.
  - **Token bucket** subtracts `incrementBy` from the refilled tokens and writes nothing when there are too few, so rejected requests do not consume.
  - A negative `incrementBy` in the sliding window refunds tokens.
  — [ratelimit-js `src/lua-scripts/single.ts`, main branch, read 2026-12-04](https://raw.githubusercontent.com/upstash/ratelimit-js/main/src/lua-scripts/single.ts)
- [Official] Custom rates: `ratelimit.limit("identifier", { rate: batchSize })` subtracts a value other than 1. Dynamic limits (`dynamicLimits: true`, `setDynamicLimit({limit})`) change the limit at runtime for fixedWindow, slidingWindow and tokenBucket, but not for multi-region. — [Upstash ratelimit: Features](https://upstash.com/docs/redis/sdks/ratelimit-ts/features)

**Ephemeral cache, timeout, pending/analytics, multi-region**
- [Official] `ephemeralCache` is a `Map` created outside the handler (the default is `new Map()`; `false` disables it). It records **blocked** identifiers until their reset time and denies them without calling Redis (`reason: "cacheBlock"`). "In serverless environments, the cache persists only while the function instance is warm." — [Features](https://upstash.com/docs/redis/sdks/ratelimit-ts/features)
- [Official] `timeout` defaults to 5 seconds. If the check exceeds it, the request is allowed through "regardless of what the current limit is", and the `reason` field indicates a timeout. — [Features](https://upstash.com/docs/redis/sdks/ratelimit-ts/features). The overview page says the same: on timeout "the request is allowed by default". — [Overview](https://upstash.com/docs/redis/sdks/ratelimit-ts/overview)
- [Official] `analytics` is off by default. When enabled, each `limit()` sends analytics to Redis (+1 `ZINCRBY`). `limit` returns a `pending` promise, which should be passed to `waitUntil` so background syncing isn't dropped. — [Features](https://upstash.com/docs/redis/sdks/ratelimit-ts/features); [Costs](https://upstash.com/docs/redis/sdks/ratelimit-ts/costs)
- [Official] `MultiRegionRatelimit` checks the closest database and replicates asynchronously through CRDTs: "there is no way to guarantee the set ratelimit is not exceeded by a small margin." — [Features](https://upstash.com/docs/redis/sdks/ratelimit-ts/features)
- [Official] A Global Database sends all writes to the primary region and replicates them asynchronously. It is "an eventually consistent database", and reads may be stale. Upstash's internal p99 figures: read <1 ms and write <5 ms within the same region; <50 ms within the same continent. Regions include AWS ap-northeast-1 (Tokyo), ap-southeast-1 (Singapore) and GCP asia-northeast1 (Tokyo). — [Upstash Global Database](https://upstash.com/docs/redis/features/globaldatabase) (undated)

**Command cost per call** — [Official, Costs page](https://upstash.com/docs/redis/sdks/ratelimit-ts/costs)
- Fixed window `limit()`: first call 3 commands (EVAL, INCR, PEXPIRE), later calls 2 (EVAL, INCR), and 0 when the ephemeral cache hits a blocked identifier.
- Sliding window: 5 commands on the first call, 4 later, 3 when rate-limited.
- Token bucket: 4 commands, or 2 when rate-limited.
- Add-ons: deny list +2 per call, analytics +1, dynamic limits +1.
- Multi-region on a Global DB: "(1+readRegionCount) * writeCommandCount + readCommandCount".
- "An identifier is saved in the cache only when a request is rate limited after a call to the Redis database."

**Pricing, limits and budget**
- [Official] Free tier: 500K commands per month, 250 MB data, 10 GB bandwidth, 1 database. Pay-as-you-go (PAYG): **$0.20 per 100K commands** (reads and writes cost the same), $0.25 per GB of storage per replica, and 200 GB/month bandwidth free then $0.03/GB (the comparison table on the page conflicts with this and says bandwidth is "Free"). Fixed plans have no per-command billing: **250 MB at $10/month** (50 GB bandwidth), 1 GB at $20, and so on, with +$5/+$10… per read region. All plans up to 50 GB allow at most **10,000 commands per second**. Prod Pack (SLA, multi-zone high availability (HA), SOC 2) is +$200/month per DB. — [Upstash Redis pricing page](https://upstash.com/pricing/redis); [Upstash pricing docs](https://upstash.com/docs/redis/overall/pricing) (undated, © 2026)
- [Official] **Budget** (PAYG only): you set a maximum monthly budget, with email alerts at 70% and 90%. "If usage exceeds the cap, total cost will not exceed the chosen budget." "For budgets under $1,000 the database is also rate limited." Operational commands (AUTH, PING, etc.) are not charged. — [Upstash pricing](https://upstash.com/pricing/redis); [pricing docs](https://upstash.com/docs/redis/overall/pricing)
- [Official] On a Global DB, each write replicated to a read region counts as a command. Example: 1 primary + 1 read region makes 100K writes cost $0.40. — [pricing docs](https://upstash.com/docs/redis/overall/pricing)

**Latency**
- [Official] Same-region p99 is <1 ms for reads and <5 ms for writes (internal tests). A live benchmark is at latency.upstash.com. — [Global Database](https://upstash.com/docs/redis/features/globaldatabase)
- [Community] One review reports 5–15 ms per REST call from a same-region API, against 1–3 ms with a TCP client. A DEV post reports 30–60 ms added per call with Upstash; region placement unknown. Both are anecdotal. — via search (dev.to "pickuma" review); [DEV: Rate limiting without Redis](https://dev.to/raxxostudios/rate-limiting-without-redis-3-patterns-i-use-in-serverless-4bjg)

**Vercel's pointers to Upstash**
- [Official] "Vercel KV is no longer available. If you had an existing Vercel KV store, we automatically moved it to Upstash Redis in December 2024." New projects install a Redis integration from the Marketplace. — [Redis on Vercel, 2026-01-13](https://vercel.com/docs/redis)
- [Official] Vercel templates: "Ratelimit with Upstash Redis" and "API Rate Limit (Upstash)" (rate limiting by IP and API key). — [Vercel template: ratelimit-with-upstash-redis](https://vercel.com/templates/next.js/ratelimit-with-upstash-redis); [api-rate-limit-upstash](https://vercel.com/templates/next.js/api-rate-limit-upstash) (search results; not fetched in full)
- [Vendor blog] Upstash's Next.js API-route tutorial (Pages Router era) is dated 2022-06-07. — [Upstash blog](https://upstash.com/blog/nextjs-ratelimiting)

### Inferences
- **Daily budget with variable cost.** This can be done exactly on a single-region database (no read regions, not `MultiRegionRatelimit`).
  - **Option (a): token bucket** with `refillRate = dailyBudget`, `interval = "1 d"`, `maxTokens = dailyBudget`, and `limit(key, { rate: cost })`. It rejects without consuming, but refill is continuous rather than a hard reset at midnight.
  - **Option (b): fixed window** with `"1 d"` and `{ rate: cost }`. This is atomic, but rejected calls still `INCRBY`, so the counter overshoots. That overshoot only blocks more traffic and never admits more. Windows align to epoch-based period boundaries, not to Firestore's quota-reset time; I inferred the alignment from the "fixed time boundaries" wording and did not verify it.
  - **Option (c): a custom 3-line Lua script** (`if GET+n > limit then return 0 else INCRBY, EXPIREAT next reset`). This is the most direct fit for "spend n of today's budget", and Upstash runs it atomically like any EVAL.
- **Cost.** The Costs page counts `EVAL` plus the commands inside the script. That suggests about 2 billed commands per check: 500K–1M checks/day ≈ 30–60M commands/month ≈ **$60–$120/month on PAYG**. A **Fixed 250 MB plan at $10/month** has no command metering and allows 10K commands/s, far above ~12 checks/s on average. Its 50 GB bandwidth cap is likely, but not certainly, enough; I did not measure per-command bytes. Combining leasing with Redis (INCRBY a batch of 50–100 units per instance instead of one call per request) would cut command volume by 1–2 orders of magnitude and keep the global cap exact.
- **Fail-closed is required for a hard cap.** The default timeout lets requests through. When the Upstash budget is exhausted, or Upstash is degraded, calls slow down or fail and requests would be admitted, which is the opposite of a hard cap. The code must check `reason === "timeout"` (and catch errors) and **deny**. Set `timeout` to something short (for example 500–1,000 ms) so a stall doesn't burn function duration.
- The ephemeral cache only short-circuits **blocked** identifiers, so it errs toward rejecting. That is safe for a cap.
- Pick a Upstash primary region next to the Vercel function region; Tokyo exists on AWS and GCP. If the Vercel function region is not near Upstash, every request pays cross-region RTT.

### Gaps
- Upstash does not state explicitly how `EVAL`/`EVALSHA` is billed. The per-call counts above come from its Costs page.
- I could not determine whether Upstash's budget cap is available, or how it behaves, for databases provisioned **through the Vercel Marketplace** (billed via Vercel). Vercel Spend Management excludes Marketplace integrations (see §4).
- I found no independent benchmark of Vercel Fluid (Node) → Upstash REST latency with a known region pairing.

---

## 4. Vercel's own building blocks: WAF rate limiting, the `@vercel/firewall` SDK, Global Config (formerly Edge Config), Runtime Cache, Spend Management, Hobby limits, BotID, Attack Mode

### Takeaway
None of Vercel's own products is a global, exact, daily consumable budget.
- **WAF rate limiting**: per-region fixed windows of 10 s–10 min (Pro), $0.50 per 1M allowed requests.
- **`@vercel/firewall` `checkRateLimit`**: lets code pick the key, including a constant "global" key. Counters are still per region, with the same windows.
- **Global Config**: the right place for a **kill switch** (sub-ms reads, ≤10 s propagation, $1 per 100 writes). It is not suitable for counters.
- **Spend Management** (Pro only): can **pause production** when spend reaches a budget, but it checks only "every few minutes", so it is a coarse backstop, and it covers only Vercel's own metered usage.
- **BotID and Attack Mode**: reduce abusive traffic upstream at no or low cost.

### Cited Findings
**WAF rate limiting** — [Official, WAF Rate Limiting, 2026-08-28](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting)
- Available on all plans. "Rate limit counters are tracked on a per-region basis; traffic matching a given rate limit key in multiple regions can exceed the limit you configure for any single region."
- Hobby: keys IP and JA4 Digest; fixed window; window 10 s–10 min; **1 rule per project** (within its 3 custom rules); 1,000,000 allowed requests included.
- Pro: keys IP and JA4 Digest (User Agent and Header only for Priority projects at $200/project/month); fixed window; window 10 s–10 min; 40 rules.
- Enterprise: adds User Agent, arbitrary headers and token bucket; windows up to 1 h; 250 rules.
- Actions: 429 (default), Log, Deny (403), Challenge. Response-status conditions (for example, count only 401s) exist only on Pro/Enterprise Priority projects.
- [Official] Price: "**Firewall Rate Limit Requests: $0.50 per 1,000,000 Allowed Requests**" (iad1). — [Regional pricing iad1, 2026-09-14](https://vercel.com/docs/pricing/regional-pricing/iad1)
- [Official] "WAF deny, challenge, or rate-limit mitigated traffic does not incur CDN Requests or Fast Data Transfer." Custom rules, IP blocking and DDoS mitigation are free. — [WAF usage & pricing, 2026-06-16](https://vercel.com/docs/vercel-firewall/vercel-waf/usage-and-pricing)

**`@vercel/firewall` SDK** — [Official, Rate Limiting SDK, 2026-07-23](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting-sdk)
- `checkRateLimit('rule-id', { request, rateLimitKey })` returns `{ rateLimited }`. The rule is first created in the dashboard with a `@vercel/firewall` condition and a Rate limit ID.
- "The key you pass replaces the default client-IP bucket entirely." If every request uses the same key, "the rule becomes effectively global".
- The same per-region caveat applies.
- `timeout` option (≥1.2.6): the default is "No timeout"; when exceeded it rejects with `TimeoutError`. The docs' example returns 503, i.e. fail-closed.
- Running in preview deployments requires Protection Bypass for Automation.
- [Official] Vercel's KB guide on adding rate limiting recommends only WAF rules and the Rate Limiting SDK. It does not mention Upstash or in-memory approaches. — [Vercel KB: add rate limiting, 2026-08-28](https://vercel.com/kb/guide/add-rate-limiting-vercel)

**Global Config (Edge Config was renamed)** — [Official, Global Config, 2026-08-17](https://vercel.com/docs/global-config); [Limits, 2026-07-29](https://vercel.com/docs/global-config/global-config-limits)
- "Global Config was previously called Edge Config. The store itself is unchanged, and existing projects require no action." The package is `@vercel/global-config` (`get`, `getAll`, `has`).
- Reads "typically complete in less than a millisecond". The data is replicated alongside function code, and a version header is injected per request so stale local data refreshes in the background. Observed latency on vercel.com/docs: p50 0.34 ms, p99 1.50 ms.
- Writes go through the REST API or dashboard. **Write propagation: "Up to 10 seconds globally"**. "Avoid using Global Configs for frequently updated data."
- Limits: 1 MB per store. Hobby gets 1 store; Pro gets unlimited stores, 3 per project.
- Pricing: reads $3 per 1M and writes **$1 per 100**. Hobby includes the first 100K reads and 100 writes.
- Listed use cases are feature flags, critical redirects and IP/UA blocking.

**Runtime Cache** — [Official, @vercel/functions `getCache`](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)
- `get` / `set` (with ttl and tags) / `delete` / `expireTag` "within a Vercel region". `expireTag` propagates globally within 300 ms.
- Items up to 2 MB.
- Pricing (iad1): $0.40 per 1M read units and $4.00 per 1M write units. — [iad1 pricing](https://vercel.com/docs/pricing/regional-pricing/iad1)

**Spend Management** — [Official, Spend Management, 2026-09-18](https://vercel.com/docs/spend-management)
- Available on Pro, and on Enterprise with Flexible Commitment. Not on Hobby (the Hobby comparison table lists Spend Management as "N/A"). — also [Hobby plan, 2026-11-12](https://vercel.com/docs/plans/hobby)
- Budgets in USD per billing cycle can be set at team, project or product scope. "Setting a budget does not stop usage on its own". You must turn on **Pause production deployments** (team or project budgets only).
- Coverage: metered usage only. It "does not include seats, integrations (such as Marketplace), or separate add-ons". On Pro, a team budget counts only usage beyond the $20 monthly credit; a project budget counts all usage.
- Check frequency: "This check happens every few minutes… notifications, webhooks, and project pausing can trigger several minutes after your spend reaches the budget amount… consider setting your budget amount below the absolute maximum."
- While paused, production returns `503 DEPLOYMENT_PAUSED`. Projects must be resumed manually; raising the budget does not unpause them. Storage charges continue.
- Webhook `budget.reached` fires at 50/75/100%, then at each further +100% up to 1,000%. It is signed with `x-vercel-signature` (HMAC-SHA1). A CLI exists: `vercel billing budgets set --amount 200 --pause`.
- [Official] Pro costs $20/month and includes $20 of usage credit. "By default, Vercel enables spend management notifications for new customers at a spend amount of $200 per billing cycle." — [Pro plan, 2026-09-15](https://vercel.com/docs/plans/pro-plan)

**Hobby behaviour**
- [Official] When a Hobby team exceeds its limits, "In most cases… you will have to wait until 30 days have passed". A paused Hobby team "doesn't resume on its own" and stays paused "indefinitely unless you take action". Production returns `503 DEPLOYMENT_PAUSED`. — [Fluid pricing](https://vercel.com/docs/functions/usage-and-pricing); [Hobby plan](https://vercel.com/docs/plans/hobby); [Fair use](https://vercel.com/docs/limits/fair-use-guidelines)

**BotID and Attack Mode**
- [Official] BotID is an "invisible CAPTCHA": a client-side challenge plus a server-side `checkBotId()`. **Basic** is free on all plans. **Deep Analysis** (Kasada) costs **$1 per 1,000 `checkBotId()` calls** on Pro. Only calls to `checkBotId()` are charged. — [BotID, 2026-06-16](https://vercel.com/docs/botid)
- [Official] Attack Mode is free on all plans: "zero costs associated with traffic blocked by Attack Mode". It can be enabled for 1, 6 or 24 hours. Known bots, the project's own Functions and Cron jobs are allowed. "All traffic initiated by web browsers, including API traffic, is supported", but "Standalone APIs… and non-recognized automated services may not be able to pass challenges". — [Attack Mode, 2026-08-11](https://vercel.com/docs/vercel-firewall/attack-mode)

### Inferences
- WAF and `@vercel/firewall` limits are good, cheap **front-line per-IP / per-account burst limits**. They are enforced before the function runs, so blocked traffic costs no invocation. They can replace the in-memory per-IP limiter, but **not** the daily cost cap: the window is at most 10 min on Pro, counters are per region, there is no variable cost and no daily reset, and with fixed windows a burst at a window boundary can pass up to twice the limit.
- Global Config fits an "**emergency stop**" flag well: read it on every request for practically nothing, and flip it with one REST write (for example from the Upstash/Firestore budget-alert webhook or the Spend Management webhook). Its ≤10 s propagation is acceptable for a kill switch. It must never be the counter: each write costs $0.01 and writes are eventually consistent.
- Runtime Cache has no atomic increment and is regional, so it cannot serve as a quota counter.
- Spend Management caps **Vercel's** bill, not Firestore's. Its several-minute lag and whole-project pause make it a last-resort backstop. It also won't cap an Upstash database bought through the Marketplace. Buying Upstash directly lets you use Upstash's own budget cap; whether that cap is available on Marketplace-provisioned databases is unknown.

### Gaps
- The Hobby "non-commercial use only" wording: the fair-use page I fetched rendered its "Examples of fair use / Never fair use" sections empty, so I could not quote the commercial-use restriction from an official page in this session. It is widely known to exist, but it is unverified here.
- I did not find the WAF rate-limit precision in seconds, such as the counter-sync delay inside a region.

---

## 5. Other standard options usable from Vercel (Redis elsewhere, Cloudflare Durable Objects / rate limiting, Postgres conditional UPDATE, Memorystore)

### Takeaway
The standard, non-hacky pattern everywhere is **one atomic conditional decrement (or increment-and-compare) per request, or per lease batch, against a single strongly consistent owner of the counter**:
- Redis Lua / INCRBY;
- a Postgres `UPDATE … WHERE used + n <= limit RETURNING`;
- a Cloudflare Durable Object, single-threaded per key.

Approximate monthly cost at 500K–1M ops/day: Upstash Fixed $10 (PAYG ~$60–120); Redis Cloud Essentials ~$5–6; a Cloudflare DO ~$7–10; Neon roughly $19+ for always-on compute. Memorystore is unreachable from Vercel without Enterprise Secure Compute.

### Cited Findings
**Cloudflare**
- [Official] Durable Objects are "single-threaded and cooperatively multi-tasked", globally unique by name or ID, with "transactional and strongly consistent" private storage. They are provisioned close to where they are first requested, with an optional location hint. In-memory state resets on hibernation. — [Cloudflare: What are Durable Objects, modified 2026-11-21](https://developers.cloudflare.com/durable-objects/what-are-durable-objects/)
- [Official] Durable Objects pricing on Workers Paid (minimum $5/month): 1M requests/month included, then $0.15 per M; 400K GB-s included, then $12.50 per M GB-s; SQLite rows read 25B included, then $0.001 per M; rows written 50M included, then $1.00 per M; 5 GB-month storage included. On the Free plan, daily limits apply (100K requests, 100K rows written) and operations error when exceeded. — [DO pricing, modified 2026-11-13](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Official] The Workers Rate Limiting binding is "approximate and appl[ies] separately in each Cloudflare location… Counts are eventually consistent", with periods of 10 or 60 s only. "If you need one strict limit across all locations, implement a rate limiter with Durable Objects." — [Workers Rate Limit binding, modified 2026-11-12](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Official] Cloudflare WAF rate limiting rules: Free plan gets 1 rule (IP only, 10 s period, 10 s mitigation); Pro gets 2 rules (up to 1 min); Business 5 (up to 10 min); Enterprise up to 65,535 s. Counters are per data center and "There may be a delay of up to a few seconds between detecting a request and updating rate counters." — [Cloudflare WAF rate limiting rules, modified 2026-08-25](https://developers.cloudflare.com/waf/rate-limiting-rules/)
- [Community] A Durable Object counter measured about 5–15 ms (about 40 ms cold) and about €1/month for 50K metered calls/month. The author uses it "only where exact counts matter". — [DEV: Rate limiting without Redis](https://dev.to/raxxostudios/rate-limiting-without-redis-3-patterns-i-use-in-serverless-4bjg) (date unclear)

**Postgres (Neon / Supabase)**
- [Community] The atomic gate is a single `UPDATE … SET used = used + n WHERE … AND used + n <= limit RETURNING …`. Under READ COMMITTED, Postgres re-checks the WHERE clause against the committed row after a concurrent writer, so an over-limit update matches 0 rows, which means rejected. — via search (warlock.js atomic-operations doc; androidexperto / techbloat articles); [Prisma blog: race conditions in serverless apps](https://www.prisma.io/blog/race-conditions-in-serverless-apps) (not fetched)
- [Vendor] Neon publishes a "Rate limit with Postgres" template using an atomic `INSERT … ON CONFLICT … DO UPDATE … RETURNING` per window. — [Neon template](https://neon.com/functions/templates/rate-limit-postgres) (search result; not fetched)
- [Official] Neon Free: 100 CU-hours per project per month; scale-to-zero after 5 min idle, which cannot be disabled on Free; 1 GB storage. Launch: $0.106 per CU-hour and $0.35 per GB-month with no minimum. Spending notifications "alert but don't stop usage". **Consumption limits** set through the Neon API suspend compute at a quota, which is the closest thing to a hard cap. — [Neon pricing, updated 2026-12-01](https://neon.com/pricing)

**Redis elsewhere**
- [Official / third-party] Redis Cloud has a free 30 MB database (30 connections). Essentials starts around $5–6/month for 250 MB; sources disagree on the exact price. — [Redis pricing](https://redis.io/pricing/) (via search snippet); [Upstash blog: Redis Cloud pricing 2026](https://upstash.com/blog/redis-cloud-pricing-in-2026-plans-costs-and-real-examples) (competitor source)
- [Official] Under Fluid, `attachDatabasePool` supports ioredis pools, so TCP Redis clients release idle connections before suspension. — [@vercel/functions](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)

**Google Cloud Memorystore**
- [Official] Memorystore for Valkey's smallest node (`custom-pico`, 1.25 GB) is about $0.0308/h, billed per second whether used or not. Networking is private by default via Private Service Connect. — [Memorystore for Valkey pricing](https://cloud.google.com/memorystore/docs/valkey/pricing) (search snippet)
- [Official] Vercel Secure Compute (VPC peering to AWS, site-to-site VPN to Google Cloud) "is available for purchase on Enterprise plans". — [Secure Compute, 2026-09-23](https://vercel.com/docs/networking/secure-compute)

### Inferences
Cost estimates assume 15–30M ops/month and are mine, not vendor quotes.
- **Upstash** Fixed 250 MB: $10/month. PAYG at ~2 commands per check: $60–120/month. PAYG with leasing (for example 50 units per lease): about $1–3/month.
- **Redis Cloud Essentials:** about $5–6/month. It is TCP-only, so you need connection reuse under Fluid, and Vercel's docs and templates don't feature it.
- **Cloudflare DO:** $5 minimum + about $2–4.35 in requests + a small duration charge, with rows written inside the 50M included, so about $7–10/month. Add a Worker in front; Worker request pricing was not checked. Every check is a cross-provider HTTP hop: Vercel region → Cloudflare edge → the DO's home location.
- **Neon:** a counter hit 12+ times per second never scales to zero. Roughly 0.25 CU × 730 h × $0.106 ≈ $19/month, which exceeds the Free plan's 100 CU-h. The minimum CU size was not verified.
- **Memorystore:** about $22/month, and impractical, because Vercel Pro cannot reach a private-IP Memorystore.
- **Firestore itself as the counter** (a sharded counter or `increment()` per request) costs a billable Firestore write per check, which is the very resource being capped. The owner's lease-from-ledger design exists precisely to amortize that. Moving the ledger to Redis keeps the leasing idea and makes each lease operation cheap and atomic.
- Ranking by how standard and well-trodden each option is on Vercel: Upstash + `@upstash/ratelimit` (Vercel templates, Marketplace, KV successor) > Vercel WAF / `@vercel/firewall` (per-IP only) > Postgres conditional UPDATE > Cloudflare DO (exact but cross-provider) > Redis Cloud > Memorystore.

### Gaps
- No vendor-published latency for Vercel → Cloudflare DO, Vercel → Neon (HTTP driver), or Vercel → Redis Cloud.
- I did not fetch Cloudflare Workers request pricing, Neon's minimum compute size, or Supabase pricing.

---

## 6. Published guidance and write-ups on keeping rate-limit / quota state in serverless instance memory

### Takeaway
The official sources are consistent: instance memory is a **best-effort cache** that may vanish at any time. AWS says don't assume persistence; Vercel says use Redis for shared state and that instances pause and recycle; Upstash's own in-memory cache is described as lasting "only while the function instance is warm"; Cloudflare says per-location counters are approximate and to use Durable Objects for strict limits. Community reports describe in-memory counters resetting under load. None of these sources specifically discusses the "leased quota pool in memory" variant. It is a known pattern from distributed rate limiting, where it errs toward under-spending, but I found no Vercel-specific write-up on it.

### Cited Findings
- [Official, AWS] "You should not assume that the execution environment will persist indefinitely." Lambda terminates environments "every few hours… even for functions that are invoked continuously". It also advises: "Avoid global variables for context-specific information." — [AWS Lambda lifecycle](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtime-environment.html)
- [Official, Vercel] Shared state belongs in an external store (Redis), not instance memory, because instances pause between work and connections close on recycle. — [Vercel KB, 2026-06-30](https://vercel.com/kb/guide/vercel-services-fluid-compute)
- [Official, Vercel] Fluid allows sharing "in-memory caches and established database connections" across invocations, described as a performance benefit. — [What is Compute?](https://vercel.com/docs/fundamentals/what-is-compute)
- [Official, Upstash] Ephemeral cache: "In serverless environments, the cache persists only while the function instance is warm." It only caches blocked identifiers. — [Upstash Features](https://upstash.com/docs/redis/sdks/ratelimit-ts/features)
- [Official, Cloudflare] Local counters are "approximate"; "Requests can exceed your configured limit before those updates arrive". For a strict limit, use Durable Objects. — [Workers Rate Limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Official, Vercel] Even Vercel's platform limiter is per region: "traffic matching a given rate limit key in multiple regions can exceed the limit". — [WAF Rate Limiting](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting)
- [Community] A module-level counter "reset constantly under load because new instances spun up". The author moved to Upstash (about €10/month, 30–60 ms per call), then to Durable Objects, Edge Config token buckets or signed-window tokens. — [DEV: Rate limiting without Redis](https://dev.to/raxxostudios/rate-limiting-without-redis-3-patterns-i-use-in-serverless-4bjg)
- [Community] A further DEV post reports that in-memory limiting "completely failed on Vercel because each request can land on a different instance". — via search ([dev.to/whoffagents](https://dev.to/whoffagents/rate-limiting-nextjs-api-routes-in-memory-redis-and-plan-based-limits-5coo)), not fetched

### Inferences
Failure modes specific to the owner's design (leased pool, plus in-memory per-IP and per-account limiters):
1. **Leased-but-unspent quota is stranded** when an instance is recycled, crashes or is scaled down. The 500 ms SIGTERM window is too short to return it reliably. The cap still holds, but effective capacity drops by up to (lease size × number of instances that died that day).
2. **Paused instances don't run timers**, so lease expiry or renewal logic driven by `setInterval` drifts. Base expiry on wall-clock time checked at request time, not on timers.
3. **Scale-out multiplies leases.** A burst that spins up N instances leases N chunks at once, which can exhaust the ledger early (a "thundering herd" on the ledger document).
4. **Per-IP and per-account limits are per instance and per region**, so the real limit is roughly limit × instances. Attackers spread across instances by sheer concurrency.
5. **The ledger is itself Firestore.** Every lease transaction is a billable read plus write, and contention on a single hot document limits lease throughput (see Gaps).
6. Fluid can be **off** on older projects. The design then degrades to one-request-per-instance, which defeats both the pooled lease and the limiters.

On the positive side, the global cap remains correct as long as each instance spends only what it transactionally leased, regardless of instance count, lifetime or region. It is the per-IP and per-account limiters that are best-effort.

### Gaps
- I found no official Vercel page that explicitly says "don't rate-limit in memory". The closest are the KB guide above and the WAF per-region note.
- I found no published Vercel-specific write-up of "lease quota from a central ledger into instance memory". Analogous designs exist in general distributed rate-limiting literature (local token caches refilled from a central server), but I did not collect them in this session.
- Firestore's documented sustained write rate per single document, relevant to ledger contention, was not re-verified in this session. Recall: about 1 write/s per document as a soft guideline. Check the Firestore quotas page.

---

## 7. Authenticating Vercel → Google Cloud without a long-lived key (Vercel OIDC + GCP Workload Identity Federation), firebase-admin compatibility, least-privilege Firestore role

### Takeaway
Vercel officially documents OIDC federation to GCP Workload Identity Federation (WIF) on all plans: a pool and provider with issuer `https://oidc.vercel.com/[TEAM_SLUG]`, a service account impersonated through `ExternalAccountClient`, and `getVercelOidcToken()` as the subject-token supplier. firebase-admin ≥13 moved its credentials to google-auth-library and advertises WIF support. However, firebase-admin's **Firestore** wrapper accepts only a service-account credential or Application Default Credentials (ADC); any custom credential throws `invalid-credential`. Meanwhile the Vercel token is only available **per request**, via the `x-vercel-oidc-token` header. Wiring WIF into firebase-admin's Firestore is therefore possible in principle but not turnkey. For data-only access, the least-privilege predefined role is **`roles/datastore.user`**, optionally narrowed with IAM Conditions to one database.

### Cited Findings
- [Official] "Secure backend access with OIDC federation is available on all plans."
  - Steps: create a WIF pool, then an OIDC provider with issuer URL `https://oidc.vercel.com/[TEAM_SLUG]` (team mode) or `https://oidc.vercel.com` (global mode).
  - Audience: either the "Default audience" (recommended by Google; pass the same value as `audience` in code) or Allowed audience `https://vercel.com/[TEAM_SLUG]`.
  - Attribute mapping: `google.subject = assertion.sub`.
  - Create a service account and grant it roles. Grant the principal `principal://iam.googleapis.com/projects/NUM/locations/global/workloadIdentityPools/vercel/subject/owner:[TEAM]:project:[PROJECT]:environment:production` in the "Service account users role" field.
  - Environment variables: `GCP_PROJECT_ID`, `GCP_PROJECT_NUMBER`, `GCP_SERVICE_ACCOUNT_EMAIL`, `GCP_WORKLOAD_IDENTITY_POOL_ID`, `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID`.
  - The code example uses `ExternalAccountClient.fromJSON({ type: 'external_account', audience, subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'https://sts.googleapis.com/v1/token', service_account_impersonation_url: …:generateAccessToken, subject_token_supplier: { getSubjectToken: () => getVercelOidcToken() } })`.
  - The example service is Vertex AI; Firestore and firebase-admin are not mentioned.
  — [Vercel Docs: Connect to GCP, 2026-09-01](https://vercel.com/docs/oidc/gcp)
- [Official] "In the Vercel function environments, you cannot execute the `getVercelOidcToken()` function directly at the module level because the token is only available in the `Request` object as the `x-vercel-oidc-token` header." `@vercel/oidc` ≥4.0.0 checks the request-context header, then `VERCEL_OIDC_TOKEN_FILE`, then `VERCEL_OIDC_TOKEN`. "Don't cache the returned token." Function tokens for preview and production "expire after two hours". `sub` = `owner:[TEAM]:project:[PROJECT]:environment:[ENV]`. — [Vercel OIDC Reference, 2026-09-17](https://vercel.com/docs/oidc/reference)
- [Official] firebase-admin Node **13.0.0 (2024-11-12)**: "Migrated credentials handling to use `google-auth-library`" and "The SDK now supports new authentication methods including Workload Identity Federation and service account impersonation." 11.5.0 (2023-01-19) added impersonation in ADC. The latest listed version is **14.5.1 (2026-11-11)**. — [Firebase Admin Node release notes](https://firebase.google.com/support/release-notes/admin/node)
- [Official source code] firebase-admin 14.5.1 `getFirestoreOptions()` passes `credentials {private_key, client_email}` only for `ServiceAccountCredential`. For `isApplicationDefault(credential)` it passes no credentials and lets `@google-cloud/firestore` resolve ADC itself. Anything else throws `invalid-credential`: "Failed to initialize Google Cloud Firestore client with the available credentials. Must initialize the SDK with a certificate credential or application default credentials to use Cloud Firestore API." — [unpkg: firebase-admin@14.5.1 lib/firestore/firestore-internal.js](https://app.unpkg.com/firebase-admin@14.5.1/files/lib/firestore/firestore-internal.js)
- [Community] A December 2024 thread reports `applicationDefault()` with an `external_account` config still failing for the poster. A 2023 gist wraps `ExternalAccountClient` in a custom credential for firebase-admin 11.10.1, Firestore from Lambda. — [firebase-talk thread](https://groups.google.com/g/firebase-talk/c/pEsdEH12JBg); [gist](https://gist.github.com/k2wanko/289f5cf231ca80da099c7414dceb465d)
- [Official] Firestore predefined roles:
  - `roles/datastore.user`: read/write access to data, plus listing databases, metadata and indexes; "for app developers and service accounts".
  - `roles/datastore.viewer`: read-only.
  - `roles/datastore.owner`: full `datastore.*`.
  - Admin roles for import/export, indexes, bulk operations, backups, restore and clone.
  - IAM Conditions are supported, for example a time limit, or restricting access to one or more databases.
  - Server client libraries are governed by IAM. Security Rules apply to mobile and web clients.
  — [Firestore IAM](https://docs.cloud.google.com/firestore/native/docs/security/iam) (undated)
- [Official, Google] Google's Firestore auth docs prefer WIF for workloads outside Google Cloud ("The preferred method to set up authentication from outside of Google Cloud is to use workload identity federation"). — via search snippet of [Authenticate to Firestore](https://docs.cloud.google.com/firestore/docs/authentication)

### Inferences
- **Practical routes for Firestore over WIF from Vercel:**
  - **(a)** Keep firebase-admin but feed ADC an `external_account` JSON whose subject token is file-sourced. That means writing the per-request `x-vercel-oidc-token` to `/tmp` and pointing `credential_source.file` at it. This works with `@vercel/oidc` semantics (tokens last 2 h, and fresh requests carry fresh tokens), but it is clumsy.
  - **(b)** Bypass firebase-admin for Firestore and construct `@google-cloud/firestore` directly with an auth client built from `ExternalAccountClient` with `subject_token_supplier`. I did **not** verify whether the Firestore constructor accepts `authClient`.
  - **(c)** Keep a service-account key but restrict the account to `roles/datastore.user`, conditioned to the one database. This is the least work and removes most of the blast radius.
- The default `firebase-adminsdk-…` account is far broader than Firestore-data-only. Its role is generally reported as "Firebase Admin SDK Administrator Service Agent" (`roles/firebase.sdkAdminServiceAgent`), covering Auth, RTDB, Rules, FCM and more, plus token-creator rights; this is not verified here. A dedicated service account with only `roles/datastore.user` is the least-privilege fit for a proxy that only reads and writes documents. If the same function also verifies Firebase ID tokens, `verifyIdToken` needs no IAM role, because it uses public keys. Sending FCM would need additional roles.
- Vercel's doc says to grant the WIF principal through the "Service account users role" field. Google's own WIF guides normally grant `roles/iam.workloadIdentityUser` on the service account to the principal for impersonation. Verify which role the console field actually maps to before relying on it.

### Gaps
- No official Firebase or Vercel guide shows firebase-admin plus Vercel OIDC working end to end with Firestore.
- I did not verify the exact roles bound to the default `firebase-adminsdk` service account; the Firebase service-accounts page fetched did not list them.
- I did not verify whether `@google-cloud/firestore` accepts an `authClient` option in its settings.

---

## 8. Putting it together: what vendors and practitioners recommend for a small site that must hard-cap a pay-per-use downstream database

### Takeaway
No official reference architecture covers "hard-cap a third-party pay-per-use DB from Vercel". The vendor guidance assembles into a layered pattern:
1. Edge filtering: Vercel WAF rate-limit rules (per IP / JA4), Attack Mode, optional BotID.
2. In code, one atomic check against a strongly consistent external counter before every downstream call: Upstash Redis with `@upstash/ratelimit` (or a custom INCRBY Lua script), **fail-closed**.
3. A near-zero-latency kill switch in Global Config.
4. Bill-level backstops: Upstash's budget cap, Vercel Spend Management with pause, and the database vendor's own budget alerts.

In-memory pools and limiters can stay as an optimization (batching or leasing from Redis) but should not be the source of truth for per-client limits.

### Cited Findings
- [Official, Vercel] For limiting by IP: WAF rate-limit rules, with a ready-made "Rate Limit API Requests Firewall Rule" template. For a user ID or other value only your code knows: the Rate Limiting SDK (`@vercel/firewall`). — [WAF Rate Limiting](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting); [KB: add rate limiting](https://vercel.com/kb/guide/add-rate-limiting-vercel)
- [Official, Vercel] Redis is offered through the Marketplace (Vercel KV became Upstash in December 2024). Templates "Ratelimit with Upstash Redis" and "API Rate Limit (Upstash)". — [Redis on Vercel](https://vercel.com/docs/redis); [template](https://vercel.com/templates/next.js/ratelimit-with-upstash-redis)
- [Official, Vercel] Global Config is meant for flags, redirects and blocking that must change without a redeploy, with sub-ms reads and ≤10 s propagation. — [Global Config](https://vercel.com/docs/global-config)
- [Official, Vercel] Spend Management: "To stop incurring costs above the budget amount, turn on Pause production deployments". It checks every few minutes, so "consider setting your budget amount below the absolute maximum you are willing to spend." — [Spend Management](https://vercel.com/docs/spend-management)
- [Official, Upstash] Pass `pending` to `waitUntil`; use `rate` for weighted requests; avoid multi-region when the limit must not be exceeded; the PAYG budget cap guarantees "total cost will not exceed the chosen budget". — [Features](https://upstash.com/docs/redis/sdks/ratelimit-ts/features); [Pricing](https://upstash.com/pricing/redis)
- [Official, Cloudflare] For "one strict limit across all locations", route each key through one Durable Object with durable storage. — [Workers Rate Limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Official, Google] Workload identity federation is the preferred way for workloads outside Google Cloud to authenticate. `roles/datastore.user` is the predefined data read/write role for service accounts. — [Firestore IAM](https://docs.cloud.google.com/firestore/native/docs/security/iam)

### Inferences
Suggested decision points for the owner (my synthesis, not vendor text):
1. **Global daily cap.** The current Firestore-ledger leasing is *correct* as a hard cap, provided leases are debited transactionally before use. Its weaknesses are cost and contention on the ledger, plus stranded leases. The "standard building block" replacement is a single-region Upstash database (same region as the Vercel function, e.g. Tokyo) with either a custom `INCRBY`-with-limit Lua script or `Ratelimit.tokenBucket` / `fixedWindow("1 d")` with `{ rate: cost }`.
   - Use a **Fixed $10 plan** for a predictable bill, or **PAYG with a budget** for a hard ceiling on the Upstash bill.
   - Keep optional leasing (INCRBY a batch of N units into instance memory) to cut command volume.
   - Treat Redis timeouts and errors as **deny**.
2. **Per-IP limits.** Move them to Vercel WAF rate-limit rules: Pro allows 40 rules, $0.50 per 1M allowed requests, and blocked requests cost no function invocation. Or use Upstash `slidingWindow` keyed by IP.
3. **Per-account limits.** Use `@vercel/firewall` `checkRateLimit` with `rateLimitKey: uid`, or Upstash keyed by uid. Both are exact within a region (Vercel) or globally (single-region Upstash). The in-memory versions can remain as a zero-cost pre-filter.
4. **Kill switch.** Use a Global Config flag read on every request. Flip it via the REST API from a budget webhook (Upstash or Firestore alerts, or the Vercel Spend Management `budget.reached` webhook) or by hand.
5. **Backstops.** Set a Vercel Spend Management team or project budget with "Pause production deployments" (Pro), sized below the true maximum because of the minutes-long lag. Turn on Fluid explicitly if the project predates 2025-04-23, and keep `maxDuration` low on the proxy function.
6. **Credentials.** At minimum, swap the firebase-adminsdk key for a dedicated service account with `roles/datastore.user` (conditioned to the database). WIF via Vercel OIDC is the documented keyless path, but it is not turnkey with firebase-admin's Firestore wrapper (§7).

### Gaps
- I found no Vercel, Upstash or Google reference architecture or template specifically for "proxy Firestore through a Vercel function and hard-cap its daily cost".
- I found no published measurements comparing an in-memory lease design against per-request Redis checks on Vercel Fluid.
