**Live MCP URL:** https://learn-mcp-step-19.mehreen6766.workers.dev/mcp (deployed 16 Dec 2026)

# Step 19 — Generative UI: An Intent-Driven Sales Dashboard

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 19](https://img.shields.io/badge/Step_19-Generative_UI_Dashboard-6C3483?style=for-the-badge)
![Intent](https://img.shields.io/badge/Intent_Over-Navigation-6C3483?style=for-the-badge)
![Widgets](https://img.shields.io/badge/Widgets-KPI_+_Chart_+_Table-6C3483?style=for-the-badge)
![Tests](https://img.shields.io/badge/Tests-201%2F201_Passed-2ECC71?style=for-the-badge)

## Kya banaya (Roman Urdu me)

Step 18 wala server ab ek **intent-driven dashboard** bhi deta hai.
User menu nahi kholta — bas bolta hai "how did we do?" ya
"forecast next quarter", model intent chun kar `show_dashboard`
tool chalata hai, aur server approved hisson (KPI cards, chart,
table) se screen bana kar company ke live Neon data se bhar deta
hai. Model HTML nahi likhta aur number bhi nahi banata — har
value tenant-scoped query se aati hai, is liye dashboard sirf
signed-in company ka data dikha sakta hai.

- **Naya tool `show_dashboard`** (read-only, `mcp:read` scope):
  paanch intents — `overview`, `monthly_trend`, `top_customers`,
  `top_products`, `forecast`. Har intent alag blocks compose
  karta hai (`src/dashboard.ts`), is liye do alag sawal do alag
  screens banate hain.
- **Naya widget** `ui://widgets/dashboard.html`
  (`widgets/src/dashboard.tsx`): KPI cards + bar chart + table.
  Saara text React text nodes se render hota hai, data se markup
  inject nahi ho sakta.
- **Forecast** pichhle 3 mahinon ki average hai aur har jagah
  "estimate" likha hai — simple, samjhaya ja sakne wala rule.
- **Intent map** `DASHBOARD.md` me: 10 example intents, un ke
  tools/skills/widgets.
- **Skill update**: monthly-sales-review ab review ki shuruaat
  `show_dashboard` (monthly_trend) se karne ko kehta hai.
- **Evals**: `evals/dashboard-evals.json` me 20 prompts, har ek
  ke expected tool/intent/widget; main eval set 32 prompts ka ho
  gaya (har tool kam az kam ek dafa cover).
- Baqi sab Step 18 jaisa: auth, multi-tenancy + RLS, semantic
  search, skills, Durable Objects, queues, workflows/tasks,
  events, security hardening, observability. Kul **31 tools**
  (`open_order_form` samet, 19 Dec 2026 update neeche).

## Account-side setup (deploy ke waqt)

- Worker `learn-mcp-step-19`, dusra Cloudflare account
  (mehreenzohair15@gmail.com, mehreen6766.workers.dev).
- Naya D1 `learn-mcp-step-19-auth` + auth migrations, naya KV
  `learn-mcp-step-19-settings`, chaar queues
  `learn-mcp-step-19-order-imports(-dlq)` +
  `learn-mcp-step-19-events(-dlq)`, workflow
  `learn-mcp-step-19-sales-report`.
- **Hyperdrive**: dusra account Free 10-config limit par tha, is
  liye Step 15 wala pair dobara istemal hua (shared + dedicated
  ids wrangler.jsonc me hain) — wajah yahi limit thi,
  graded configs delete nahi kiye.
- **Neon**: step-13 branch dobara istemal (branch limit); Step 19
  me koi nayi migration nahi, dashboard maujooda tables par hai.
- Secrets: `BETTER_AUTH_SECRET` + `CONFIRMATION_SECRET`
  (`wrangler secret put`, values yahan nahi likhe).
- Seed: `db:seed:my-company` + `scripts/copy-demo-policies.ts`.
- Evidence: `claude.png` + `chatgpt.png` — do alag intents, do
  alag dashboard widgets.
- **Claude test PASS (16 Dec 2026):** overview dashboard
  351,160 / 75 / 334, September strongest; forecast dashboard
  estimate 14,120/month (mean of last 3 months), 30 tools us waqt.
- **ChatGPT test PASS (16 Dec 2026):** overview + forecast
  dashboards, same totals 351,160 / 75 / 334, forecast
  estimate 14,120/month.

## Tests

189/189 pass at build (Step 18 ke 185 + dashboard ke 4 naye
tests: overview blocks, alag intent alag screen, forecast average
+ estimate label, khaali data par safe dashboard). Baad ke audit
aur eval fixes ke baad **201/201 pass** (19 Dec 2026).

## Update — 19/20 Dec 2026 (eval fixes redeployed)

Step 17 manual-eval fixes is step me bhi lagaye aur redeploy
kiye (commits `7306d2c`, `0ed6043`): `find_products` ab unit price
bhi deta hai; naya read-only `open_order_form` tool (**30 → 31
tools**); `not_a_member` aur `empty_draft` par generic error ki
jagah saaf structured jawab; `submit_draft` / report tools ki
descriptions saaf. Tests **201/201**. Worker secrets confirm karke
redeploy kiya.

## Reflection (DRAFT — apne alfaaz me badalna hai)

- DRAFT: Maine seekha ke generative UI ka matlab model se HTML
  likhwana nahi — approved hisson se screen compose karwana hai,
  taake data aur safety server ke paas rahe.
- DRAFT: Mushkil hissa intent ko sahi screen se jorna tha;
  DASHBOARD.md ka map bana kar har intent ko ek tool aur blocks
  se bandh diya.
- DRAFT: Agla seekhna hai ke fixed UI kahan behtar hai — jahan
  har dafa bilkul wahi screen chahiye, wahan menu hi sahi hai.
