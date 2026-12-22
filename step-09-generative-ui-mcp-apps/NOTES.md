**Live MCP URL:** https://learn-mcp-step-09.mehreen676.workers.dev/mcp

# Step 09 — Generative UI with MCP Apps: The Server Gets a Face

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 09](https://img.shields.io/badge/Step_09-Generative_UI_MCP_Apps-6C3483?style=for-the-badge)
![MCP Apps](https://img.shields.io/badge/MCP_Apps-ui%3A%2F%2F_Resources-6C3483?style=for-the-badge)
![React](https://img.shields.io/badge/React_19-Widgets-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Neon](https://img.shields.io/badge/Neon_Postgres-Shared_+_Dedicated_DB-00E599?style=for-the-badge)
![Hyperdrive](https://img.shields.io/badge/Cloudflare_Hyperdrive-Shared_+_Dedicated-F38020?style=for-the-badge)
![D1](https://img.shields.io/badge/Cloudflare_D1-Auth_DB-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-100%2F100_Passed-2ECC71?style=for-the-badge)

## What I built

Step 08's multi-tenant, semantic-search sales server, deployed as its
own Worker `learn-mcp-step-09`, now with **a face**: three React
widgets served as standard **MCP Apps** `ui://` resources. Same
fifteen tools, same auth, same tenant module and router, same forced
RLS — the only new thing is how three of the tools present their
results. Text is a poor interface for a table of orders, a chart or a
form, so in a client that supports MCP Apps (Claude, ChatGPT) those
tools now open a real screen inside the chat, filled with the
signed-in company's data only.

| Widget | `ui://` resource | Linked tool | What it does |
|---|---|---|---|
| **OrdersTable** | `ui://widgets/orders-table.html` | `list_orders` | Renders the returned page of orders as a real table; its **Next page** button calls `list_orders` back through the host bridge with the returned cursor |
| **SalesChart** | `ui://widgets/sales-chart.html` | `get_sales_summary` | Draws the summary rows as a revenue bar chart, with the same rows as an accessible data table underneath |
| **OrderForm** | `ui://widgets/order-form.html` | `create_order` | Opens with the created order as a confirmation, and its form submits another order by calling `create_order` back through the host bridge |

## The lesson: MCP Apps / generative UI

- **The model picks the interface, the server supplies data and
  governance.** These are *fixed* screens (one per tool — book lesson
  20.10's first kind). I do not decide in code which screen a request
  gets; the model reads the tool descriptions and chooses the tool,
  and the tool's metadata chooses the screen. That is why the three
  descriptions now say, in words, when each widget fits:
  - *"Show me our recent orders"* → `list_orders` → **OrdersTable**
  - *"Show me how sales are doing this year, as a chart"* →
    `get_sales_summary` → **SalesChart**
  - *"Create an order for Karachi Foods: 10 × Basmati Rice 5kg"* →
    `create_order` → **OrderForm** (confirmation + entry form)
- **A widget is a resource, not a tool result.** The server registers
  each bundle with `registerAppResource` from
  `@modelcontextprotocol/ext-apps/server`, served with the MCP Apps
  MIME type `text/html;profile=mcp-app` — that MIME type is how the
  host knows to render the HTML in a sandboxed frame instead of
  showing its source. The tool links to it with the standard metadata
  (`registerAppTool` with `_meta.ui.resourceUri`; ext-apps also emits
  the legacy flat `ui/resourceUri` key for older hosts).
- **Two-way, through the host only.** The host hands the widget the
  tool's `structuredContent` via `ontoolresult`. When a widget needs
  more (the next orders page, a form submission) it calls
  `app.callServerTool(...)` — the host forwards that over the **same
  authenticated MCP session**. The widget itself has no network
  access, no token, no database anything.
- **Portability is the point.** Only standard MCP Apps APIs are used
  (`@modelcontextprotocol/ext-apps`, its React `useApp` hook) — no
  `window.openai`, no Claude-only behaviour — so the same bundles work
  in Claude and ChatGPT. And the fallback is free: every widget-linked
  tool still returns its full text summary, so a host without MCP
  Apps support shows the text and loses nothing.
- **Theming and accessibility:** widgets use system fonts and
  `prefers-color-scheme` light/dark variables, no external assets
  (the sandbox CSP blocks remote loads anyway), and the chart ships
  its data as a real table too, for screen readers and narrow frames.

## How each widget binds to its tool

```
model picks a tool ──► tool runs server-side (tenant from token)
        │                      │
        │                      ▼
        │              structuredContent + text summary
        ▼                      │
_meta.ui.resourceUri ──► host fetches the ui:// resource,
                         renders it in a sandboxed frame,
                         hands it the structured result
                                  │
        widget ──(needs more)──► app.callServerTool(...)
                                  │
                                  ▼
              host forwards over the SAME authenticated session
              ──► the SAME tool handler runs again, server-side
```

## How tenant scoping survives into the UI

The widget layer adds **no new data path**, so there is no new place
for a company to leak:

- The HTML resources are **static and identical for every caller** —
  they contain no company data at all. All data reaches a widget
  through tool results on the caller's own authenticated session.
- Widget code contains **no company id, no token, no connection
  string** — and the OrderForm cannot even ask for a company: it
  collects a customer id, product ids and quantities, and the server
  takes the company from the verified token, exactly as for a direct
  tool call.
- A form submission runs the **same** `create_order`: the same Zod
  schema (customer/product ids, quantities 1–1000, 1–50 items), the
  same tenant transaction under forced RLS. Another company's
  customer id is rejected with the same clear error, and nothing is
  written — the form simply shows the server's error text.
- The tests prove it at the layer the widget renders: company A's
  `list_orders` pages contain only A's 75 orders (none of B's 25, no
  shared customer names or order ids), A's `get_sales_summary`
  totals only A's sales, and the form's create path rejects B's
  customer for A and a quantity of 0, writing nothing either time.

## The widget build

- Sources live in `widgets/` (one `.tsx` per widget, a shared bridge
  hook in `widgets/src/shared.tsx`, entry HTML files, plain CSS).
- `npm run build:widgets` (`scripts/build-widgets.mjs`) bundles each
  widget with Vite + `@vitejs/plugin-react` + `vite-plugin-singlefile`
  into **one self-contained HTML file** (React, ext-apps and CSS all
  inlined — the sandbox CSP makes separate assets useless) under
  `src/widgets/dist/`, and re-exports them as string constants in the
  generated `src/widgets/assets.ts`, which is what the Worker
  imports. (Wrangler's bundler has no `?raw` loader for `.html`; the
  generated module bundles identically under Wrangler, Vitest and
  `tsc`.) The built files are committed source, and `npm run deploy`
  rebuilds them first.
- **Payload honesty:** each bundle is about **458 KB**, almost all of
  it React + the ext-apps bridge. That sounds large, but it is
  fetched **once as a resource**, never inside a tool result — tool
  results stay the same small structured payloads as step 08, which
  is what the model's context (and the host's result caps) see.

## What was verified locally — and what was not

- `npm install` — clean. Added, pinned: `@modelcontextprotocol/ext-apps`
  **2.0.4**, `react` / `react-dom` **19.3.1**; dev: `vite` **8.4.1**,
  `@vitejs/plugin-react` **6.3.1**, `vite-plugin-singlefile` **2.3.4**,
  `@types/react` **19.3.3**, `@types/react-dom` **19.3.0**.
- `npm run build:widgets` — all three widgets built; each output
  contains the React mount point (`id="root"`) and no external script.
- `npm run typecheck` — **exit 0** (Worker sources **and** the widget
  sources, via `widgets/tsconfig.json`).
- `npm test` — **100/100 passed** (step 08's 89, plus 11 new):
  - the three tools carry the standard UI metadata naming the right
    `ui://` resource (both the `_meta.ui.resourceUri` and legacy flat
    keys), and a non-widget tool carries none;
  - `resources/list` shows all three widgets and `resources/read`
    returns each with MIME type `text/html;profile=mcp-app`,
    non-trivial self-contained HTML with the mount point and no
    external script source;
  - `create_order` called the way the form calls it still runs the
    validated tool: an empty customer id / empty items are rejected
    as a validation error before any database work;
  - the widget-scoping suite above (PGlite): A-only orders and
    summary, cross-company customer rejected, invalid quantity
    rejected, nothing written on failure.
- `npm run eval:retrieval` — still **10/10 found in top three, 2/2
  correct abstentions** (step 08's search is unchanged).
- Smoke test (`wrangler dev`, local D1 migrations applied, a seeded
  test token signed the same way the test suite signs them): `/`
  answered **200**, an unauthenticated `/mcp` call answered **401**,
  and with the token, `resources/list` returned the three widgets
  with the MCP Apps MIME type, `tools/list` showed the UI metadata
  above, and `resources/read` for the order form returned
  **458,257 characters** of HTML with the mount point. One honest
  caveat, same as step 08: the `AI` binding makes `wrangler dev`
  demand a remote proxy session, so the smoke ran with a temporary
  config without the `AI` binding and `EMBEDDER=test`; the shipped
  `wrangler.jsonc` keeps the real binding.
- **Not exercised locally — and not claimed:** a real in-client
  render. No local test can show a widget inside Claude or ChatGPT;
  that needs the deployed server connected as a custom connector in
  each client, and the step's `claude.png` / `chatgpt.png`
  screenshots come from that check. Widget DOM rendering is likewise
  covered only lightly here (built HTML contains the mount point and
  the inlined bundle) — the frame, theming and tool callbacks are
  client-side behaviour that only the real clients can prove.

## Account-side setup (done — real ids in the committed files)

- Neon branch for this step: `step-09`, created from the step-08
  branch, with `db/migrations/` applied via
  `npm run db:migrate:all-tenants`.
- Hyperdrive configs (shared + dedicated, query caching off): this
  step's own, with their real ids in `wrangler.jsonc`.
- D1 database `learn-mcp-step-09-auth`: created, real id in
  `wrangler.jsonc`, auth migrations applied.
- KV namespace for the settings cache (`SETTINGS_KV`): this step's
  own namespace, real id in `wrangler.jsonc`.
- `BETTER_AUTH_URL` in `wrangler.jsonc` already names this step's
  workers.dev URL; `BETTER_AUTH_SECRET` is set with
  `wrangler secret put`, never committed (`.dev.vars.example` only).
- Widgets need no account-side setup of their own: no new binding,
  no external asset host — the bundles ship inside the Worker.

## Roman Urdu mein asaan alfaaz mein

Ab tak server sirf text mein jawab deta tha — orders ki lambi list
bhi text, totals bhi text. Is step mein server ko **chehra** mil
gaya hai: teen React widgets (orders ki table, sales ka chart, aur
order banane ka form) jo chat ke andar hi asli screen ki tarah khul
jate hain. Yeh MCP Apps ka standard hai: har widget aik `ui://`
resource hai, tool apne result ke saath bata deta hai ke konsi
screen dikhani hai, aur **model khud faisla karta hai** ke sawal ke
hisaab se table chahiye, chart chahiye ya form. Sab se aham baat:
widget ke paas na token hai, na database, na company id — usay sirf
woh data milta hai jo tool pehle hi **aapki apni company** ke liye
nikal chuka hota hai. Form se order submit karna bhi seedha server
ke usi `create_order` tool par jata hai, usi jaanch (validation) aur
usi company-bandish ke saath — yani screen nayi hai, magar
hifazat ka purana nizam hi har jagah chalta hai. Aur jis client mein
widget na chale, wahan wahi jawab text mein mil jata hai, kuch bhi
nahi rukta.

## Reflection

- What I learned: Step 9 me mujhe ye samajh aya ke server chat ke
  andar hi table, chart aur form dikha sakta hai.
- What was hard: Mujhe sab se mushkil chat ke andar table, chart aur
  form banana laga tha. Shuru me mushkil laga tha lekin ab samajh aa
  gaya hai.
- What I will do better next time: Agli dafa pehle table, chart aur
  form teeno test karungi.

**Update — 10 Dec 2026:** This step is committed and tagged
`step-09-done`. Client tests are complete in **both** clients —
Claude (screenshot `claude.png` in this folder) and **ChatGPT**: the
server was added as a custom MCP server in ChatGPT (Plugins → Add
custom MCP server, OAuth sign-in with my own account), and in a chat
inside the "Mehreen MCP Tests" project the tools returned total 2025
revenue of **USD 351,160 across 75 orders (334 units sold)**,
September highest at 72,400 — the same totals as in Claude. The
sales-summary MCP App widget rendered inside ChatGPT (it timed out
on the first attempt and rendered when the chat was reopened).
Screenshot saved as `chatgpt.png` in this folder.
