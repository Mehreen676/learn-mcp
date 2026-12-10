**Live MCP URL:** `https://learn-mcp-step-11.mehreen6766.workers.dev/mcp`

# Step 11 — Per-User State with Durable Objects: Drafts and Limits That Agree With Themselves

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 11](https://img.shields.io/badge/Step_11-Durable_Objects-6C3483?style=for-the-badge)
![Durable Objects](https://img.shields.io/badge/Durable_Objects-UserState-6C3483?style=for-the-badge)
![MCP Apps](https://img.shields.io/badge/MCP_Apps-ui%3A%2F%2F_Resources-6C3483?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Neon](https://img.shields.io/badge/Neon_Postgres-Shared_+_Dedicated_DB-00E599?style=for-the-badge)
![Hyperdrive](https://img.shields.io/badge/Cloudflare_Hyperdrive-Shared_+_Dedicated-F38020?style=for-the-badge)
![D1](https://img.shields.io/badge/Cloudflare_D1-Auth_DB-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-131%2F131_Passed-2ECC71?style=for-the-badge)

## What I built

Step 10's multi-tenant sales server (Better Auth + D1 auth, the
tenant module and router, 16 data/company/search tools, the three
React MCP Apps widgets, pgvector search, the Skills over MCP
extension), deployed as its own Worker `learn-mcp-step-11`, plus
**per-user state in a Durable Object**: one `UserState` object per
signed-in user, holding a draft order and a rate-limit counter.
Four new tools — the server's seventeenth to twentieth:

| Tool | Who | What it does |
|---|---|---|
| `add_to_draft` | Any signed-in user | Adds one product (product id + quantity) to the caller's draft order. The first item must name the customer; later items keep that customer (a different customer is refused — one draft is one order for one customer); adding a product already in the draft adds to its quantity (at most 1000 units per line, at most 50 lines). |
| `view_draft` | Any signed-in user | Shows the caller's draft: customer, date, lines, totals. Read-only — it does not count toward the rate limit. |
| `clear_draft` | Any signed-in user | Throws the caller's draft away entirely. Clearing an empty draft is fine. |
| `submit_draft` | Any signed-in user | Places the draft as a real order in the caller's company's Neon database, through the existing `create_order` logic (same validation, same transaction, same catalog prices). The draft is cleared **only after** the order is saved — a failed submit keeps the draft so it can be fixed and tried again. |

And one rule across the whole server: **every write tool checks
the user's rate limit first** — at most **20 write-tool calls per
user per minute** (`create_order`, `update_company_settings`,
`update_company_playbook`, `invite_member`, `remove_member`,
`add_policy_document`, `add_to_draft`, `clear_draft`,
`submit_draft`). When the limit is hit the tool answers with a
clear, recoverable error saying how many seconds to wait before
trying the exact same call again. An alarm clears a draft left
untouched for 24 hours.

## The lesson: state that must agree with itself

- **The Worker keeps nothing in memory, and KV can be briefly out
  of date — so some state needs a place where every copy agrees.**
  A draft built over several tool calls, and a count of write calls
  this minute, are that kind of state: if two parallel calls both
  read a stale count, both slip past the limit. A Durable Object is
  one named instance with its own storage, and every request for
  that name reaches the same object, so its reads and writes are
  strongly consistent.
- **One object per user, named from the verified tenant context.**
  The name is `org:<orgId>:user:<userId>`, built by step 7's
  `tenantObjectName` helper from the company and user in the
  verified token — never from tool input. Two users with the same
  user id in different companies get different names, hence
  different objects, hence different drafts and different counters.
  The tests prove exactly that, with one user id in two companies.
- **The handler stays stateless.** `/mcp` is still served by
  `createMcpHandler` with a fresh server per request; the object
  holds the state behind the verified user id, not an MCP session.
  That is the difference from the deprecated `McpAgent` pattern of
  one object per session: a session ends, the user's draft should
  not end with it.
- **Atomic means read-check-write with nothing in between.** A
  single storage call is atomic; a read followed by a write is not
  — while one call awaits storage, another call to the same object
  can slip in. So the rate-limit check and the draft merge run
  inside `ctx.blockConcurrencyWhile(...)`, which holds the object's
  input gate until the read-check-write finishes. That is what
  makes "at most 20" exact, and it is what the simultaneous-calls
  test proves: 25 calls fired at once, exactly 20 allowed, 5
  refused.
- **A draft is not a business record.** It lives in the object, not
  in Neon: Neon holds orders, the object holds the half-built one.
  It becomes a business record only at submit, through the same
  `create_order` code the `create_order` tool uses — the customer
  and products are validated against the caller's own company at
  that point, not at add time, so a wrong id is caught at submit
  and the draft survives to be fixed.
- **A refused call is a message, not a wall.** The rate-limit error
  says how long to wait and to repeat the exact same call — the
  model can act on it without guessing, and without the user
  retyping anything.

## How isolation works

- No draft tool, rate-limit check or object name ever takes a
  company or user id as input. The object is fetched by
  `getUserStateStore` from the request's verified tenant context
  only, and the tool handlers talk to it through the `DraftStore`
  interface (`src/draft.ts`), never to a stub directly.
- The draft flow itself is split so each half can be proven where
  it runs: the object (naming, isolation, the atomic counter, the
  alarm) is tested in the Workers runtime
  (`test/durable-objects.test.ts`); the submit flow (validate,
  write the order, clear only after saving) is tested in Node
  against real Postgres
  (`test/draft-submit.test.ts`, PGlite, the same migrations and the
  same `createOrder` the tools call), using a small in-memory
  stand-in with the same `DraftStore` contract.
- The cross-tenant suite still passes unchanged (see below), and
  the step README's tenant-isolation checklist item holds: every
  Durable Object is named from the company and user, never from
  tool input.
- The alarm is set 24 hours out on every draft change, and cleared
  with the draft: a draft left untouched for a day is cleared by
  the object's own `alarm()` method. When no requests arrive the
  runtime unloads the object; its storage stays, and the next
  request for its name wakes the same object with the same stored
  state. The alarm's work (`expireStaleDraft`) is split out so the
  tests can call it with a chosen "now" — a fresh draft survives,
  a day-old one is cleared.

## What was verified locally — and what was not

- `npm install` — clean. **Two pinned dev-tool upgrades, and why:**
  the step-10 pins (Wrangler 4.170.0, workerd 1.20261129.1) only
  support compatibility dates up to 2026-12-06, and this step's
  `compatibility_date` is 2026-12-09 (today, UTC), so the Workers
  test suite would not even start ("requires compatibility date
  2026-12-09, but the newest date supported by this server binary
  is 2026-12-06"). Step 11 pins **Wrangler 4.172.1** and
  **@cloudflare/vitest-plugin 1.11.1** (workerd 1.20261207.1),
  exact pins in `package.json`, no caret. Everything else is the
  step-10 stack unchanged (Better Auth 1.7.29, agents 0.34.1,
  ext-apps 2.0.4, React 19.3.1, Zod 4).
- `npm run typecheck` — **exit 0** (Worker sources, widget
  sources, and the regenerated `worker-configuration.d.ts`, which
  now carries `USER_STATE:
  DurableObjectNamespace<import("./src/index").UserState>`).
- `npm test` — **131/131 passed** (step 10's 117, plus 14 new):
  - the object, in the Workers runtime: the same user id in two
    companies builds a draft as A that is invisible as B (through
    the real tools, and at the stub level), and invisible to
    another user in the same company; a draft builds over several
    calls (first item needs a customer, repeats merge, a second
    customer is refused, clear empties it); submit with an empty
    draft is refused, and a draft whose submit fails keeps the
    draft;
  - the rate limit, in the Workers runtime: **25 truly simultaneous
    calls, exactly 20 allowed and 5 refused**, the next call still
    refused while the window holds, another user untouched; and
    through the tools, 20 sequential `add_to_draft` calls pass and
    the 21st write is refused with a "Rate limit … wait N
    seconds" error, while `view_draft` still answers (read tools
    are not limited);
  - the alarm, in the Workers runtime: a draft survives 1 hour and
    just under 24 hours untouched, and is cleared at 25 hours;
  - the submit flow, in Node against PGlite: submit creates the
    order in Neon (priced from the catalog, two lines after a
    merge, dated from the draft) and clears the draft only after
    saving; an empty draft, an unknown customer, another
    company's customer and an unknown product all fail with **no
    partial rows and the draft kept**; a submitted draft cannot be
    submitted twice;
  - `tools/list` now shows **20 tools**; all step-10 suites
    (widgets, search, tenancy, business, skills) stay green,
    including the full cross-tenant suite.
- `npm run eval:retrieval` — **not re-run**: no search code and no
  Neon migration changed in this step (there is no `0007`
  migration — drafts and counters live in the object, not in
  Postgres), so step 10's 10/10 top-three and 2/2 abstentions
  stand.
- **Not exercised locally — and not claimed:** a real client
  running the draft flow, the deployed server, and
  `claude.png` / `chatgpt.png` — those need the deployed server
  connected in Claude and ChatGPT (see "Account-side setup"). The
  rate limit's minute-window refill is also proven only by the
  counter logic (a refused call reports the real
  `retryAfterMs`); watching a window actually refill takes a
  minute against the deployed server.
- Test-output noise, not a failure: workerd logs the expected
  "different customer" refusal as an uncaught exception while the
  test runs. The refusal still reaches the caller as the intended
  tool error, and the object keeps working afterwards — the same
  test clears the draft on that object right after.

## Account-side setup (placeholders in the committed files)

- Neon branch for this step: `step-11` (placeholder — create it
  from the step-10 branch; no new migration to apply — step 11
  adds no Neon migration).
- Hyperdrive configs (shared + dedicated, query caching off):
  placeholder ids in `wrangler.jsonc` — create this step's own and
  paste the ids in. **⚠️ Free-plan limit — read before creating
  them:** Cloudflare's free plan allows **10 Hyperdrive configs
  per account** (25 on Paid). This step's two would be configs
  number 10 and 11 (step 06: 1, steps 07–10: 2 each = 9 so far),
  so the **dedicated** config will be refused until an old one is
  freed. The bootcamp's `docs/costs-and-cleanup.md` does not
  mention this limit (it covers the Neon 10-branch and D1
  10-database limits) — the same ways through apply: delete a
  graded step's Hyperdrive configs in the dashboard, use a second
  free Cloudflare account, or upgrade to Workers Paid (25
  configs, set a budget alert first). Do not decide this for me —
  the choice is mine, in the dashboard.
- D1 database `learn-mcp-step-11-auth`: placeholder id in
  `wrangler.jsonc` — create it and apply the auth migrations.
- KV namespace for the settings + playbook cache (`SETTINGS_KV`):
  placeholder id in `wrangler.jsonc` — create this step's own
  namespace.
- Durable Object: **no id to paste, no account-side object to
  create by hand** — the `USER_STATE` binding is by class name and
  migration tag `v1` (`new_sqlite_classes: ["UserState"]`) in
  `wrangler.jsonc`; deploy applies it.
- `BETTER_AUTH_URL` in `wrangler.jsonc` already names this step's
  workers.dev URL; `BETTER_AUTH_SECRET` is set with
  `wrangler secret put`, never committed (`.dev.vars.example`
  only; the local `.dev.vars` was freshly generated for this
  step and is git-ignored).

## Roman Urdu mein asaan alfaaz mein

Pichle steps mein server ke paas **tools** thay aur **skills**
bhi — magar koi cheez aik call se dusri call tak yaad nahi rehti
thi. Is step mein har user ka apna **UserState** object aa gaya
hai — aik chhota sa zaati dibba jo server ke paas rehta hai aur
jis ka naam user ki company aur user id se banta hai
(`org:<company>:user:<user>`), kabhi bhi tool ke input se nahi.
Is dibbe mein do cheezein hain: **draft order** aur **rate-limit
counter**. Kahani yeh hai: rep aik order kayi messages mein
banata hai — pehle aik product, phir dusra — aur draft beech
mein mehfooz rehta hai; jab woh `submit_draft` kehta hai tou
order Neon mein wahi purani `create_order` wali tehqeeq se banta
hai, aur draft **sirf tab** saaf hota hai jab order save ho chuka
ho — agar customer ya product ghalat ho tou draft mehfooz rehta
hai, dobara banane ki zaroorat nahi. Dusra masla yeh tha ke aik
customer ka script write tools ko baar baar maar raha tha: ab
har user ke liye aik minute mein sirf **20 write calls** hain,
aur do aik saath aane wali calls bhi limit se nahi bach sakteen —
object aik waqt mein aik hi call chalata hai. Aur jo draft 24
ghante tak haath na lagay, alarm usay khud saaf kar deta hai.
Aik user ka draft dusre user ko — chahe wohi user id dusri
company mein ho — kabhi nazar nahi aata.

## Update — 11 Dec 2026 (deployed and tested)

Deployed live on Cloudflare Workers at
`https://learn-mcp-step-11.mehreen6766.workers.dev/mcp`. The first
Cloudflare account had reached the Free plan limit of 10 Hyperdrive
configurations (Steps 06–10 use nine, Step 11 needed two more), so
this step runs in a second free Cloudflare account of mine; each
step is a standalone server, so nothing else moved. D1, KV and both
Hyperdrive configs were rebuilt there, migrations are current on
both tenant databases, and my company was seeded with the demo data
(3 policy documents, 15 passages, embeddings for 7 products).

Tested in **Claude** (`claude.png`): 2025 revenue **351,160** from
**75 orders**, and 2 units of Basmati Rice 5kg were added to my
draft order for Hyderabad Traders and read back from the Durable
Object. Two real bugs were found and fixed on the way:
`find_products` failed output validation because seeded products had
a NULL description (the seed copy script did not copy that column),
and product/customer IDs were missing from the tools' text output,
so the client could not call `add_to_draft`. Both are fixed;
131/131 tests pass.

Tested in **ChatGPT** (`chatgpt.png`): the same server connected as
a custom MCP plugin and returned the same figures — revenue
351,160, 75 orders, 334 units, September the strongest month at
72,400 — and showed the saved draft (1 product, 2 units, not
submitted), proving the per-user draft state is shared across
clients because it lives in the Durable Object, not in the chat.


## Reflection

- _DRAFT — what I learned: (likhna hai apne alfaaz mein)_
- _DRAFT — what was hard and how I got past it: (likhna hai apne alfaaz mein)_
- _DRAFT — what I will learn next on my own: (likhna hai apne alfaaz mein)_
