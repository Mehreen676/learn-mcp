**Live MCP URL:** https://learn-mcp-step-18.mehreen6766.workers.dev/mcp

# Step 18 — Deploying and Testing on claude.ai, Claude Desktop and ChatGPT

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 18](https://img.shields.io/badge/Step_18-Deploy_+_Test-6C3483?style=for-the-badge)
![Milestone](https://img.shields.io/badge/🎓_Milestone-Defence_Step-C0392B?style=for-the-badge)
![Environments](https://img.shields.io/badge/Environments-Staging_+_Production-6C3483?style=for-the-badge)
![CI/CD](https://img.shields.io/badge/CI%2FCD-Tests_Gate_Deploys-2088FF?style=for-the-badge)
![Tests](https://img.shields.io/badge/Tests-204%2F204_Passed-2ECC71?style=for-the-badge)

**Defence recording (Step 18):** https://drive.google.com/file/d/1dVuK7foI8VO2PFpdsPqCG5cqltcAtNuJ/view?usp=sharing

## What I built

Step 17's server as its own Worker `learn-mcp-step-18`, production
ready:

- **Environments**: production is the top-level wrangler config;
  `env.staging` DEFINES a separate Worker
  (`learn-mcp-step-18-staging`) with its OWN D1, KV, Hyperdrive
  pair, queues, workflow and secrets — no tenant data or settings
  shared between environments. Staging is NOT deployed yet: its
  resource IDs in `wrangler.jsonc` are still TODOs.
  `npm run deploy:staging` / `npm run deploy:production`.
- **CI/CD**: repo-root `.github/workflows/step-18-cicd.yml` —
  architecture check, typecheck and tests on every push/PR
  touching this step. Staging deploy, the eval gate and
  production deploy are manual `workflow_dispatch` runs only (a
  push never deploys), each failing clearly if its repo secrets
  (`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`, and for evals
  `ANTHROPIC_API_KEY` / `EVAL_MCP_TOKEN`) are missing; production
  additionally requires the evals gate to pass in the same run.
- **Cross-client test plan**: `TEST-PLAN.md` — 15 rows covering
  every tool and widget in claude.ai, Claude Desktop and ChatGPT,
  with expected demo data and known client differences.
- **Release safety**: `RELEASE.md` checklist (versioning,
  changelog, what to watch in logs/traces) and one-command
  rollback (`wrangler rollback <version-id>`), to practise on
  staging first. `CHANGELOG.md` started.
- **Custom domain**: none owned yet — the workers.dev subdomain
  is the production address; a domain later is config-only.

## Roman Urdu me samajh

Ab server asal duniya ke liye tayyar hai: pehle staging par test,
phir production. Har change pehle tests se guzarta hai, galat
release ho jaye to ek command se wapas purana version. Teeno
clients — claude.ai, Claude Desktop, ChatGPT — ke liye ek hi test
plan hai taake koi farq chhupa na rahe.

## Account-side setup (deploy checklist)

Production (same pattern as steps 15–17):
- Neon branch: **step-13 branch reused** (no new migration).
- D1 `learn-mcp-step-18-auth`, KV `learn-mcp-step-18-settings`,
  Hyperdrive pair reused from Step 15 (second account at the
  Free 10/10 Hyperdrive limit; no graded config deleted).
- Queues: `learn-mcp-step-18-order-imports` + `-dlq`,
  `learn-mcp-step-18-events` + `-dlq`.
- Workflow `learn-mcp-step-18-sales-report`.
- Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`.

Staging environment is defined in the wrangler config
(`env.staging`) with its own resources:
- D1 `learn-mcp-step-18-staging-auth`, KV + Hyperdrive pair,
  queues `learn-mcp-step-18-staging-*`, workflow auto-registers,
  secrets with `--env staging`, ids into `env.staging` TODOs.

## Update — 12 Dec 2026

Deployed on my second Cloudflare account (mehreen6766.workers.dev)
as `learn-mcp-step-18`. Neon **step-13 branch reused** (Free branch
limit; no new migration in this step, earlier migrations additive).
D1 `learn-mcp-step-18-auth`
(`a937f7ea-2f6f-4603-8627-2021f7b7fd2d`), KV
`learn-mcp-step-18-settings`, Hyperdrive pair reused from Step 15
(account at Free 10/10 limit), queues
`learn-mcp-step-18-order-imports` + `-dlq` and
`learn-mcp-step-18-events` + `-dlq`, workflow
`learn-mcp-step-18-sales-report`. Company org id
`67fa98f3-26b4-4b22-b46b-ba79ecf8753f`, seeded from org-demo-a,
demo policies copied (3 documents, 15 passages, 7 product
embeddings). Both secrets (`BETTER_AUTH_SECRET`,
`CONFIRMATION_SECRET`) uploaded with `wrangler secret put`.
Tests **185/185** passed (one run showed 184/185 with a single
test timeout on a slow laptop; rerun passed).

Claude connector `learn-mcp-step-18` is **Connected** in claude.ai
with **29 tools** at that time.

**Claude test PASS (13 Dec 2026):** in claude.ai,
`get_sales_summary` returned the seeded 2025 totals —
**351,160 revenue / 75 orders / 334 units**, September the
strongest month — with the sales-by-month chart widget
(`claude.png`). `list_recent_events` returned no events yet:
neither `order.created` nor `sales.threshold_reached` has
fired for this company, which is correct for a freshly seeded
company with no new order placed through this step.

**ChatGPT test PASS (14 Dec 2026):** in ChatGPT (project
"Mehreen MCP Tests"), the sales summary returned the same
seeded 2025 totals — **351,160 revenue / 75 orders / 334
units**, September strongest (72,400), November lowest
(10,800) — and `list_recent_events` returned 0 events,
matching Claude (`chatgpt.png`).

**Defence recording (Step 18):** https://drive.google.com/file/d/1dVuK7foI8VO2PFpdsPqCG5cqltcAtNuJ/view?usp=sharing

## Update — 19/20 Dec 2026 (eval fixes redeployed)

The Step 17 manual-eval fixes were carried into this step and
redeployed on 19/20 Dec 2026 (commits `7306d2c`, `0ed6043`):
`find_products` returns the unit price; new read-only
`open_order_form` tool (**29 → 30 tools**); structured
`not_a_member` and `empty_draft` results instead of generic
errors; clearer `submit_draft` / report tool descriptions.
Tests **204/204** passing. Production redeployed after confirming
both Worker secrets were set; staging remains defined-not-deployed by my decision on 23 Dec 2026: the free Cloudflare account is at its Hyperdrive (10/10) and D1 limits, so isolated staging resources cannot be created free without deleting graded resources; I chose to keep staging defined-not-deployed at Rs 0 rather than reuse production resources without isolation or pay for Workers Paid
with TODO resource IDs (above). The defence recording link is
at the top of this file.

## Reflection

- What was hard: staging ka masla sab se mushkil laga, free limit full thi.
- What I learned: jo na ho sake wo sach likhna chahiye.
- What I will do next time: pehle free limit check karungi.
- Step 18 me mujhe ye samajh aya ke jo na ho sake wo sach likhna chahiye, staging na ban saka to usko sach likha. Shuru me staging ka masla mushkil laga tha lekin ab samajh aa gaya hai.
