# Eval results

30 prompts in `evals.json`, each with the expected tool (and widget
where one should appear). Two ways to run:

1. **Automated (choice-only):** `npm run evals` reads the staging
   server's `tools/list`, sends each prompt to the Claude API with
   those tool definitions, and checks which tool the model chooses
   without running anything. Needs `ANTHROPIC_API_KEY` in the
   environment (paid API — a little cost per run) and
   `EVAL_MCP_URL` + `EVAL_MCP_TOKEN` for tools/list. It writes
   `evals/results-automated.md`.
2. **Manual pass:** ask each prompt in claude.ai and ChatGPT with
   the deployed connector, record pass/fail below. Widgets can
   only be checked this way.

## Manual pass (fill in after deploy)

| Client | Date | Pass / 30 | Notes |
|--------|------|-----------|-------|
| claude.ai | TODO | TODO | |
| ChatGPT | TODO | TODO | |

## Automated run

TODO — run `npm run evals` with an Anthropic API key, or record
here why the manual pass stands in for it.

## Tool-overlap review (from building the set)

- "What's new?" could match `list_recent_events`, `list_orders`
  or `get_import_status` — descriptions now separate them
  (events = things that happened; orders = the order list;
  import status needs an import id).
- `start_sales_report` vs `generate_sales_report`: same workflow,
  two faces (plain tool vs MCP Task). Kept both on purpose —
  clients without Tasks support use the first.
- `find_customers` then `list_orders` is a two-step the model
  must chain; eval 4 checks the first step.
