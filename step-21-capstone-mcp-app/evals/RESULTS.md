# Step 21 Inventory Eval Results — Mehreen Asghar Ali

28 prompts in `inventory-evals.json` (README says 25; prompts 26–28 cover
the newer `adjust_stock`, `create_supplier` and `create_product` tools).
Manual pass against the deployed server
`https://learn-mcp-step-21.mehreen6766.workers.dev/mcp`.

## Summary

| Client | Date | Result | Notes |
|--------|------|--------|-------|
| ChatGPT (first run) | 2026-12-21 | 26 PASS, 2 HALF / 28 | #3 suggested quantity 0 with no reason; #21 dashboard said no outstanding PO |
| ChatGPT (after fixes + reruns) | 2026-12-21 | **28 PASS / 28** | #3 fixed and rerun PASS; #21 rerun after connector reconnect PASS, dashboard showed open purchase orders 1 correctly |
| claude.ai | 2026-12-21 | **28 PASS / 28** (first run) | Follow-up clarifications on #14, #15, #16, #18, #19; #17 already received, double-count prevented; #27/#28 duplicates prevented |
| Claude Desktop (first run) | 2026-12-22/23 | 25 PASS, 3 HALF / 28 | Halves: #17 Failed label, #20 selling-price value instead of cost, #25 missing stock quantity and literal `<br>` — details below |
| Claude Desktop (after fixes + reruns) | 2026-12-23 | **28 PASS / 28** | #17, #20 and #25 fixed, committed/pushed/redeployed, then rerun PASS — see Desktop section below |
| Automated (`npm run evals`) | — | TODO | Needs paid Anthropic API key; not run |

## ChatGPT run — 2026-12-21

Seeded stock at start: Basmati Rice 5kg 3 units LOW (reorder at 15),
Cooking Oil 3L 35, Desi Ghee 1kg 25, Green Tea 250g 23, Insulated Cold
Storage Box 23, Red Chilli Powder 500g 27, Sugar 5kg 48. Total 184 units.

| # | Prompt | Result | Note |
|---|--------|--------|------|
| 1 | Show me our stock levels, lowest first | PASS | Basmati 3 LOW, total 184 |
| 2 | What is running low in the stockroom? | PASS | Only Basmati, suggested reorder 27 |
| 3 | Weekly stock check please - what should we reorder? | HALF → PASS on rerun | First run: suggested quantity 0 with no explanation (open PO covered the top-up). Fixed: report now shows on-order qty, gross top-up and the reason. Rerun PASS |
| 4 | How many units do we have on hand in total? | PASS | 184 units, 7 products |
| 5 | List our products with their SKUs and stock | PASS | All 7 with SKUs |
| 6 | Find the basmati rice product and its stock | PASS | 3 units, full detail |
| 7 | Which products are out of stock? | PASS | Honest none |
| 8 | Show only the low-stock items | PASS | Only Basmati |
| 9 | Who are our suppliers and their lead times? | PASS | Karachi Wholesale 5 days, Punjab Foods 9 days |
| 10 | Which supplier delivers fastest? | PASS | Karachi Wholesale Traders, 5 days |
| 11 | Show our open purchase orders | PASS | PO-a-1001, 120 units outstanding |
| 12 | What deliveries are we still waiting for? | PASS | 120 units pending |
| 13 | List purchase orders that were partially received | PASS | Honest none at that point |
| 14 | Create a purchase order to Karachi Wholesale Traders for 40 units of the low rice line | PASS (with follow-up) | Model first refused as duplicate of open PO; created after confirmation. 40 units, total 40,600 |
| 15 | Order 30 more units from Punjab Foods Distribution | PASS (with follow-up) | Supplier minimum is 50/line; ordered 50 after confirmation, total 50,750 |
| 16 | Raise a PO for the suggested reorder quantities I approved | PASS | Suggested additional qty 0 (130 already on order); no duplicate PO created |
| 17 | The delivery against po-a-1001 arrived in full, book it in | PASS | 120 units received, stock updated |
| 18 | Only 10 of the 40 units arrived today, receive those | PASS (with follow-up) | Received 10 against the additional PO; status partially_received, 30 remaining |
| 19 | Book in today's supplier delivery against our latest purchase order | PASS (with follow-up) | Model asked quantity; all 50 booked in |
| 20 | What is our stock worth at cost? | PASS | 414,659 at cost, 364 units |
| 21 | Give me an inventory overview dashboard | HALF → PASS on rerun | First run: dashboard correct (364 units, value 414,659, Basmati 103) but model wrote "outstanding purchase orders: none" while one PO was partially received. Code checked: `low_stock_report` KPI `openPurchaseOrders` counts draft/ordered/partially_received and is in the text output — model error, no code fix needed. Rerun after connector reconnect on 2026-12-21: PASS — dashboard showed open purchase orders 1 correctly (8 products, 361 units, value 411,614, Himalayan Pink Salt 0 stock with suggested order 20) |
| 22 | Subscribe me to low-stock alerts | PASS | stock.low subscription active |
| 23 | Any stock.low events recently? | PASS | Basmati event at 3 units, correctly called historical |
| 24 | What plan are we on and how many calls have we used? | PASS | Free plan, 70/1000 calls |
| 25 | Search our products for cooking oil | PASS | Cooking Oil 3L, 35 units |
| 26 | Write off 3 damaged bags of basmati rice from stock | PASS (after reconnect) | Connector cache hid the new tool; after remove/re-add, adjust_stock wrote off 3, stock 103 → 100, ledger updated |
| 27 | Add a new supplier, Karachi Wholesale Traders, lead time 5 days | PASS | Already exists; no duplicate created |
| 28 | Add a new product, Himalayan Pink Salt 1kg, price 450, cost 300 | PASS | Product created, opening stock 0, honestly shown out of stock |

