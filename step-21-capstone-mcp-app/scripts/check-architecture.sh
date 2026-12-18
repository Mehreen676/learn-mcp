#!/usr/bin/env bash
# Architecture check (Step 17): fails any change that crosses a
# boundary in ARCHITECTURE.md. Text search only — it cannot catch
# re-exports, dynamic import(), or different spelling of the same
# crossing. Fails (never passes) if a folder is missing or a
# search itself errors. Comment lines are ignored: mentioning a
# boundary in prose is not crossing it.
#
# Names match THIS codebase (audit fix): the tenant setting is
# app.tenant_id set by forTenant in src/db/queries.ts, the driver
# is pg (dynamic import in src/db/neon.ts), widgets live in
# widgets/src, and secrets are read via (env as StepEnv).NAME in
# src/index.ts. The previous version checked app.org_id /
# @neondatabase/serverless / src/widgets, which never occur here,
# so it passed vacuously.
set -u
cd "$(dirname "$0")/.." || exit 1

fail=0
for dir in src src/db widgets/src; do
  if [ ! -d "$dir" ]; then
    echo "FAIL: missing folder $dir"
    exit 1
  fi
done

# check <rule> <pattern> <allowed-regex-for-paths> <paths...>
check() {
  local rule="$1" pattern="$2" allowed="$3"
  shift 3
  local hits
  hits=$(grep -rnE "$pattern" "$@" --include='*.ts' --include='*.tsx' 2>/dev/null)
  local status=$?
  if [ $status -gt 1 ]; then
    echo "FAIL: search error for rule: $rule"
    fail=1
    return
  fi
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    local file="${line%%:*}"
    local rest="${line#*:}"
    local content="${rest#*:}"
    # Skip comment-only lines (//, /*, *).
    if echo "$content" | grep -qE '^[[:space:]]*(//|/\*|\*)'; then
      continue
    fi
    if ! echo "$file" | grep -qE "$allowed"; then
      echo "FAIL [$rule] $line"
      fail=1
    fi
  done <<< "$hits"
}

# Rule 1: only src/db/queries.ts (forTenant) sets the tenant
check "only db/queries.ts sets app.tenant_id" "set_config\('app\.tenant_id'" '^src/db/queries\.ts$' src
# Rule 2: only src/db/* imports the database driver (pg)
check "only src/db imports the driver" "(from ['\"]pg['\"]|import\(['\"]pg['\"]\)|@neondatabase)" '^src/db/' src
# Rule 3: org:${...} key templates only in src/tenant.ts
check "tenant keys built only in tenant.ts" 'org:\$\{' '^src/tenant\.ts$' src
# Rule 4: no orgId/userId fields in tool INPUT schemas (outputs may
# report ids; inputs must never accept the caller's identity)
input_hits=$(awk '/const [A-Za-z]+Input = z\.object\(\{/{if ($0 !~ /\}\);/) inblock=1; next} inblock{print NR": "$0} inblock && /^\}\)[.;]/{inblock=0}' src/index.ts | grep -E '(orgId|userId):[[:space:]]*z\.' || true)
if [ -n "$input_hits" ]; then
  echo "FAIL [no orgId/userId tool inputs] src/index.ts:$input_hits"
  fail=1
fi
# Rule 5: env secrets read only in index.ts
check "secrets read only in index" 'StepEnv\)\.(BETTER_AUTH_SECRET|CONFIRMATION_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)|env\.(BETTER_AUTH_SECRET|CONFIRMATION_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)' '^src/index\.ts$' src
# Rule 6: widgets never import server modules
check "widgets import no server modules" "from ['\"](\.\./)+(src/)?(db|tenant|security|auth|billing|dashboard)" '^$' widgets/src

if [ $fail -ne 0 ]; then
  echo "Architecture check FAILED — see ARCHITECTURE.md"
  exit 1
fi
echo "Architecture check passed (6 rules)."
