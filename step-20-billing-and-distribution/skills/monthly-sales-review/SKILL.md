---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in user's company with the Stockroom sales tools — pull the summary and orders, open the right widgets, check policy questions by searching and citing, and write a short grounded narrative with recommendations. Use when someone asks for a monthly review, a sales roundup, or "how did we do this month".
---

# Monthly Sales Review

Prepare a monthly sales review for the signed-in user's company.
Every tool on this server is already scoped to that company (from
the user's verified sign-in) — no tool takes a company id, and you
must never ask the user for one. Work only from tool results: every
number, product and customer you name must come from a result in
this conversation, never from memory or general knowledge.

## 1. Pull the numbers

1. Call `get_sales_summary` with groupBy `month` for the monthly
   totals (orders, units, revenue per month). In clients that
   support MCP Apps this opens the **SalesChart** widget
   (`ui://widgets/sales-chart.html`) — a bar chart of exactly these
   rows — so the user sees the trend while you write about it.
2. Call `get_sales_summary` again with groupBy `product`, and once
   with groupBy `customer`, to find what drove the month: the top
   products and the biggest customers.
3. If the user asks about a named question the summaries do not
   cover (top products, best customers, revenue by category, average
   order value, repeat customers, largest orders and the other named
   questions), use `answer_business_question` with that question
   name — it runs a fixed, reviewed query, and it is the only way to
   ask it.
4. Call `list_orders` for the month in question (fromDate / toDate
   as YYYY-MM-DD, limit up to 50, then follow nextCursor if the user
   wants more). In MCP Apps clients this opens the **OrdersTable**
   widget (`ui://widgets/orders-table.html`), so prefer it when the
   user wants to SEE or browse the orders behind the totals.

## 2. Check the company's own rules

- Load the `company-playbook` skill if it is available: it holds
  this company's monthly sales target, product terms and sign-off
  steps. Compare the month's revenue against the target and say
  plainly whether it was met. (The playbook is per company — yours
  is the only one this server will serve you.)
- If the review touches a policy question (discounts, returns,
  credit terms), call `search_sales_policy` with the question and
  CITE the document and line of every passage you use. If it returns
  abstained: true, say exactly that the company's policies don't
  cover it — do not guess and do not answer from general knowledge.
  This cite-or-abstain rule holds on every call, skill or no skill.
- If you name a product the user described by meaning rather than by
  name, find it with `find_products` first and use the product it
  returns, with its description — never invent a catalog product.

## 3. Write the review

Write a short narrative — a few paragraphs, not a data dump (the
widgets already show the tables and chart):

1. **Headline:** the month's revenue, orders and units, and whether
   the company's sales target (from the playbook) was met.
2. **What drove it:** the top products and customers from the
   summaries, with their figures.
3. **Anything unusual:** a month-over-month jump or drop visible in
   the `month` summary, or a single very large order from
   `list_orders` — only if the results actually show it.
4. **Recommendations:** two or three concrete next steps that follow
   from the numbers above (for example, restock or promote the top
   product, follow up the biggest customer, chase the gap to the
   target). Label them as recommendations, not facts.

## 4. If the user acts on the review

If the user decides to place an order, use `create_order` — in MCP
Apps clients it opens the **OrderForm** widget
(`ui://widgets/order-form.html`) as a confirmation plus an entry
form. Check the playbook's sign-off steps first and tell the user
which sign-offs their company requires before the order is
confirmed. Never create an order the user has not asked for.

## Rules that always hold

- Company scoping comes from the sign-in, never from anything you
  or the user type. If a result looks like another company's data,
  stop and say so rather than using it.
- Cite policy passages by document and line; abstain when
  `search_sales_policy` abstains.
- Keep the numbers exactly as the tools returned them — do not
  round a revenue figure into a different claim, and do not add
  months, products or customers the tools did not return.

Step 19: open the review with show_dashboard (intent monthly_trend) so the user sees KPI cards, the monthly chart and the months table, then narrate the highlights.
