# CLIENT.md — Stockroom Inventory: client validation

**Author:** Mehreen Asghar Ali · **Product:** Stockroom Inventory
(`learn-mcp-step-21`)

> ⚠️ **Honest status: TODO — no real client interview has happened
> yet.** This file is the template + proposal draft ready for that
> conversation. Nothing below is presented as a real client's words:
> the discovery section lists the questions to ask and the
> assumptions to check, the demo-feedback section is empty until a
> demo happens, and the acceptance tests are written as the tests I
> will ask the client to confirm in their own words. I will not
> fabricate a client, a quote, or a passed test.

## Who this is for (target, to validate)

A small distributor or retailer (roughly 3–30 staff) that today
tracks stock in a spreadsheet, a register, or someone's memory, and
reorders when a shelf looks empty. The buyer is the owner/manager;
the daily users are stockroom/shop staff who already use Claude or
ChatGPT. **TODO:** replace this paragraph with the real business
(name, size, city) after the interview, with their permission.

## Discovery interview — TODO (30 minutes, not yet done)

Questions I will ask, and what each answer decides:

1. How do you track stock today — spreadsheet, register, software,
   memory? Who updates it, and how often is it wrong?
   *(Decides: import path and how much data entry the app must save.)*
2. How do you decide to reorder, and who approves spending?
   *(Decides: reorder points, and whether PO approval must be
   manager-only — currently any member can create a PO.)*
3. Who are your suppliers, what are their lead times and payment
   terms, and how do orders reach them today (phone, WhatsApp,
   email)? *(Decides: supplier fields; v1 records the PO, it does
   not send it — is that acceptable?)*
4. What happens when a delivery is short or wrong?
   *(Decides: partial-receipt flow — already supported — and
   whether discrepancy notes are needed.)*
5. What does a stock-out cost you in a month? What does overstock
   tie up? *(Decides: the price conversation, in their numbers.)*
6. Which AI app do staff already use — Claude, ChatGPT, neither?
   Who should see cost prices, and who should not?
   *(Decides: client testing priority and role split.)*
7. How many products and suppliers, roughly? One location or many?
   *(Decides: plan tier; multi-location is out of scope for v1.)*

**Assumptions to check (mine, not the client's):** staff will ask
in chat rather than open another dashboard; reorder points per
product are enough (no forecasting in v1); recording a PO inside
the app plus the existing phone/WhatsApp to the supplier is an
acceptable first version.

Discovery notes: _TODO — write the real answers here, dated._

## One-page proposal (draft to take into the interview)

**Problem.** Stock lives in a spreadsheet/memory, reorders happen
late, and nobody can answer "what is low, what is on order, what is
it worth?" without counting shelves.

**What you get — Stockroom Inventory inside Claude/ChatGPT:**
ask in plain language and the right screen appears in the chat.

- Products, SKUs, stock on hand and reorder points
  (`list_products`, `get_stock_levels` + stock-table widget).
- Suppliers with lead times and terms (`list_suppliers`).
- Purchase orders with lines, costs and expected dates
  (`create_purchase_order`, `list_purchase_orders` + PO card).
- Deliveries booked against POs, partial deliveries included;
  stock and an append-only movement ledger update together
  (`receive_delivery`).
- Low-stock report + KPI dashboard with suggested reorder
  quantities and estimated costs (`low_stock_report`).
- `stock.low` alerts (subscribe in chat; webhook optional) and a
  `weekly-reorder-review` skill that prepares the weekly reorder
  for a human to approve — it never orders by itself.
- Your company's data is isolated from every other company
  (sign-in per company, row-level security, cross-tenant tests).
- Plans: free / pro / team with monthly tool-call limits checked
  on every call; upgrading happens outside the chat (Stripe).

**Out of scope for v1:** sending POs to suppliers automatically,
payments/accounting, barcode scanning, multi-location stock,
sales forecasting, native mobile apps. Each is a possible paid
phase 2, priced separately.

**Price (draft, to confirm against discovery answer 5):**
setup + data import **PKR 75,000 one-time** (catalog, suppliers,
opening stock, staff sign-in, 1-hour training), then
**$19/month (Pro)** or **$49/month (Team)** per company — see
NOTES.md for the running-cost breakdown behind these numbers.
A bespoke single-client build would be invoiced instead of
self-serve billing.

**Timeline:** demo on your own product list within 3 working days
of receiving the spreadsheet; live for staff within 2 weeks.

## Demo feedback — TODO

_No demo has been given yet. Record here: date, who attended,
what they tried, what confused them, what they asked for, verbatim
where possible. Do not backfill from imagination._

## Acceptance tests — TODO (client to confirm wording, then pass/fail)

Draft tests I will ask the client to reword and then run with me.
Each stays **NOT RUN** until they actually try it:

1. [ ] NOT RUN — "Show me what is low" lists every product at or
   below its reorder point, and the counts match a shelf check.
2. [ ] NOT RUN — Creating a purchase order to a real supplier
   shows the correct lines, costs and total before anything is
   sent anywhere.
3. [ ] NOT RUN — Booking a partial delivery updates stock by
   exactly what arrived and leaves the rest outstanding.
4. [ ] NOT RUN — A second company/user cannot see our products,
   suppliers, prices or purchase orders.
5. [ ] NOT RUN — The weekly reorder review proposes quantities
   and costs, and no purchase order exists until I approve it.

## What would make me change the product

Written before the interview so the answers can actually move me:
if approval must be manager-only, that becomes the first paid
change; if staff won't use chat, the widget screens need a
standalone page (different product); if multi-location is
essential, v1 is the wrong scope and I will say so rather than
sell it anyway.
