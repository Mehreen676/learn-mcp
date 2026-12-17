**Live MCP URL:** _TODO after deploying to my own Cloudflare account: `https://learn-mcp-step-04.mehreen676.workers.dev/mcp`_

# Step 04 — Adding Authorization with Better Auth and D1

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 04](https://img.shields.io/badge/Step_04-Auth_Better_Auth_+_D1-6C3483?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![D1](https://img.shields.io/badge/Cloudflare_D1-Auth_DB-F38020?style=for-the-badge)
![KV](https://img.shields.io/badge/Workers_KV-Notes_Store-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-16%2F16_Passed-2ECC71?style=for-the-badge)

## What I built

Step 03's notes server (four tools, the `note://{id}` resource, the
`summarize_notes` prompt), deployed as its own Worker
`learn-mcp-step-04`, now **behind OAuth sign-in**. Nobody can use the
server without signing in, every tool call knows exactly who is
calling, and every user belongs to a **company** (a tenant) with a
role:

- **Better Auth is the OAuth authorization server**, running inside
  this same Worker, with **Cloudflare D1** (binding `AUTH_DB`, database
  `learn-mcp-step-04-auth`) as its database — used only for auth data:
  users, sessions, accounts, verifications, organizations, members,
  invitations, the JWKS signing keys, and the OAuth tables
  (`oauth_client`, `oauth_resource`, `oauth_client_resource`,
  `oauth_access_token`, `oauth_refresh_token`, `oauth_consent`,
  `oauth_client_assertion`). The notes themselves stay in Workers KV.
- **The packages are exactly the ones the step specifies:**
  `mcp()` from `@better-auth/mcp` (it IS the OAuth server — no separate
  `oauthProvider()`), `cimd()` from `@better-auth/cimd` for Client ID
  Metadata Documents, and the `jwt()` plugin from `better-auth/plugins`
  (required by the MCP plugin: it provides the stable signing key and
  the `/jwks` endpoint; its own `/token` route is disabled and it does
  not set a session JWT header, as the MCP docs require). All three
  auth packages are pinned at **1.7.29**, the mutually compatible
  latest stable line.
- **Every user belongs to a company with a role.** The organization
  plugin provides companies, members and roles; a database hook
  creates a **personal company** — with the user as its `admin` — the
  moment a user is created, so nobody can sign in company-less. The
  roles on this server are `member` and `admin`.
- **`/mcp` requires a valid token.** It is wrapped in `requireMcpAuth`
  from `@better-auth/mcp`, which verifies the bearer token against the
  auth server's signing keys (signature, issuer, audience, expiry). A
  missing or invalid token gets a **401** with a `WWW-Authenticate`
  header pointing at the protected-resource metadata, so the client
  can start the sign-in flow. The discovery documents are served at
  `/.well-known/oauth-protected-resource` (RFC 9728) and
  `/api/auth/.well-known/oauth-authorization-server` (RFC 8414), plus
  the JWKS at `/api/auth/jwks`.
- **Client registration, both ways.** CIMD is the preferred path the
  2026-07-28 MCP spec points to — the client's id is a URL to its own
  metadata document (ChatGPT connects this way, with
  `https://chatgpt.com/oauth/client.json`), and discovery advertises
  `client_id_metadata_document_supported: true`. Dynamic Client
  Registration is explicitly enabled as the fallback the spec still
  allows, which is the path Claude uses when it connects. Because
  Workers cannot pin DNS answers the way the Node CIMD transport does,
  the metadata fetch is a small Workers transport of my own
  (`src/cimd-fetch.ts`): HTTPS only, special-use/IP-literal hosts
  refused, redirects (301, 302, 303, 307, 308) refused rather than
  followed, and a **304 Not Modified passed through** — the plugin
  revalidates cached metadata documents with `If-None-Match`, and a
  test covers each of those cases.
- **Two small pages**, `/sign-in` and `/consent` (`src/pages.ts`), are
  the pages the OAuth flow sends people to: sign in or create an
  account with email + password, then approve the connection. They
  only call Better Auth's own endpoints; all the security-sensitive
  steps stay inside Better Auth.

## How identity flows into the tools

1. When a user connects the server in Claude or ChatGPT, the OAuth
   flow signs them in and Better Auth issues a signed access token
   bound to this server's resource identifier (`<base URL>/mcp`).
2. A claims contribution in the auth config puts an **`org_id` claim
   inside the token at issuance**: the company the user chose when
   they connected — their session's active organization, or their
   personal company when none was chosen.
3. On every `/mcp` request, `requireMcpAuth` verifies the token. Only
   then does the server read identity from it: the user id is the
   token's subject (`sub`), the company is its `org_id` claim. **The
   company and user always come from the verified token — never from
   a tool argument.** No tool, resource or prompt accepts a user or
   company id.
4. The **role is not trusted from the token** (roles can change after
   a token is issued). It is looked up in the D1 `member` table on
   every request, so a demotion or a removal takes effect on the very
   next call; a caller whose membership is gone gets a 403 before any
   tool runs.
5. The verified identity is handed to the per-request `McpServer`
   factory through the handler's `authInfo`, and the tools close over
   it. The handler itself is still created once at module level and
   the server is still stateless, exactly as in steps 01–03.

## Per-user notes and the admin tool

- Notes stay one-per-key in Workers KV, but every key is now
  **`org:<orgId>:user:<userId>:note:<noteId>`**, and every list, read
  and delete is built from the caller's own prefix. There is no key a
  caller can name that points at another user's note, so one user
  cannot list, read or delete another user's notes — even inside the
  same company. The `note://{id}` resource and the `summarize_notes`
  prompt are scoped by the same prefix.
- The new **`list_company_members`** tool lists the caller's company
  members (name, email, role) from D1. It is **admin-only**: the role
  check happens inside the tool against the role resolved for this
  request, and a member gets a clear **403-style error** that says the
  tool is admin-only, names their current role, and tells them no
  argument can change that.

## The Zod note (why wrangler.jsonc has an alias)

The step README warns that the Worker can fail at startup with
`ZodLazy is not a constructor` when the bundle ends up with two copies
of Zod — one imported as `zod`, one as `zod/v4`. Better Auth's
packages do import Zod both ways, so instead of waiting for the
failure, `wrangler.jsonc` **aliases `zod/v4` to `zod`**, which
guarantees a single Zod copy in the bundle. The alternative the README
offers (building with Cloudflare's Vite plugin) was not needed: with
the alias, the Worker starts cleanly under `wrangler dev` and in the
test runtime, and there is one less build tool in the step.

## Files in this step

- `src/index.ts` — the Worker: routing (pages, Better Auth, protected
  `/mcp`), identity resolution from verified claims + the per-request
  role lookup, and the MCP server itself (the four notes tools, the
  admin-only `list_company_members`, the `note://{id}` resource, the
  `summarize_notes` prompt), all scoped to the caller.
- `src/auth.ts` — the Better Auth factory: D1 via Drizzle, email +
  password sign-in, the organization plugin, the personal-company
  hook, `jwt()`, `mcp()` with the `org_id` claims contribution and DCR
  fallback, and `cimd()` on the Workers transport.
- `src/auth-schema.ts` — Better Auth's Drizzle schema for D1,
  **generated by the Better Auth CLI** (`npm run auth:generate`, which
  runs `npx auth generate` against the plugin set mirrored in
  `src/auth-cli.ts` for the CLI to load). Not hand-edited.
- `src/cimd-fetch.ts` — the Workers CIMD metadata fetch transport
  (HTTPS only, no redirects, 304 passes through).
- `src/pages.ts` — the minimal `/sign-in` and `/consent` pages.
- `migrations/0000_auth_schema.sql` — the D1 migration generated from
  the schema with drizzle-kit (`npm run db:generate`): all 15 auth
  tables. Applied with `npm run db:migrate:local` /
  `npm run db:migrate:remote`.
- `test/index.test.ts` — Vitest integration tests in the Workers
  runtime (see below).
- `wrangler.jsonc` — this step's own Worker `learn-mcp-step-04`,
  `compatibility_date: "2026-12-03"`, the `zod/v4` alias, the `NOTES`
  KV binding and the `AUTH_DB` D1 binding (both with placeholder ids —
  see the setup notes below), and the `BETTER_AUTH_URL` var.
- `package.json` / `package-lock.json` — pinned versions:
  `better-auth`, `@better-auth/mcp` and `@better-auth/cimd` **1.7.29**,
  `drizzle-orm` 0.45.4, `agents` 0.34.1 with
  `@modelcontextprotocol/server` **2.4.0** (SDK v2), `zod` 4.6.7,
  TypeScript 7.0.2, Wrangler 4.170.0, Vitest 5.1.2 with
  `@cloudflare/vitest-plugin` 1.10.2, plus dev tools `auth` 1.7.29
  (the Better Auth CLI) and `drizzle-kit` 0.31.7.
- `.dev.vars.example` — placeholders only: `BETTER_AUTH_SECRET` and
  `BETTER_AUTH_URL`. No real secret is committed anywhere.

## Setup values this step uses

These are configuration values, each with a placeholder in the
committed files:

- **KV namespace id** — `wrangler.jsonc` carries
  `TODO_REPLACE_WITH_YOUR_KV_NAMESPACE_ID` for the `NOTES` binding.
  Create the namespace with
  `npx wrangler kv namespace create learn-mcp-step-04-notes` and paste
  the id it prints in place of the placeholder.
- **D1 database id** — `wrangler.jsonc` carries
  `TODO_REPLACE_WITH_YOUR_D1_DATABASE_ID` for the `AUTH_DB` binding
  (database name `learn-mcp-step-04-auth`). Create the database with
  `npx wrangler d1 create learn-mcp-step-04-auth` and paste the
  `database_id` it prints in place of the placeholder; the schema is
  applied with `npm run db:migrate:remote`.
- **`BETTER_AUTH_SECRET`** — a long random string (generate one with
  `openssl rand -base64 32`), set as a Worker secret with
  `npx wrangler secret put BETTER_AUTH_SECRET`. Locally it lives in
  `.dev.vars` (copied from `.dev.vars.example`, git-ignored). If it is
  absent entirely, the code falls back to a clearly labelled
  local-development-only value so the offline tests and `wrangler dev`
  run; that fallback is never a real secret.
- **`BETTER_AUTH_URL`** — the Worker's public base URL. In
  `wrangler.jsonc` it is the var
  `https://learn-mcp-step-04.mehreen676.workers.dev`; `.dev.vars`
  overrides it locally with `http://localhost:8787`. Better Auth uses
  it as its issuer, and the MCP resource identifier is derived from it
  as `<BETTER_AUTH_URL>/mcp`.

## How to run and test

```bash
cd step-04-auth
npm install
npm run db:migrate:local   # create the local D1 auth tables
npm run dev                # local Worker on http://localhost:8787, MCP at /mcp
npm test                   # Vitest suite in the Workers runtime (16 tests)
npm run typecheck          # wrangler types && tsc
npm run deploy             # wrangler deploy — once the setup values above are in place
```

## Verified locally (2026-12-04, before deployment)

- `npm run typecheck` — passes (exit 0); the generated types include
  `NOTES: KVNamespace` and `AUTH_DB: D1Database`.
- `npm test` — **16 of 16 tests pass**, fully offline, in the Workers
  runtime against local (Miniflare) KV and D1. The suite applies the
  real migration, seeds users/organizations/members directly in D1,
  inserts its own Ed25519 signing key into the `jwks` table (the table
  Better Auth's jwt plugin reads), and signs access tokens with the
  issuer and audience read from the server's own discovery documents —
  so `/mcp` verifies them through the exact production path, with no
  browser OAuth flow. The tests cover: an unauthenticated `/mcp`
  request is rejected with **401** and a `WWW-Authenticate` challenge
  naming the resource-metadata URL; a garbage token is also 401; both
  discovery documents respond with the right issuer, endpoints, JWKS
  URI, CIMD support and DCR endpoint; an authenticated user sees
  exactly the five tools; the step 03 primitives (create/list/get/
  delete, resources/list + read, prompts/get) all keep working for
  their owner; **one user cannot list, read or delete another user's
  notes — even in the same company** — and a user from another company
  is equally shut out; a **member** calling `list_company_members`
  gets the 403-style error while an **admin** gets the company's two
  members with their roles (and not the other company's user);
  signing up through Better Auth creates the user, a personal company
  named after them, and an `admin` membership; and the CIMD transport
  refuses each redirect status (301, 302, 303, 307, 308), passes a 304
  through, and refuses non-HTTPS URLs and special-use hosts.
- `wrangler dev` smoke test with the **MCP Inspector CLI** against
  `http://localhost:8787/mcp` (local D1 migrated with
  `npm run db:migrate:local`, a seeded admin user, and a token signed
  with a seeded JWKS key, exactly as in the tests):
  - Without a token, the Inspector refused to proceed without
    interactive OAuth (`auth_required`) — it had read the 401
    challenge and started the sign-in flow — and a plain `curl` showed
    the raw response: **HTTP 401** with
    `WWW-Authenticate: Bearer … resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"`
    and a JSON-RPC error `missing authorization header`.
  - Both discovery documents answered correctly on the live dev
    server, and `/api/auth/jwks` published the seeded signing key.
  - With the token (`--header "Authorization: Bearer …"`),
    `tools/list` returned the five tools; `create_note` saved the
    Karachi Foods note ("Called Ali, wants a price list on Friday",
    kind `call`, id `71ed515e-b12f-4f6b-9fbc-c4e80bbfa4c9`);
    `list_company_members` returned the seeded company with its admin.
  - `/sign-in` and `/consent` both served their pages (HTTP 200), and
    a real sign-up through the dev server created the user together
    with their personal company and an `admin` membership, checked in
    the local D1 afterwards.
- **Not verified locally, by nature:** the real Claude and ChatGPT
  OAuth sign-in (browser redirects, consent in the actual clients,
  ChatGPT fetching its CIMD document) can only be exercised against
  the deployed server — the step README itself notes ChatGPT's CIMD
  fetch can hit a bot-check from a local address. Locally, everything
  those clients depend on — discovery, JWKS, token verification,
  per-user isolation, role checks — is covered by the tests and the
  Inspector smoke test above.

## Roman Urdu me samjhaya gaya (judges ko explain karne ke liye)

- **Ye hai kya?** Step 03 ka notes server ab **sign-in ke peeche** hai.
  Bina login koi tool nahi chal sakta — pehle OAuth se sign in, phir
  har request ke sath ek signed token aata hai.
- **OAuth / Better Auth kya karta hai?** Better Auth hamara **OAuth
  server** hai jo isi Worker ke andar chalta hai. Claude ya ChatGPT
  jab connector add karte hain to user ko sign-in page par bhejte
  hain, sign-in ke baad token milta hai, aur har request par wahi
  token bhejta hai. Token par hamari **JWKS key** ke signature hote
  hain — server pehle signature, issuer, audience aur expiry check
  karta hai (`requireMcpAuth`); token na ho ya ghalat ho to **401** ke
  sath `WWW-Authenticate` header me discovery ka address milta hai,
  jahan se client ko pata chalta hai ke sign-in kahan hoga.
- **D1 kyun?** Users, sessions, companies aur OAuth ka sara record
  **D1** (SQLite) me hai. Notes ab bhi KV me hain — D1 sirf auth ke
  liye hai, yehi is step ka design hai.
- **Company (tenant) aur role kya hai?** Har user kisi **company** ka
  member hai, role `member` ya `admin`. Pehle sign-in par user ki
  apni personal company khud ban jati hai aur wo uska admin hota hai.
- **Server ko kaise pata chalta hai ke kon call kar raha hai?** Token
  ke andar user id (`sub`) aur company id (`org_id` claim) hota hai —
  ye dono **verified token** se aate hain, tool ke argument se kabhi
  nahi. Role token se nahi liya jata: har request par `member` table
  se fresh lookup hota hai, taake koi admin se member ban jaye to
  agla hi call member wala ho.
- **Notes alag kaise rehte hain?** Har note ki KV key
  `org:<orgId>:user:<userId>:note:<noteId>` hai aur har list/read
  sirf apne prefix par chalta hai — dusre user ka note dekhna, parhna
  ya delete karna mumkin hi nahi, chahe wo ek hi company me ho.
- **`list_company_members` kya dikhata hai?** Role check ka saboot:
  admin ko company ke members ki list milti hai, member ko saaf
  **403** error milta hai ke ye tool sirf admins ke liye hai.
- **CIMD aur DCR me kya farq hai?** Client apni pehchan kaise deta
  hai: CIMD me client ka id hi ek URL hota hai jahan uski metadata
  document hai (ChatGPT aise connect hota hai) — ye naye spec ki
  pasandeeda raah hai. DCR purana tareeqa hai jahan client register
  hota hai (Claude aise connect hota hai) — is liye dono rakhe hain,
  CIMD pehle, DCR fallback.

## What I learned / What confused me

<!-- DRAFT reflection lines — rewrite in your own words before tagging. -->
- What I learned (DRAFT): a shared API key can never answer "who is
  calling?", but a verified OAuth token can — and once the token
  carries the user and their company, per-user data isolation becomes
  a key-prefix decision (`org:…:user:…:note:…`) instead of a hope, and
  the role still has to be re-checked in the database on every call
  because tokens outlive demotions.
- What was hard and how I got past it (DRAFT): making the tests prove
  auth without a browser — the suite seeds D1 directly and signs
  tokens with a key it puts in the `jwks` table, so the tokens go
  through the same verification as real ones; the subtle part was
  that `requireMcpAuth` also demands the `azp` claim, which only
  showed up as a plain "invalid access token" until I read the
  verifier's options.
- What I will learn next on my own (DRAFT): how the organization
  plugin's invitations work for adding a second person to a company,
  and what the `@better-auth/sso` plugin would need from a client
  company (an OIDC or SAML provider) so its staff can sign in with
  their company account instead of a new password.

**Update — 9 Dec 2026:** This step is committed and tagged
`step-04-done`. Client tests are complete in **both** clients — Claude
(screenshot `claude.png` in this folder) and **ChatGPT**: the server
was added as a custom MCP server in ChatGPT (Plugins → Add custom MCP
server, OAuth sign-in with my own account), and in a chat inside the
"Mehreen MCP Tests" project the tools were called live —
`list_company_members` returned me as Admin, `create_note` created
the note "ChatGPT test 4", and `list_notes` listed the notes.
Screenshot saved as `chatgpt.png` in this folder.

**Defence recording (Step 04):** https://drive.google.com/file/d/11tw8rOK0TZvEB6vFinyhY76YVkxtxvf-/view?usp=sharing