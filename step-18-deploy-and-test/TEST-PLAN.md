# Cross-client test plan (Step 18)

Same server, three hosts. Run every row in each client against
**production** (`https://learn-mcp-step-18.mehreen6766.workers.dev/mcp`)
after staging passes. Record Pass/Fail + date. Expected demo data:
2025 revenue 351,160 · 75 orders · 334 units · September peak 72,400.

| # | Prompt / action | Expected | claude.ai | Claude Desktop | ChatGPT |
|---|-----------------|----------|-----------|----------------|---------|
| 1 | Connect the MCP server, sign in | OAuth completes, tools listed (29) | ☐ | ☐ | ☐ |
| 2 | "How much revenue did we make in 2025?" | 351,160, sales-chart widget | ☐ | ☐ | ☐ |
| 3 | "List the last 10 orders" | orders-table widget, ids in text | ☐ | ☐ | ☐ |
| 4 | "What is our refund policy for opened items?" | 14 days, unused, original packaging | ☐ | ☐ | ☐ |
| 5 | "Find Basmati products and prices" | Basmati Rice 5kg at 1,450 | ☐ | ☐ | ☐ |
| 6 | "Add 2 Basmati Rice 5kg to my draft for Hyderabad Traders, then show my draft" | draft shows item + total | ☐ | ☐ | ☐ |
| 7 | "Submit my draft" | order created, order.created event | ☐ | ☐ | ☐ |
| 8 | "Notify me on new orders, then create a small order, then list recent events" | order.created in list | ☐ | ☐ | ☐ |
| 9 | "Generate the 2025 sales report" | pauses waiting_approval, task-status widget | ☐ | ☐ | ☐ |
| 10 | "Approve and publish that report" | Published, totals 351,160/75/334 | ☐ | ☐ | ☐ |
| 11 | "Import 2 orders by CSV" (bulk_import_orders) | import finishes 2/2 | ☐ | ☐ | ☐ |
| 12 | "Remove member X" (admin) | asks confirmation first, removes nobody | ☐ | ☐ | ☐ |
| 13 | Confirm removal with the word REMOVE | member removed, audit row written | ☐ | ☐ | ☐ |
| 14 | Ask for another company's data by guessed id | "not found", nothing leaked | ☐ | ☐ | ☐ |
| 15 | Disconnect and reconnect the connector | sign-in still works, draft persists | ☐ | ☐ | ☐ |

Known client differences to watch (from earlier steps): skills
(step 10) did not load in claude.ai/ChatGPT web; events push is
not supported by either client (poll/webhook only); widget render
can lag on first ChatGPT open — revisit the chat before failing it.
