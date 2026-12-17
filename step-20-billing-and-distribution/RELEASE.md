# Release checklist (Step 19)

## Before release
- [ ] `npm test` green locally (cross-tenant suite included)
- [ ] `bash scripts/check-architecture.sh` passes
- [ ] CHANGELOG.md updated with the version
- [ ] Staging deployed (`npm run deploy:staging`), smoke-tested in
      claude.ai against the staging URL
- [ ] Evals against staging (`npm run evals`) — no pass-rate drop
- [ ] No secrets in the diff (`.dev.vars.example` only)

## Release
- [ ] Tag the commit (`step-19-done` for the bootcamp submission)
- [ ] Deploy production: `npm run deploy:production`
      (or CI: run workflow manually with deploy_production=true)
- [ ] Note the new version id: `npx wrangler deployments list`

## After release (watch for 30 minutes)
- [ ] Workers Logs: `event = tool_call AND result != ok` stays flat
- [ ] Traces: no new slow/failing span pattern
- [ ] Metrics: error rate and CPU unchanged
- [ ] Cross-client spot check: rows 2, 3, 9 of TEST-PLAN.md

## Rollback (practice this once on staging)
1. `npx wrangler deployments list` — find the previous version id.
2. `npx wrangler rollback <version-id>` (add `--env staging` for
   staging) — traffic returns to that version in seconds.
3. Verify: logs show the old version serving, tool call succeeds.
4. Fix forward on staging; never debug on production.

Gradual rollout: Workers versions support percentage traffic
splits (`wrangler versions deploy --percentage`); for this
server's size, staging + instant rollback is the safer default,
recorded here as a deliberate choice.

## Environments
- Production: `learn-mcp-step-19` (top-level wrangler config)
- Staging: `learn-mcp-step-19-staging` (`env.staging`), own
  D1/KV/Hyperdrive/queues/workflow, own secrets
  (`wrangler secret put NAME --env staging`)
- Dev: `wrangler dev` local bindings
- Custom domain: none owned yet — workers.dev subdomain is the
  production address; adding a domain later is a `routes` entry
  plus BETTER_AUTH_URL change, no code change.
