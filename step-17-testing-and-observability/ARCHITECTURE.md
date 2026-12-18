# ARCHITECTURE.md — Boundaries (Step 17)

**Server:** `learn-mcp-step-17` · **Author:** Mehreen Asghar Ali

Coding agents write most changes from here on, and nobody can read
every line. These boundaries are the control: a change that crosses
one fails `scripts/check-architecture.sh` in CI. An agent may
propose changing a rule, but never changes a rule and the code it
governs in one commit.

## Layers

- `src/index.ts` — the MCP surface: tools, resources, widgets,
  tasks/*, events/*. Talks to the data layer, never to a driver.
- `src/tenant.ts` — identity: verified token → company + role;
  builds every tenant-scoped key and Durable Object name.
- `src/db/*` — the only layer that opens database transactions.
- `src/security.ts`, `src/events.ts`, `src/imports.ts`,
  `src/report*.ts`, `src/tasks.ts`, `src/draft.ts`,
  `src/user-state.ts` — feature modules on top of tenant + db.
- `widgets/src/*` — React widgets; they call tools through the
  host, never the database. (`src/widgets/assets.ts` is the
  generated bundle of those sources.)

## Rules (each is checked by scripts/check-architecture.sh)

1. **Only `src/db/queries.ts` sets the tenant in the database**
   (`set_config('app.tenant_id', …)` in `forTenant`). One place,
   one transaction shape — RLS depends on it.
2. **Only `src/db/*` imports the database driver** (`pg`, loaded
   dynamically in `src/db/neon.ts`; `@neondatabase/*` is banned
   everywhere else too). Tools, resources and widgets never
   import it directly.
3. **Tenant-scoped keys and object names are built only in
   `src/tenant.ts`** (`tenantKey()`, `userStateName()`). No other
   file writes an `org:${…}` template.
4. **No tool input schema accepts `orgId` or `userId`** (or the
   aliases `org_id` / `companyId` / `tenantId`). Company and user
   come from the verified token, never from the model.
5. **Secrets are read from `env` only in `src/index.ts` and
   `src/auth.ts`** (`BETTER_AUTH_SECRET` / `CONFIRMATION_SECRET`,
   fail-closed via `src/secrets.ts`), and the secret-bearing
   Hyperdrive `connectionString` is read only in `src/db/*`
   (`src/db/routes.ts`). Feature modules receive what they need.
6. **Widgets never import server modules** (`src/db`, `src/tenant`,
   `src/security`) — they run in the host's iframe. The check
   scans the real widget sources in `widgets/src`.

## What the check cannot catch

It is text search, not a compiler: it cannot see indirect imports
through re-exports, dynamic `import()`, or a rule broken in spirit
with different spelling. It catches the common, accidental
crossings; review catches the rest.
