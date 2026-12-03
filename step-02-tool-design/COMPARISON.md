# Step 02 — Bad design vs good design

Step 02 asks for a deliberately badly designed version of a tool next to the
well-designed one, and a short explanation of why the good version gets called
correctly more often.

- **The bad version:** `src/bad-design.ts` — one tool called `notes`, kept in
  this folder as a teaching artifact. It is **never registered** on the live
  server, so it can do no harm there.
- **The good version:** the four tools in `src/index.ts` — `create_note`,
  `list_notes`, `get_note`, `delete_note`, stored in Workers KV.

## Side by side

| Design choice | Bad: `notes` (one tool) | Good: the four notes tools |
| --- | --- | --- |
| **Name** | `notes` — a noun. A user saying "delete that note" gives the client's tool search nothing to match. | Verb-first names users would say: `create_note`, `list_notes`, `get_note`, `delete_note`. |
| **Description** | "Does notes." — no when, no why, no example. | Each starts with what it does and when to use it, with an example in the rep's own words ("called Ali at Karachi Foods, wants a price list on Friday"), and says what to use *instead* for neighbouring jobs. |
| **Granularity** | One tool, four jobs, switched by a free-text `mode`. | One tool per job. The model picks a tool, not a mode inside a tool. |
| **Input schema** | Everything optional, `mode` is any string: "crate", "Create" and "make" all fail differently, and an empty call silently does nothing. | Required fields, trimmed, length-limited; the note kind is an **enum** (`call`, `meeting`, `email`, `task`, `note`). Bad input fails early, before any storage is touched. |
| **Output** | One prose string ("ok 3"). No id a UI or the model can reliably use, so a created note can never be found again. | Structured content (the full note with `id`, `account`, `kind`, timestamps) **plus** a short text summary for the human. |
| **Annotations** | None. The host cannot tell the tool deletes data, so it cannot ask for confirmation first. | Reads are `readOnlyHint: true`; `delete_note` is `destructiveHint: true`, so Claude and ChatGPT can ask before anything is destroyed. |
| **Storage** | A `Map` in the Worker's memory: visible to one copy only, gone when that copy is recycled. | Workers KV (binding `NOTES`): every copy of the Worker reads the same notes, across requests and regions. |
| **Errors** | Throws a bare `not found` — no id, no next step. The model can only apologise. | Recoverable tool errors (`isError`) that name the missing id and say exactly what to do next: call `list_notes`, pick the right id, try again. |

## Why the good version gets called correctly more often

The model never reads the server's code. Everything it knows about a tool is
its **name, description and schema** — those three things *are* the interface.

- When a rep says "note that I called Ali…", the words *note* and *called*
  match `create_note`'s name and its description's example, so the right tool
  is found and chosen. The bad tool's name matches almost any request equally
  weakly, and its description gives the model no reason to prefer it — or to
  avoid it for the wrong job.
- When the model does choose the good `create_note`, the schema makes the
  correct call the easy call: `account` and `text` are required, the kind is
  a short list to pick from, and limits are stated. With the bad tool the
  model must invent a `mode` string, and every invention is a new way to fail.
- After the call, the good tool hands back the note's `id` in structured
  content, so the follow-up requests a user naturally makes — "now read it
  back", "delete it" — can actually be served. The bad tool's "ok 3" strands
  the conversation.
- And when something does go wrong, the good tools' errors tell the model how
  to recover, so one mistyped id becomes a corrected second call instead of a
  dead end in front of the customer.

That is the whole lesson of this step: **a server is only as good as the
model's ability to use it**, and that ability is decided by names,
descriptions, schemas, annotations and errors — not by the code underneath.
