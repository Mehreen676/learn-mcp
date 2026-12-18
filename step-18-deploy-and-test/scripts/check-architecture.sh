#!/usr/bin/env bash
# Architecture check (Step 17): fails any change that crosses a
# boundary in ARCHITECTURE.md. Text search only — it cannot catch
# re-exports, dynamic import() with a constructed string, or
# different spelling of the same crossing. Fails (never passes)
# if a folder is missing or a search itself errors. Comment lines
# are ignored so documentation may name the guarded things.
set -u
cd "$(dirname "$0")/.." || exit 1

fail=0
for dir in src src/db src/widgets widgets/src; do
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
    # Skip comment lines (// or * ...): docs may name the boundary.
    local trimmed="${content#"${content%%[![:space:]]*}"}"
    case "$trimmed" in
      '//'*|'*'*) continue ;;
    esac
    if ! echo "$file" | grep -qE "$allowed"; then
      echo "FAIL [$rule] $line"
      fail=1
    fi
  done <<< "$hits"
}

# Rule 1: only src/db/queries.ts sets the tenant GUC
# (set_config('app.tenant_id', ...) — the real name, in forTenant).
check "only db/queries.ts sets app.tenant_id" "set_config\(['\"]app\.tenant_id['\"]" '^src/db/queries\.ts$' src
# Rule 2: only src/db/* imports the database driver — the real
# driver is pg (dynamic import in db/neon.ts); @neondatabase/*
# stays banned too so it cannot creep back in elsewhere.
check "only src/db imports the driver (pg / @neondatabase)" "(from[[:space:]]+|import[[:space:]]*\([[:space:]]*)['\"](pg|@neondatabase/[^'\"]*)['\"]" '^src/db/' src
# Rule 3: org:${...} key templates only in src/tenant.ts
check "tenant keys built only in tenant.ts" 'org:\$\{' '^src/tenant\.ts$' src
# Rule 4: no orgId/userId (or alias) fields in tool INPUT schemas
# (outputs may report ids; inputs must never accept the caller's
# identity). Scans every *Input schema block in src/index.ts —
# including single-line schemas — and fails if the scan errors.
input_blocks=$(awk '
  /const [A-Za-z]+Input = z\.object\(/ { inblock=1 }
  inblock { print NR": "$0 }
  inblock && /\}\);/ { inblock=0 }
' src/index.ts)
awk_status=$?
input_hits=$(printf '%s\n' "$input_blocks" | grep -E '(orgId|userId|org_id|companyId|tenantId)["'\'']?[[:space:]]*:[[:space:]]*z\.' || true)
if [ "$awk_status" -ne 0 ]; then
  echo "FAIL: search error for rule: no orgId/userId tool inputs"
  fail=1
elif [ -n "$input_hits" ]; then
  echo "FAIL [no orgId/userId tool inputs] src/index.ts:$input_hits"
  fail=1
fi
# Rule 5: secret-bearing env values read only in index.ts/auth.ts
# (auth secrets, in the codebase's own (env as StepEnv).NAME and
# env["NAME"] spellings) and Hyperdrive connectionString only in
# src/db (db/routes.ts turns bindings into executors).
check "secrets read only in index/auth, connectionString only in src/db" '(\.(BETTER_AUTH_SECRET|CONFIRMATION_SECRET)\b|\["(BETTER_AUTH_SECRET|CONFIRMATION_SECRET)"\]|\.connectionString\b)' '^(src/(index|auth)\.ts|src/db/)' src
# Rule 6: widgets never import server modules — scans the real
# widget sources (widgets/src) as well as src/widgets.
check "widgets import no server modules" "from ['\"](\.\./)+(src/)?(db|tenant|security)" '^$' src/widgets widgets/src

if [ $fail -ne 0 ]; then
  echo "Architecture check FAILED — see ARCHITECTURE.md"
  exit 1
fi
echo "Architecture check passed (6 rules)."