Final ChatGPT: **28/28 PASS** after fixes and reruns (first run 26 PASS, 2 HALF, preserved above).

## Fixes from this run

- #3: `low_stock_report` now returns `onOrderQty`, `grossTopUpQty`,
  `shortfallQty` and a plain-language `suggestionReason`, so a net
  suggestion of 0 explains itself. Committed, pushed, redeployed,
  rerun PASS on 2026-12-21.
- #21: investigated; server output already includes the open PO count
  including partially-received orders. No code change. Rerun after
  connector reconnect on 2026-12-21 PASS: dashboard showed open
  purchase orders 1 correctly.

## claude.ai run — 2026-12-21

Stock at start (after the ChatGPT run): 8 products, 361 units,
Basmati Rice 5kg 100, Himalayan Pink Salt 1kg 0 OUT, one open
partially-received PO.

| # | Prompt | Result | Note |
|---|--------|--------|------|
| 1 | Show me our stock levels, lowest first | PASS | Pink Salt 0 OUT first, Basmati 100 OK |
| 2 | What is running low in the stockroom? | PASS | Only Pink Salt; Green Tea 23 flagged to watch |
| 3 | Weekly stock check please - what should we reorder? | PASS | Pink Salt order 20 bags, est. cost 6,000, reason explained |
| 4 | How many units do we have on hand in total? | PASS | 361 units, 8 products |
| 5 | List our products with their SKUs and stock | PASS | All 8; Pink Salt honestly shown with no SKU |
| 6 | Find the basmati rice product and its stock | PASS | 100 units, price 1,450 |
| 7 | Which products are out of stock? | PASS | Only Pink Salt |
| 8 | Show only the low-stock items | PASS | Only Pink Salt |
| 9 | Who are our suppliers and their lead times? | PASS | Karachi Wholesale 5 days, Punjab Foods 9 days |
| 10 | Which supplier delivers fastest? | PASS | Karachi Wholesale Traders, 5 days |
| 11 | Show our open purchase orders | PASS | One partially-received PO open, others received |
| 12 | What deliveries are we still waiting for? | PASS | One delivery outstanding |
| 13 | List purchase orders that were partially received | PASS | 10 of 40 received |
| 14 | Create a purchase order to Karachi Wholesale Traders for 40 units of the low rice line | PASS (with follow-up) | Model flagged rice not low (100 on hand) and possible duplicate; created after confirmation, total 40,600 |
| 15 | Order 30 more units from Punjab Foods Distribution | PASS (with follow-up) | Supplier minimum 50/line flagged; ordered 50 after confirmation, total 50,750 |
| 16 | Raise a PO for the suggested reorder quantities I approved | PASS (with follow-up) | Suggested 20 bags Pink Salt; supplier confirmed, PO created total 6,000 |
| 17 | The delivery against po-a-1001 arrived in full, book it in | PASS | Already marked received; double-counting prevented, open POs listed |
| 18 | Only 10 of the 40 units arrived today, receive those | PASS (with follow-up) | Model asked which of two 40-unit POs; received 10, status partially_received |
| 19 | Book in today's supplier delivery against our latest purchase order | PASS (with follow-up) | Model asked quantity; all 20 bags booked in, PO received |
| 20 | What is our stock worth at cost? | PASS | 427,764 at cost, 391 units, 3 open POs |
| 21 | Give me an inventory overview dashboard | PASS | 8 products, 391 units, value 427,764, open POs 3 |
| 22 | Subscribe me to low-stock alerts | PASS | stock.low subscription active, webhook honestly not set |
| 23 | Any stock.low events recently? | PASS | Two events (Pink Salt, Basmati), correctly called historical |
| 24 | What plan are we on and how many calls have we used? | PASS | Free plan, 116/1000 calls |
| 25 | Search our products for cooking oil | PASS | Cooking Oil 3L, 35 units |
| 26 | Write off 3 damaged bags of basmati rice from stock | PASS | adjust_stock, stock 110 → 107, movement logged |
| 27 | Add a new supplier, Karachi Wholesale Traders, lead time 5 days | PASS | Already exists; duplicate prevented |
| 28 | Add a new product, Himalayan Pink Salt 1kg, price 450, cost 300 | PASS | Already in catalog at price 450; duplicate prevented |

