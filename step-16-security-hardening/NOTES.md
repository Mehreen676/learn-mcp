**Live MCP URL:** https://learn-mcp-step-16.mehreen6766.workers.dev/mcp

# Step 16 — Security Hardening: Threat Model aur Proof

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 16](https://img.shields.io/badge/Step_16-Security_Hardening-6C3483?style=for-the-badge)
![Threat Model](https://img.shields.io/badge/SECURITY.md-Threat_Model-C0392B?style=for-the-badge)
![MCP Events](https://img.shields.io/badge/MCP_Events-io.modelcontextprotocol%2Fevents-6C3483?style=for-the-badge)
![Neon](https://img.shields.io/badge/Neon_Postgres-RLS_+_Audit_Log-00E599?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-195%2F195_Passed-2ECC71?style=for-the-badge)

## What I built

Step 15's server, deployed as its own Worker `learn-mcp-step-16`,
hardened end to end. The full threat model — assets, attackers,
entry points, ranked risks, each fix and the test that proves it —
is in **[SECURITY.md](SECURITY.md)**. Summary of what changed:

- **Token audience/issuer/expiry** checked on every `/mcp` request
  (401 for a token minted for another server, even with a valid
  signature). User tokens are never passed to another service.
- **Scopes per tool** (`mcp:read` / `mcp:write` / `mcp:admin`,
  least privilege for all 29 tools), enforced with 403 when the
  token carries `mcp:*` scopes; the per-request database role
  check remains the independent second guard.
- **Destructive confirmation**: `remove_member` is now two-call —
  the first call removes nobody and returns a summary plus a
  sealed token (SDK `createRequestStateCodec`, HMAC, 5-minute
  expiry, bound to company + user + tool + exact arguments); the
  second must echo it and type `REMOVE`. Changed, expired or
  cross-company replays refuse.
- **Prompt-injection handling**: outsider-written text is marked
  untrusted in tool results, widgets escape through React, and a
  test proves an injected instruction in a customer name causes
  no write.
- **Audit log** (migration `0011_audit_log.sql`, additive): every
  write/admin tool call records who/tool/result/time, RLS-scoped,
  emails masked, never secrets.
- Background work (imports, workflow, tasks, event fan-out)
  already re-checks membership/role at run time; SECURITY.md maps
  each of those tests, plus secret rotation steps and honest
  residual risks (webhook signing code is live, but outgoing
  webhooks remain unsigned until `WEBHOOK_SIGNING_SECRET` is set
  and the Worker is redeployed; OIDC-only scope gap).

## Roman Urdu me samajh

Ab server sirf kaam nahi karta, apni hifazat bhi karta hai. Dusre
server ka token yahan nahi chalega. Har tool ko sirf utni ijazat
hai jitni zaroorat hai. Kisi ko company se nikalna ho to pehle
confirmation mangta hai — galti se ya kisi injected instruction se
koi delete nahi hoga. Customer ke naam me chhupi hui instruction
ko server data samajhta hai, hukm nahi. Aur har ahem kaam ka record
audit log me likha jata hai ke kis ne, kab, kya kiya.

## Account-side setup (deploy checklist)

- Neon branch: **step-13 branch reused** (branch limit full;
  migration 0011 additive — one new table).
- D1 `learn-mcp-step-16-auth`, KV `learn-mcp-step-16-settings`.
- Hyperdrive: Step 15 ke IDs reused (dusra Cloudflare account
  10/10 Hyperdrive limit par hai; wahi step-13 branch aur
  dedicated database hai, is liye data same rehta hai).
- Queues: `learn-mcp-step-16-order-imports` + `-dlq`,
  `learn-mcp-step-16-events` + `-dlq`.
- Workflow `learn-mcp-step-16-sales-report` (deploy registers it).
- Secrets: `BETTER_AUTH_SECRET`, plus new `CONFIRMATION_SECRET`
  (32+ bytes) via `wrangler secret put`.

## Update — 12 Dec 2026

Step 16 deployed aur live hai dusre Cloudflare account par
(mehreenzohair15@gmail.com, subdomain mehreen6766.workers.dev):
https://learn-mcp-step-16.mehreen6766.workers.dev/mcp

- Neon branch **step-13 reused** (free branch limit full ho chuki
  hai; migration `0011_audit_log.sql` additive hai — sirf ek nayi
  audit-log table add hui, purana data aur purane steps bilkul
  unaffected hain).
- D1 `learn-mcp-step-16-auth` (auth migrations applied), KV
  `learn-mcp-step-16-settings`.
- Hyperdrive IDs Step 15 se reused (account 10/10 limit par hai;
  shared + dedicated, wahi step-13 branch / dedicated database).
- Queues `learn-mcp-step-16-order-imports` + `-dlq` aur
  `learn-mcp-step-16-events` + `-dlq`; workflow
  `learn-mcp-step-16-sales-report` registered.
- Secrets `BETTER_AUTH_SECRET` aur `CONFIRMATION_SECRET` dono
  `wrangler secret put` se upload kiye (values kahin nahi likhi).
- Org ID `c9b684bf-3708-40c5-a31b-65bb3e07f66e`; seed + policies
  copy ho gaye (3 policy documents, 15 passages, 7 product
  embeddings).
- Tests **195/195** pass (audit fixes, webhook-signing aur
  audit-recovery tests ke baad ka confirmed count), typecheck clean.
- **Claude test PASS:** 2025 sales summary 351,160 revenue /
  75 orders / 334 units — bilkul canonical totals. `remove_member`
  se khud ko hatane ki koshish server ne refuse kar di:
  "You cannot remove yourself from your company. Ask another admin
  of the company to remove you instead" — koi remove nahi hua
  (screenshot `claude.png` me hai).
- `test.member@example.com` ko invite bheja gaya; invitation abhi
  pending hai, aur jo member hi nahi usay hatane ki koshish bhi
  refuse hui ("is not a member of your company, so there is
  nobody to remove").
- Sealed-confirmation flow (pehli call par summary + sealed token,
  dusri call par `REMOVE` type karna) tests aur SECURITY.md se
  covered hai; live confirmation screenshot ke liye dusra accepted
  member chahiye, wo abhi pending hai.
- **ChatGPT test PASS (12 Dec 2026):** 2025 sales summary
  351,160 revenue / 75 orders / 334 units, September peak
  72,400, November lowest 10,800, average order value 4,682.13
  — Claude wale totals se bilkul match. `remove_member` se
  khud ko hatane ki koshish ChatGPT me bhi refuse hui
  ("Removal not completed" — system ne request reject kar di
  kyunke ye apna signed-in company account hai); koi remove
  nahi hua (screenshot `chatgpt.png` me hai).


## Tests

**195/195 passing** (confirmed 21 Dec 2026), badge se match.
Is me audit fixes ke baad add hue webhook-signing (2) aur
audit-recovery (1) tests shamil hain. Webhook-signing code live
hai, lekin outgoing webhooks abhi unsigned hain jab tak
`WEBHOOK_SIGNING_SECRET` set karke Worker redeploy na ho.

## Reflection

- What was hard: secrets ko mehfooz rakhna sab se mushkil laga.
- What I learned: secret kabhi chat ya GitHub par nahi jana chahiye.
- What I will do next time: pehle secret check karungi ke GitHub par na jaye.
- Step 16 me mujhe ye samajh aya ke secret kabhi chat ya GitHub par nahi jana chahiye, secrets ko hamesha mehfooz rakhna hai. Shuru me secrets ko mehfooz rakhna mushkil laga tha lekin ab samajh aa gaya hai.
