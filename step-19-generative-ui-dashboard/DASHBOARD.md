# Step 19 — Dashboard brief: intent → screen

Generative UI from **approved parts** (book lesson 20.10): the model
maps plain language to one named intent; the server composes KPI
cards, a chart and a table from live, tenant-scoped Neon data. The
model never writes HTML and never supplies numbers.

| # | Example intent (user says) | Tool / skill | Widget blocks |
|---|---|---|---|
| 1 | "How did we do?" | `show_dashboard` overview | KPI cards + monthly chart + top customers |
| 2 | "Show last quarter" | `show_dashboard` monthly_trend + period `last_3_months` | KPI cards + monthly chart + months table (last 3 months only) |
| 3 | "Who are our best customers?" | `show_dashboard` top_customers | KPI cards + customers table |
| 4 | "Which products sell best?" | `show_dashboard` top_products | KPI cards + product chart + table |
| 5 | "Forecast next quarter" | `show_dashboard` forecast | KPI cards + chart + forecast table (estimate) |
| 6 | "Monthly sales review" | monthly-sales-review skill → `show_dashboard` monthly_trend | as #2 |
| 7 | "Show my recent orders" | `list_orders` | Orders table widget |
| 8 | "Sales by product as a chart" | `get_sales_summary` product | Sales chart widget |
| 9 | "I want to enter an order" | `create_order` | Order form widget |
| 10 | "How is my report job doing?" | `get_report_status` | Task status widget |

Periods: `show_dashboard` takes `period` (`all_time` default,
`last_3_months`, `last_12_months`) and the summaries are filtered to
that window; the note on every screen states the period covered, so
all-time numbers are never presented as a shorter period. With no
orders in the period the screen says "no sales data yet" plainly.

Periods: `show_dashboard` takes `period` (`all_time` default,
`last_3_months`, `last_12_months`) and the summaries are filtered to
that window; the note on every screen states the period covered, so
all-time numbers are never presented as a shorter period. With no
orders in the period the screen says "no sales data yet" plainly.

Governance: auth + tenant context on every call, `mcp:read` scope
for `show_dashboard`, read-only annotations, all widget text
rendered as text nodes (no markup injection from data).
