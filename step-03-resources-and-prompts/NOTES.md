**Live MCP URL:** _TODO after deploying to my own Cloudflare account: `https://learn-mcp-step-03.<my-subdomain>.workers.dev/mcp`_

# Step 03 — Resources and Prompts: the other two MCP primitives

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 03](https://img.shields.io/badge/Step_03-Resources_and_Prompts-6C3483?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![KV](https://img.shields.io/badge/Workers_KV-Notes_Store-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-20%2F20_Passed-2ECC71?style=for-the-badge)

## What I built

Step 02's notes server, deployed as its own Worker `learn-mcp-step-03`,
now offers the **same notes three ways** — once per MCP primitive. The
four tools from step 02 are unchanged (`create_note`, `list_notes`,
`get_note`, `delete_note`, same schemas, annotations and recoverable
errors), the notes still live one-per-key in **Workers KV** (binding
`NOTES`, this step's own namespace), and the server is still stateless: a
fresh `McpServer` per request on the module-level `createMcpHandler`.
What is new:

- **Every note is also a resource at `note://{id}`.** One resource
  template registration (`note://{id}`) covers all notes: its list
  callback enumerates KV for `resources/list` (each resource is named
  "Note for \<account\>", `text/plain`, with kind, save time and a preview
  in the description), and its read callback answers `resources/read`
  with the note's full text as the content. Reading an id that does not
  exist throws `ResourceNotFoundError`, so the client gets a proper
  JSON-RPC protocol error — deliberately different from the tools'
  recoverable `isError` results, because resources are read by the app,
  not called by the model.
- **One prompt, `summarize_notes`.** It takes a single optional string
  argument, `tag`. When a user picks it, the server reads the actual
  notes from KV at that moment and returns one user message: summary
  instructions (group by account, surface deadlines and promises, end
  with follow-ups) plus the matching notes in full, each with its
  `note://` address, and a pointer to the `list_notes`/`get_note` tools
  for anything beyond the included text. The `tag` narrows the summary
  to notes of one kind (`call`, `meeting`, `email`, `task`, `note`) or
  about accounts whose name contains it. With no notes saved — or no
  notes matching the tag — the prompt returns a graceful message that
  says so and tells the model never to invent notes.
- **A list-changed notification on create and delete.** Both tools call
  the handler's notify control (`handler.notify.resourcesChanged()`)
  after writing to KV, publishing `notifications/resources/list_changed`
  to any client holding an open `subscriptions/listen` stream (details
  and a watched-it-arrive experiment below).

## The three primitives — who chooses each

| Primitive | Who chooses it | On this server | Why it is that primitive |
|---|---|---|---|
| **Tool** | The **model**, from names/descriptions/schemas | `create_note`, `list_notes`, `get_note`, `delete_note` | Actions and lookups the model must decide on mid-conversation, some with side effects (saving, deleting) |
| **Resource** | The **app or the user**, who attaches it on purpose | One resource per note at `note://{id}` | A specific note is reference data a rep wants *in* the chat — the user, not the model, should decide it is there |
| **Prompt** | The **user**, picking it from a menu | `summarize_notes` (optional `tag`) | A repeated, ready-made request ("summarize my notes") that nobody should have to retype each week |

## Tool, resource or prompt? (reviewing the whole server)

- **Saving and deleting notes stay tools.** They change data, need
  parameters the model fills in, and delete needs the `destructiveHint`
  annotation so the host can ask first. A resource cannot write, and a
  prompt does no work at all.
- **Reading one note exists twice, on purpose.** `get_note` (tool) is
  for the model: a rep says "read that Karachi Foods note" and the model
  fetches it. The `note://{id}` resource is for the user: a rep attaches
  the exact note to a chat before asking about it, so the note is in
  context even if the model would not have fetched it. Same data, two
  choosers — that is the point of this step, not duplication to remove.
- **`list_notes` (tool) vs `resources/list`.** The tool returns previews
  sized for a model's context and can filter by account; the resource
  list is the app's catalogue for the attach picker. Both read the same
  KV metadata in one `list` call (the helper is shared in the code).
- **The summary is a prompt, not a tool**, because nothing happens on
  the server when it runs: it only prepares a message. Making it a tool
  would mean the model decides when to summarize; Stockroom's managers
  want to decide that themselves, from the menu.
- **Nothing needs to move.** The one overlap (tool read vs resource
  read) is the lesson of the step. If a client never shows resources,
  the tools still cover every task — resources are an addition, not a
  dependency.

## Telling clients when the list changes

`create_note` and `delete_note` call
`handler.notify.resourcesChanged()` after the KV write. That publishes
a `resources/list_changed` notification **only to clients with an open
`subscriptions/listen` stream on this handler**. I watched it arrive
locally with two terminals (the modern protocol envelope and headers are
required — a plain 2025-era request is served by the legacy fallback and
has no listen method):

Terminal 1 — hold the listen stream open:

```bash
curl -s -N -X POST http://localhost:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: subscriptions/listen" \
  -d '{"jsonrpc":"2.0","id":99,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl-watch","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

Terminal 2 — create a note while it is open (any client works; I used
the MCP Inspector CLI):

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp \
  --method tools/call --tool-name create_note \
  --tool-arg account="Multan Crafts" --tool-arg text="Test note" --tool-arg kind=task
```

Terminal 1 first printed `notifications/subscriptions/acknowledged`,
and the moment the note was created it printed
`notifications/resources/list_changed`. **Why only same-handler
clients hear it:** the handler's event bus is an in-memory bus inside
one Worker isolate, and the listen stream and the tool call must both
be served by that isolate for the event to cross. Another isolate (or
a client that connects later) hears nothing. **Why that is fine for
this step:** the notification is only a hint to re-list — it carries no
data — and KV is the source of truth, so any client that re-runs
`resources/list` at any time gets the current list. Nothing is lost
when a notification is missed; it only saves a refresh when it lands.

## Why prompts are rarely used today — and what a skill does better

Prompts are still in the MCP spec and are not deprecated, but few
servers offer them and client support is patchy: a prompt only helps
inside the one client that surfaces it, and the user has to know it
exists and pick it by hand. A **skill served over MCP** (step 10) is
the modern way to ship the same reusable know-how, and it differs in
three ways: **who picks it** — the model loads a skill itself when the
task matches, instead of the user hunting through a menu; **when it
loads** — on demand, mid-task, not only at the start of a chat; and
**reach** — the skill travels with the server (as `skill://`
resources), so every client connected to the server can use the same
procedure. I kept this step's prompt small for exactly that reason:
`summarize_notes` teaches the primitive, and step 10 shows the
successor.

## How Claude and ChatGPT show resources and prompts today

Support varies by client and is still moving, so the rule in this
bootcamp is: tools are the surface every client shows; resources and
prompts depend on the client. In claude.ai, a custom connector's tools
work in chat, and whether its resources appear in the attach picker and
its prompts in the menu depends on the client's current support — if a
note cannot be attached or the prompt does not appear, that is a client
display limit, not a server failure. ChatGPT (custom MCP server) is
likewise tool-first today. The **MCP Inspector** shows all three
primitives directly (`resources/list`, `resources/read`,
`prompts/list`, `prompts/get`), so it is the reliable check — and the
screenshots for this step — whenever a client does not surface
resources or prompts yet. Everything below was verified that way.

## Files in this step

- `src/index.ts` — the whole server: step 02's schemas, KV helpers and
  four tools (unchanged behaviour), plus the `note://{id}` resource
  template, the `summarize_notes` prompt, and the list-changed notify
  calls on create/delete.
- `test/index.test.ts` — Vitest integration tests in the Workers
  runtime, calling the real `/mcp` endpoint against local (Miniflare)
  KV: all of step 02's tool tests plus resources and prompt tests.
- `wrangler.jsonc` — this step's own Worker `learn-mcp-step-03`,
  `compatibility_date: "2026-12-03"`, and the `NOTES` KV binding (with
  a placeholder namespace id to replace before deploying — see below).
- `package.json` / `package-lock.json` — pinned versions, same stack as
  steps 01–02: `agents` 0.34.1 with `@modelcontextprotocol/server`
  **2.4.0** (SDK v2, never the v1 `@modelcontextprotocol/sdk`),
  `zod` 4.6.7, TypeScript 7.0.2, Wrangler 4.170.0, Vitest 5.1.2 with
  `@cloudflare/vitest-plugin` 1.10.2.
- `tsconfig.json`, `vitest.config.ts`, `worker-configuration.d.ts` —
  strict type-checking only (`noEmit`); the vitest plugin wiring; the
  generated Worker types (regenerated by `wrangler types`, never
  hand-edited).
- `.dev.vars.example` — placeholder only; this step needs no secrets.

Step 02's bad-design teaching files (`src/bad-design.ts`,
`COMPARISON.md`) were **not** copied: they belong to step 02's lesson,
and this step's folder stays focused on its own subject.

## How to run, test and deploy

```bash
cd step-03-resources-and-prompts
npm install
npm run dev        # local Worker on http://localhost:8787, MCP at /mcp
npm test           # Vitest suite in the Workers runtime (20 tests)
npm run typecheck  # wrangler types && tsc
npm run deploy     # wrangler deploy — after the KV step below
```

Verified locally on 2026-12-03 (before deployment):

- `npm run typecheck` — passes (exit 0); the generated types include
  `NOTES: KVNamespace`.
- `npm test` — **20 of 20 tests pass**. Step 02's ten tool tests all
  still pass (exact tool list, annotations, create/list/get/delete,
  recoverable missing-id errors, schema rejections), plus ten new ones:
  prompts/get on an empty store returns the graceful "nothing to
  summarize" message and resources/list is empty; resources/list
  returns a created note as a `note://` resource with name and
  `text/plain`; resources/templates/list exposes exactly `note://{id}`;
  resources/read returns the note's full text; resources/read of an
  unknown id returns a JSON-RPC protocol error naming the id; a deleted
  note disappears from resources/list and resources/read; prompts/list
  offers `summarize_notes` with the optional `tag` argument;
  prompts/get builds the message from the actual saved notes (untagged
  and account-tagged); a kind tag (`call`) includes only matching
  notes; and a tag matching nothing answers gracefully.
- `wrangler dev` smoke test with the **MCP Inspector CLI** against
  `http://localhost:8787/mcp` (local KV): `tools/list` returned the
  four tools; `create_note` for Karachi Foods ("Called Ali, wants a
  price list on Friday", kind `call`) returned id
  `5c417573-8562-437b-afa9-699945694ceb`; `resources/list` returned
  that note as `note://5c417573-8562-437b-afa9-699945694ceb` ("Note for
  Karachi Foods", `text/plain`); `resources/templates/list` returned
  the `note://{id}` template; `resources/read` of that URI returned
  the full text; `resources/read` of `note://no-such-note-id` returned
  the not-found protocol error; `prompts/list` returned
  `summarize_notes` with its optional `tag`; `prompts/get` (no args and
  with `tag=Karachi`) returned the summary request containing the real
  note and its `note://` address.
- The list-changed notification was watched arriving on an open
  `subscriptions/listen` stream (the two-terminal experiment above):
  acknowledged first, then `notifications/resources/list_changed` the
  moment a note was created from the other terminal.

## ⚠️ Deploy reminders for this step (per-step, same routine as step 02)

1. **Create this step's own KV namespace** — never reuse step 02's, so
   both steps' notes stay separate while they are graded:

   ```bash
   npx wrangler kv namespace create learn-mcp-step-03-notes
   ```

   Paste the printed `id` into `wrangler.jsonc` in place of
   `TODO_REPLACE_WITH_YOUR_KV_NAMESPACE_ID`.
2. `npx wrangler login` (my own Cloudflare account, if needed), then
   `npm run deploy`. Replace the TODO at the top of this file with the
   live URL: `https://learn-mcp-step-03.<my-subdomain>.workers.dev/mcp`.
3. **Rotate the single Claude connector slot.** My Claude free plan
   allows only **one** custom connector, and step 02's server holds
   the slot. For this step's screenshots: remove the step 02 connector
   in claude.ai (Settings → Plugins), add this step's server as
   "Learn MCP Step 03" with the live `/mcp` URL, test it (attach a
   note as a resource if the picker shows it, run the
   `summarize_notes` prompt if the menu shows it — otherwise use the
   MCP Inspector against the live URL and screenshot that), then
   restore the step 02 connector afterwards if I want it back. Each
   step's evidence lives in its own folder and tag, so rotating the
   slot loses nothing.
4. Save screenshots as `claude.png` and `chatgpt.png` in this folder,
   showing a note attached as a resource and the prompt being run (in
   Claude and ChatGPT, or the MCP Inspector where a client does not
   surface them).
5. Review, commit and tag `step-03-done` myself in GitHub Desktop.

**Update — 9 Dec 2026:** All of the above is done: the server is deployed,
the live URL is at the top of this file, and the step is committed and
tagged `step-03-done`. Client tests: Claude ✔ (screenshot `claude.png` in
this folder, resources and the `summarize_notes` prompt verified there
and in the MCP Inspector) and **ChatGPT ✔ for tools** — the server was
added as a custom MCP server in ChatGPT (Plugins → Add custom MCP
server, no authentication); a note titled "ChatGPT test 3" was created
through it and the notes list returned it (3 notes found). Screenshot
saved as `chatgpt.png` in this folder. As the section above explains,
ChatGPT is tool-first today, so this step's resources and prompts were
verified in Claude and the MCP Inspector rather than in ChatGPT.

## Roman Urdu me samjhaya gaya (judges ko explain karne ke liye)

- **Ye hai kya?** Step 02 ke notes ab **teen tareeqon** se milte hain.
  Tools pehle se thay; ab har note ek **resource** bhi hai
  (`note://{id}` address par), aur ek **prompt** bhi hai
  (`summarize_notes`) jo ek click me notes ka summary mangwa deta hai.
- **Teeno me farq kya hai — kon faisla karta hai?** Tool **model**
  chunta hai (baat cheet ke doran khud faisla karke). Resource **user
  ya app** chunta hai — rep kisi khaas note ko chat ke sath attach kar
  deta hai taake wo lazmi context me ho. Prompt **user** menu se chunta
  hai — tayyar-shuda request, har hafte dobara type nahi karni parti.
- **Resource aur get_note tool dono note parhte hain, do kyun?** Chooser
  alag hai: tool model ke liye hai jab user bole "wo note parho";
  resource user ke liye hai jab wo khud note attach kare. Data ek hi
  hai, KV me, dono wahi se parhte hain.
- **Prompt asal me karta kya hai?** Kuch bhi nahi chalata — sirf ek
  tayyar message banata hai: summary ki hidayat + asal notes (usi waqt
  KV se parh kar, taake purani baat na ho). Kaam model karta hai,
  prompt sirf sahi sawal poora likh kar deta hai.
- **Notification kya hai?** Note bane ya mite to server
  `resources/list_changed` ki khabar un clients ko bhejta hai jinho ne
  `subscriptions/listen` wali stream kholi ho. Khabar sirf ishara hai —
  asal such hamesha KV me hai, is liye khabar na bhi mile to
  `resources/list` dobara mangne se sahi list mil jati hai.

## What I learned / What confused me

<!-- DRAFT reflection lines — rewrite in your own words before tagging. -->
- What I learned (DRAFT): the three primitives are one feature seen by
  three different choosers — the model picks tools, the user or app
  picks resources, and the user picks prompts — so the design question
  is never "tool or nothing" but "who should decide this, and when".
- What was hard and how I got past it (DRAFT): the list-changed
  notification only reaching clients on the same handler confused me
  until I watched it arrive with the two-curl experiment and saw the
  modern envelope the listen stream needs; then the in-memory bus
  inside one Worker isolate made the limit obvious — and harmless,
  because KV stays the source of truth.
- What I will learn next on my own (DRAFT): how step 10 serves skills
  over MCP (`skill://` resources) and trying the same summary as a
  skill, to feel the difference between a prompt the user picks and a
  skill the model loads when it needs it.
