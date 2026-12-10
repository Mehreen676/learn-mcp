**Live MCP URL:** _TODO after deploying to my own Cloudflare account: `https://learn-mcp-step-02.<my-subdomain>.workers.dev/mcp`_

# Step 02 — Designing Good Tools: a notes toolset in Workers KV

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 02](https://img.shields.io/badge/Step_02-Designing_Good_Tools-0984E3?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![KV](https://img.shields.io/badge/Workers_KV-Notes_Store-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-10%2F10_Passed-2ECC71?style=for-the-badge)

## What I built

Step 01's demo tools are replaced by Stockroom's first real feature: an
**account notes toolset** for its customers' sales reps ("called Ali at
Karachi Foods, wants a price list on Friday"), on the same stateless
`createMcpHandler` design, deployed as its own Worker `learn-mcp-step-02`.
The lesson of this step is that **the model never reads my code** — it picks
and calls tools from their names, descriptions and schemas alone, so tool
design *is* the interface. Four tools, one job each:

- **`create_note`** — saves a note about a customer account. Required
  `account` (1–100 chars) and `text` (1–2000 chars), plus an optional `kind`
  from an enum (`call`, `meeting`, `email`, `task`, `note`). Returns the
  stored note with its `id` and timestamps, as structured content plus a
  short text summary. Not read-only.
- **`list_notes`** — lists saved notes newest first as summaries (id,
  account, kind, preview, timestamps), with an optional `account` filter and
  a `limit` (1–50, default 20). Read-only.
- **`get_note`** — reads one note in full by its `id`. Read-only. A missing
  id returns a recoverable error (below), not a crash.
- **`delete_note`** — permanently deletes one note by `id` and confirms what
  was removed. Annotated **`destructiveHint: true`** so Claude and ChatGPT
  can ask the user before anything is destroyed.

**Where the notes live:** Cloudflare **Workers KV**, bound as `NOTES`. One
KV entry per note under the key `note:<id>`, with a small summary stored as
KV metadata so `list_notes` can answer from a single `list` call. The server
itself stays stateless — a fresh `McpServer` is built per request, exactly
as in step 01 — because Cloudflare may run many copies of the Worker, and a
note kept in one copy's memory would be invisible to the others and lost
when that copy is recycled. Tool callbacks read the binding from
`cloudflare:workers`' request-scoped `env`, so concurrent calls never mix.

**Errors that say what to do next:** `get_note` and `delete_note` for a
missing id return a tool error (`isError`) that names the id and tells the
model to call `list_notes`, pick the right id and try again — a mistyped id
becomes a corrected second call instead of a dead end. Invalid input (empty
text, a kind outside the enum) is rejected by the Zod schemas before any
storage is touched.

## Bad design vs good design (the step's comparison)

`src/bad-design.ts` holds a **deliberately badly designed** version of the
same toolset — one tool named `notes` with the description "Does notes.", a
free-text `mode` instead of separate tools, every field optional, no output
schema, no annotations, notes kept in a `Map` in the Worker's memory, and a
bare `throw new Error("not found")` for missing notes. It is **never
registered** on the live server; it exists to be read. **`COMPARISON.md`**
puts the two side by side and explains why the good version gets called
correctly more often: names are search keys, descriptions are prompts,
schemas are guardrails, structured output gives the model the `id` it needs
for the follow-up calls users naturally make, annotations let the host ask
before a delete, and recoverable errors turn mistakes into retries.

## Files in this step

- `src/index.ts` — the whole server: the Zod schemas, the KV storage
  helpers, the server factory registering the four tools, and the
  module-level handler.
- `src/bad-design.ts` — the deliberately badly designed teaching version
  (never imported by `src/index.ts`).
- `COMPARISON.md` — the bad-vs-good comparison the step asks for.
- `test/index.test.ts` — Vitest integration tests in the Workers runtime,
  calling the real `/mcp` endpoint against the local (Miniflare) KV.
- `wrangler.jsonc` — this step's own Worker `learn-mcp-step-02`,
  `compatibility_date: "2026-12-02"`, and the `NOTES` KV binding (with a
  placeholder namespace id to replace before deploying — see below).
- `package.json` / `package-lock.json` — pinned versions, same stack as
  step 01: `agents` 0.34.1 with `@modelcontextprotocol/server` **2.4.0**
  (SDK v2, never the v1 `@modelcontextprotocol/sdk`), `zod` 4.6.7,
  TypeScript 7.0.2, Wrangler 4.170.0, Vitest 5.1.2 with
  `@cloudflare/vitest-plugin` 1.10.2.
- `tsconfig.json`, `vitest.config.ts`, `worker-configuration.d.ts` — strict
  type-checking only (`noEmit`); the vitest plugin wiring; the generated
  Worker types (regenerated by `wrangler types`, never hand-edited).
- `.dev.vars.example` — placeholder only; this step needs no secrets.

## How to run, test and deploy

```bash
cd step-02-tool-design
npm install
npm run dev        # local Worker on http://localhost:8787, MCP at /mcp
npm test           # Vitest suite in the Workers runtime (10 tests)
npm run typecheck  # wrangler types && tsc
npm run deploy     # wrangler deploy — after the KV step below
```

Verified locally on 2026-12-02 (before deployment):

- `npm run typecheck` — passes (exit 0); the generated types include
  `NOTES: KVNamespace`.
- `npm test` — **10 of 10 tests pass**: tools/list shows exactly the four
  notes tools (and neither the step 01 demo tools nor the bad-design tool);
  annotations are correct (reads `readOnlyHint`, `delete_note`
  `destructiveHint`); create returns the stored note with id and timestamps;
  a note survives across separate requests (create → list → get); list
  filters by account and returns notes from every account unfiltered; get
  and delete of a missing id return recoverable errors that point at
  `list_notes`; delete removes the note (a later get errors and the account
  list is empty); and empty text plus an out-of-enum kind are both rejected
  by schema validation.
- `wrangler dev` smoke test with the **MCP Inspector CLI** against
  `http://localhost:8787/mcp` (local KV — Wrangler showed the binding as
  `env.NOTES … KV Namespace local`): `tools/list` returned all four tools
  with their annotations; `create_note` for Karachi Foods ("Called Ali,
  wants a price list on Friday", kind `call`) returned the note with id
  `26c68b07-2607-4323-9c64-176d4c9a5a78`; `get_note` with that id returned
  the same note; and `list_notes` filtered to Karachi Foods listed it.

## ⚠️ The one extra deploy step for this step (KV namespace)

Step 02 needs one thing step 01 did not: **create the KV namespace and put
its real id in the config before deploying**, otherwise the deployed Worker
has nowhere to store notes.

```bash
npx wrangler kv namespace create learn-mcp-step-02-notes
```

Wrangler prints an `id`. Open `wrangler.jsonc` and replace
`TODO_REPLACE_WITH_YOUR_KV_NAMESPACE_ID` with that id, then:

```bash
npx wrangler login   # my own Cloudflare account, if not already logged in
npm run deploy
```

Then replace the TODO at the top of this file with the live URL:
`https://learn-mcp-step-02.<my-subdomain>.workers.dev/mcp`.

## Five prompts to test tool selection (worded as a user would)

Try these in Claude and ChatGPT after connecting the deployed server. None
of them names a tool; the model has to pick from names and descriptions:

1. "Please remember that I called Ali at Karachi Foods today — he wants a
   price list on Friday."
2. "What notes have we got saved so far?"
3. "Show me only the notes about Karachi Foods."
4. "Open that Karachi Foods note and read me the whole thing."
5. "That Karachi Foods note is wrong now — remove it completely."

If a tool is ever not picked, the fix is in the words: check that the tool's
name and the first words of its description use the words the user just
used.

Still to do by me (needs my own accounts, so it cannot be done for me):

- [ ] Create the KV namespace and paste its id into `wrangler.jsonc`
- [ ] `npm run deploy`, then put the live `/mcp` URL at the top of this file
- [ ] Connect the server in Claude and ChatGPT, try the five prompts above
- [ ] Save screenshots as `claude.png` and `chatgpt.png` in this folder
- [ ] Review, commit and tag `step-02-done` myself in GitHub Desktop

**Update — 9 Dec 2026:** All of the above is done: the server is deployed,
the live URL is at the top of this file, and the step is committed and
tagged `step-02-done`. Client tests are complete in **both** clients —
Claude (screenshot `claude.png` in this folder) and **ChatGPT**: the
server was added as a custom MCP server in ChatGPT (Plugins → Add custom
MCP server, no authentication); a note titled "ChatGPT test" was created
through it and the notes list returned it (4 notes found). Screenshot
saved as `chatgpt.png` in this folder.

## Roman Urdu me samjhaya gaya (judges ko explain karne ke liye)

- **Ye hai kya?** Step 01 ka server sirf salaam karta tha; ab wo Stockroom
  ke sales reps ke liye **customer notes** save karta hai. Chaar tools hain:
  note banana, notes ki list dekhna, ek note parhna, note mitana.
- **Tool design asal cheez kyun hai?** Claude ya ChatGPT mera code kabhi
  nahi parhte — wo sirf tool ka **naam, description aur schema** dekh kar
  faisla karte hain ke konsa tool chalana hai. Is liye naam wohi rakhe jo
  user bolta hai (`create_note`, `delete_note`), description me example bhi
  diya, aur schema sakht rakha taake ghalat call pehle hi ruk jaye.
- **Notes kahan rehte hain?** Cloudflare KV me. Server ki memory me is liye
  nahi rakhe ke Cloudflare server ki kai copies chalata hai — ek copy ke
  pas rakha note dusri copy ko nahi milega aur copy band hote hi ghayab ho
  jayega. KV sab copies ko ek hi jagah deta hai.
- **`destructiveHint` kya hai?** `delete_note` par ye nishan lagaya hai
  taake Claude/ChatGPT mitane se pehle user se puche. Jo tool data mitata
  hai, use pehchanna host ka haq hai.
- **Error acha kese hota hai?** Ghalat id par server crash nahi hota; wo
  kehta hai "ye id wala note nahi hai, `list_notes` se sahi id dekho aur
  dobara koshish karo" — model khud ghalti sudhaar leta hai.

## What I learned / What confused me

<!-- DRAFT reflection lines — rewrite in your own words before tagging. -->
- What I learned (DRAFT): a tool's name, description and schema are its
  whole interface — the model chooses from those alone, so I wrote names in
  the words users say, descriptions that open with when to use the tool,
  and schemas tight enough that a bad call fails before it can do harm.
- What was hard and how I got past it (DRAFT): understanding why the notes
  could not live in the Worker's memory like an ordinary variable — once I
  pictured Cloudflare running many copies of the Worker, each with its own
  memory, the move to Workers KV (and reading the binding per request)
  made sense.
- What I will learn next on my own (DRAFT): the other two MCP primitives —
  resources and prompts (Step 03) — and how they differ from tools, plus
  trying the five tool-selection prompts in ChatGPT to see whether its
  model picks the same tools Claude does.