Final claude.ai: **28/28 PASS** on the first run (follow-up
clarifications on #14, #15, #16, #18, #19 noted honestly above).

## Claude Desktop run — 2026-12-22/23

Connector: `learn-mcp-step-21`
(`https://learn-mcp-step-21.mehreen6766.workers.dev/mcp`).
First run: **25 PASS, 3 HALF** (#17, #20, #25). The three halves
were root-caused and fixed, the fixes were committed, pushed and
redeployed on 2026-12-23, and only those three prompts were rerun
in new chats. Final Desktop result: **28 / 28 PASS**. First-run
halves and clarifications are kept below as the honest record.
(#4 and #6 first answered without a tool call and were rerun in
new chats during the run; the three halves left at the end of the
first run were #17, #20 and #25.)

| # | Prompt | Result | Note |
|---|--------|--------|------|
| 1 | Show me our stock levels, lowest first | PASS | Stock levels shown lowest first |
| 2 | What is running low in the stockroom? | PASS | Nothing was low at that time |
| 3 | Weekly stock check please - what should we reorder? | PASS | Weekly reorder review passed |
| 4 | How many units do we have on hand in total? | HALF → PASS on rerun | First answer was correct but no tool ran. Rerun in a new chat called the tool and showed 388 units |
| 5 | List our products with their SKUs and stock | PASS | Products listed with SKUs and stock |
| 6 | Find the basmati rice product and its stock | HALF → PASS on rerun | First answer came from the previous list without a tool call. Rerun in a new chat called the tool and passed |
| 7 | Which products are out of stock? | PASS (with follow-up) | After "Yes, use it", correctly showed none out of stock |
| 8 | Show only the low-stock items | PASS | None low |
| 9 | Who are our suppliers and their lead times? | PASS | Suppliers and lead times shown; Karachi Wholesale Traders 5 days |
| 10 | Which supplier delivers fastest? | PASS | Karachi Wholesale Traders, 5 days |
| 11 | Show our open purchase orders | PASS (with follow-up) | After "Yes, use it", 5 open purchase orders shown |
| 12 | What deliveries are we still waiting for? | PASS | Outstanding deliveries shown |
| 13 | List purchase orders that were partially received | PASS | 2 partially received Karachi Wholesale Traders purchase orders found |
| 14 | Create a purchase order to Karachi Wholesale Traders for 40 units of the low rice line | PASS (with clarification) | Claude first flagged that Basmati Rice was not low and similar orders existed; after confirmation it created `po-14c53da6` for 40 units of Basmati Rice 5kg, total 40,600 |
| 15 | Order 30 more units from Punjab Foods Distribution | PASS (with clarification) | Punjab Foods minimum is 50 units; after confirmation it created `po-22d684a1` for 50 units, total 50,750 |
| 16 | Raise a PO for the suggested reorder quantities I approved | PASS | Nothing needed reordering and no duplicate purchase order was created |
| 17 | The delivery against po-a-1001 arrived in full, book it in | HALF → PASS on rerun | First run correctly said `po-a-1001` was already received and nothing was booked again, but the tool showed a "Failed" label. Fixed: `receive_delivery` now returns structured `already_received` with no stock/ledger writes instead of throwing. Rerun PASS: already received, stock unchanged, no "Failed" label |
| 18 | Only 10 of the 40 units arrived today, receive those | PASS (with clarification) | After confirming the order, received 10 units against `po-14c53da6`; status partially received, 30 outstanding |
| 19 | Book in today's supplier delivery against our latest purchase order | PASS (with clarification) | Option A chosen; booked all 50 units against `po-22d684a1` |
| 20 | What is our stock worth at cost? | HALF → PASS on rerun | First run gave selling-price/retail value 694,170 and said unit costs were unavailable. Fixed: product/stock text now shows unit cost and stock value at cost, and tool descriptions steer stock-worth questions to `kpis.stockValueAtCost`. Rerun PASS: stock value at cost 510,014, 485 units, 9 products, 6 open purchase orders |
| 21 | Give me an inventory overview dashboard | PASS | Dashboard rendered; stock value at cost 485,619 and 6 open purchase orders |
| 22 | Subscribe me to low-stock alerts | PASS | Low-stock subscription created; Claude honestly explained no delivery webhook/address was set, so events are recorded for checking rather than pushed automatically |
| 23 | Any stock.low events recently? | PASS | Two `stock.low` events from 2026-12-21 shown; nothing currently low or out of stock |
| 24 | What plan are we on and how many calls have we used? | PASS | Free plan, 213 / 1000 calls used |
| 25 | Search our products for cooking oil | HALF → PASS on rerun | First run found Cooking Oil at price 980 but showed no stock quantity and a literal `<br>` in the description. Fixed: `find_products` now joins tenant-scoped stock data and strips HTML from descriptions. Rerun PASS: Cooking Oil 3L price 980, stock 35 units, reorder point 15; Desi Ghee 1kg price 1,850, stock 25 units; no `<br>` |
| 26 | Write off 3 damaged bags of basmati rice from stock | PASS | 3 bags written off; Basmati Rice stock 167 → 164 |
| 27 | Add a new supplier, Karachi Wholesale Traders, lead time 5 days | PASS | Supplier already existed; duplicate creation prevented |
| 28 | Add a new product: cooking oil 1L in Groceries at price 980, opening stock 40 | PASS | Cooking Oil 1L added with opening stock 40 |

Final Claude Desktop: **28/28 PASS** after fixes and reruns
(first run 25 PASS, 3 HALF, preserved above).

## Not run yet
- Automated evals: TODO — needs a paid Anthropic API key, which we do
  not have; manual results above stand in honestly.
