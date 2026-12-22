**Live MCP URL:** https://learn-mcp-step-08.mehreen676.workers.dev/mcp

**Defence recording (Step 8):** https://drive.google.com/file/d/1bVtt0hPipHAiGBUM74ma5qDQVrk2YGHE/view?usp=sharing

# Step 08 — Search by Meaning with pgvector: Answers That Cite or Abstain

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 08](https://img.shields.io/badge/Step_08-Semantic_Search_pgvector-6C3483?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Workers AI](https://img.shields.io/badge/Workers_AI-bge--m3_Embeddings-F38020?style=for-the-badge)
![pgvector](https://img.shields.io/badge/pgvector-Neon_Postgres-00E599?style=for-the-badge)
![Neon](https://img.shields.io/badge/Neon_Postgres-Shared_+_Dedicated_DB-00E599?style=for-the-badge)
![Hyperdrive](https://img.shields.io/badge/Cloudflare_Hyperdrive-Shared_+_Dedicated-F38020?style=for-the-badge)
![D1](https://img.shields.io/badge/Cloudflare_D1-Auth_DB-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-89%2F89_Passed-2ECC71?style=for-the-badge)
![Retrieval Eval](https://img.shields.io/badge/Retrieval_Eval-10%2F10_Top--3_+_2%2F2_Abstentions-2ECC71?style=for-the-badge)

## What I built

Step 07's multi-tenant sales server, deployed as its own Worker
`learn-mcp-step-08`, now with **search by meaning**: questions about a
company's own documents — discount rules, returns, credit terms, what
the catalog sells — answered from that company's passages, with the
source cited, or with an honest "not covered" when nothing fits.
Fifteen tools in total (step 07's twelve plus the three below). The
tenant module, the tenant router, forced RLS and the Hyperdrive-only
wiring are unchanged from step 07, and search runs through exactly
the same path — there is no new place for a company to leak.

- **`search_sales_policy`** (read-only): embeds the question, finds
  the three nearest policy passages **for the signed-in company
  only**, and returns each with its **document, line and
  similarity**, so the model can cite where its answer came from.
  Below the threshold it returns no passages, `abstained: true` and a
  message telling the model to say the policies don't cover it.
- **`find_products`** (read-only): finds products by meaning from
  their descriptions — "something for keeping vaccines cold" finds
  the Insulated Cold Storage Box — scoped to the caller's company.
- **`add_policy_document`** (admin only): splits a new document into
  one passage per rule, embeds it through the Worker's `AI` binding
  and stores it, **replacing the previous version** of that document
  for the company in one transaction. Members get the same 403-style
  error as every other admin-only tool; documents over 20,000
  characters are refused with a clear message.

## The lesson: embeddings, pgvector, cite-or-abstain

- **Passage**: one short piece of a document — here, one numbered
  rule — stored as one row with its document name and line number,
  so every answer can cite exactly where it came from.
- **Embedding**: a list of 1,024 numbers a model makes from text
  (`@cf/baai/bge-m3` on Workers AI, through the `AI` binding), so
  texts with similar meaning get similar numbers. The question and
  the passages must be embedded by the **same** model — vectors from
  different models live in different spaces and every distance
  between them is meaningless.
- **pgvector**: the Postgres add-on that stores those numbers in a
  `vector(1024)` column **inside the same Neon database** and finds
  the nearest ones by cosine distance (`<=>`). No separate vector
  database, no second copy of every company's data, no second place
  to enforce tenancy.
- **Cite or abstain**: a model that answers a policy question from
  memory — or from the closest *wrong* rule — can cost a client real
  money (a discount that wasn't allowed, a refund that shouldn't
  have been given). A cited passage can be checked in seconds, and
  abstaining turns a confident wrong answer into "the policies don't
  cover this, ask your manager".

## How it stays inside one company

```
question ──► embed (AI binding, bge-m3 — or the test embedder)
                │
                ▼
        tenant router (step 07): shared tier ──► shared Neon DB
                                 enterprise   ──► dedicated Neon DB
                │
                ▼
        forTenant transaction: set_config('app.tenant_id', …)
                │
                ▼
        policy_passages WHERE org_id = caller  +  forced RLS
        ORDER BY embedding <=> question-vector  LIMIT 3
                │
                ▼
        similarity ≥ 0.25 ──► up to 3 cited passages
        similarity <  0.25 ──► abstained: true, "the policies
                              don't cover this"
```

- Migration **0005** enables the `vector` extension and adds
  `policy_documents` (`org_id`, `document_id`, title, source text)
  and `policy_passages` (`org_id`, `document_id`, `line`, `content`,
  `embedding vector(1024)`), plus a plain-sentence `description` and
  a `description_embedding vector(1024)` on `products` — the company
  in every key and foreign key, **ENABLE + FORCE row-level
  security** with the same `app.tenant_id` policy as every other
  business table.
- Grants for `stockroom_app` stay least-privilege: SELECT on the
  policy tables for search, plus INSERT/UPDATE/DELETE on them
  **only** because `add_policy_document` — running as that role
  through Hyperdrive — replaces a document's previous version (delete
  the old passages, insert the new ones). No TRUNCATE (RLS ignores
  it). Products needed no new grant: the embed script fills
  `description_embedding` with the owner's connection.
- The migration also writes one description per existing product and
  adds one new catalog product per company — the Insulated Cold
  Storage Box, described as keeping vaccines, medicines and
  perishable food cold — so `find_products` has a cold-storage answer
  to find in each company.
- A test proves the isolation, not just the code path: inside company
  A's tenant transaction, as the app role, with **no org filter in
  the query**, RLS shows exactly A's 15 passages and none of B's —
  and the same discount question returns A's 20% limit to A and B's
  10% limit to B.

## The two companies' policies

Short sales policies live as data files in `db/policies/<orgId>/`
(`discounts.md`, `returns.md`, `credit-terms.md` — five numbered
rules each) and are loaded by **`npm run embed`**, which splits them
into one passage per rule, embeds them per company, and also embeds
the product descriptions. The companies deliberately differ where it
matters: company A's loyal-customer discount limit is **20%**,
company B's is **10%** (their returns windows and credit terms
differ too), so a leaked passage would be visibly wrong — and the
tests check for exactly that.

`npm run embed` runs on my machine, outside the Worker, so it cannot
use the `AI` binding: with `WORKERS_AI_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` set it calls the real bge-m3 model over the
Workers AI REST API; without them it uses the deterministic test
embedder. The token's name is deliberate — never
`CLOUDFLARE_API_TOKEN`, which Wrangler would also pick up for
deploys.

## The embedder behind an interface

The embedding service sits behind an `Embedder` interface
(`src/db/embeddings.ts`), swappable by dependency injection exactly
like step 05's `QueryExecutor`:

- **Production**: `WorkersAiEmbedder` calls `env.AI.run('@cf/baai/bge-m3', …)`
  and fails loudly unless every returned vector has exactly 1,024
  numbers.
- **Tests, CI and the local eval run**: `DeterministicEmbedder` — a
  seeded token-hash bag-of-words embedder (with a small synonym
  table, e.g. return/refund, cold/refrigerated), L2-normalized,
  1,024 dimensions, no network and no Cloudflare login. It genuinely
  ranks the seed policies' right passages on top, and it is honestly
  **not** a language model: it cannot judge a paraphrase that shares
  no words with the passage. That is why the measured production run
  uses the real model, and why the two are never mixed for the same
  data.

## Threshold, eval, and what the numbers were

- **Threshold: 0.25** (cosine similarity, a documented constant in
  `src/db/embeddings.ts`). How it was chosen: with the deterministic
  embedder on the seed data, the weakest *correct* passage in the
  question set scored **0.433** and the strongest *off-topic* match
  scored **0.109** — 0.25 sits between them with margin on both
  sides. With the real bge-m3 model this constant is the starting
  point: the same question set should be re-run against the real
  model after deploy and any change recorded here.
- **The question set** (`evals/retrieval.json`): twelve questions,
  six per company — five the policies answer (with the expected
  document + line) and one off-topic question per company that must
  abstain (staff parking; employee holidays).
- **`npm run eval:retrieval` results** (offline, deterministic test
  embedder, real pgvector in PGlite):

  ```
  Found in top three: 10/10 (100%)
  Correct abstentions: 2/2 (100%)
  Wrongly abstained (answerable questions): 0
  Retrieval eval PASSED.
  ```

  The script exits non-zero if either number drops, so a change that
  makes retrieval worse fails the build before a user sees a wrong
  citation.
- **Indexes and cost**: the migration adds HNSW indexes
  (`vector_cosine_ops`) on both embedding columns. `EXPLAIN` on the
  local database at this size shows a **sequential scan** — with
  tens of passages that is exact and fast, and the planner ignores
  the index; the index is there so the tables are ready as documents
  grow into the thousands, where approximate nearest-neighbour
  search starts to matter. Storage is about 4 KB per 1,024-dimension
  passage plus its text, and embedding is a fraction of Workers AI's
  daily free allowance at this scale.

## What was verified locally — and what was not

- `npm install` — clean.
- `npm run typecheck` — **exit 0**.
- `npm test` — **89/89 passed** (the step 07 suites, updated for the
  two new tables and the 15-tool list, plus a new search suite):
  every eval question per company, cross-company search returning
  nothing of the other company's passages (including the RLS-only
  check above), `find_products` finding the cold-storage product for
  the right company only, `add_policy_document` refused for a member
  and replacing the document for an admin, and the step 07
  cross-tenant suite still passing.
- `npm run eval:retrieval` — **10/10 found in top three, 2/2 correct
  abstentions** (full output above).
- **pgvector locally — real, not a fallback**: the installed PGlite
  loads the pgvector extension (`@electric-sql/pglite-pgvector`,
  added as a pinned devDependency), so the local suites run the same
  `vector(1024)` columns, the same `<=>` operator and the same
  search SQL as Neon. No substitute storage was needed.
- Smoke test: `wrangler dev` answered **200** on `/` and **401** on
  an unauthenticated `/mcp` call. One honest caveat: the `AI`
  binding makes `wrangler dev` demand a remote proxy session (a
  Cloudflare login), so the local smoke ran with a temporary config
  without the `AI` binding and `EMBEDDER=test`; the shipped
  `wrangler.jsonc` keeps the real binding.
- **Not exercised locally**: the real bge-m3 model through the `AI`
  binding, and search through the deployed Worker. The binding
  cannot run offline, so the production embedding path is verified
  only by its dimension checks and by the interface it shares with
  the tested embedder — it needs a Workers AI check after deploy,
  including re-running the question set against the real model
  before trusting the 0.25 threshold there.

## Account-side setup (done — real ids in the committed files)

- Neon branch for this step: `step-08`, created from the step-07
  branch, with `db/migrations/` applied via
  `npm run db:migrate:all-tenants`.
- Hyperdrive configs (shared + dedicated, query caching off): this
  step's own, with their real ids in `wrangler.jsonc`.
- D1 database `learn-mcp-step-08-auth`: created, real id in
  `wrangler.jsonc`, auth migrations applied.
- KV namespace for the settings cache (`SETTINGS_KV`): this step's
  own namespace, real id in `wrangler.jsonc`.
- `BETTER_AUTH_URL` in `wrangler.jsonc` already names this step's
  workers.dev URL; `BETTER_AUTH_SECRET` is set with
  `wrangler secret put`, never committed (`.dev.vars.example` only).
- Workers AI needs no id or secret in the config — the `AI` binding
  is by name. For `npm run embed` with the real model, the token and
  account id go in a git-ignored file (see above), never in the repo.

## Roman Urdu mein asaan alfaaz mein

Is step mein server sirf table se jawab nahi deta, company ki apni
policy documents se bhi jawab deta hai — aur woh bhi **meaning**
samajh kar, sirf lafz mila kar nahi. Har policy rule ko aik numberon
wali list (embedding, 1024 numbers) mein badal kar usi Neon database
mein رکھا gaya hai jahan baqi data hai, aik hi RLS ke neeche — yani
company A ki search company B ki policy kabhi dekh hi nahi sakti.
Jawab ke saath hamesha **document aur line number** aata hai taake
insaan foran check kar sakay ke jawab kahan se aaya. Aur agar koi
passage sawal ke qareeb hi na ho, to tool qareeb tareen **ghalat**
rule uthane ke bajaye saaf keh deta hai: "policies is sawal ka jawab
nahi detin" — yeh abstain karna hi is step ka sab se aham sabak hai,
kyunke ghalat discount ya ghalat refund client ka asal nuqsan kar
sakta hai. Aik fixed 12 sawalon ka set har change par chalta hai:
10 jawab walay sawal top-3 mein milay, 2 be-tukay sawalon par search
ne sahi abstain kiya — agar yeh number giray to build fail ho jati
hai.

## Reflection

- What I learned: Step 8 me mujhe ye samajh aya ke jawab lafz se
  nahi meaning se milta hai, aur jawab na mile to ghalat jawab nahi
  dena chahiye.
- What was hard: Mujhe sab se mushkil defence recording karna laga
  tha. Recording me mushkil lagi thi lekin ab samajh aa gaya hai.
- What I will do better next time: Agli dafa pehle kuch sawal test
  karungi ke sahi policy milti hai ya nahi.

**Update — 10 Dec 2026:** This step is committed and tagged
`step-08-done`. Client tests are complete in **both** clients —
Claude (screenshot `claude.png` in this folder) and **ChatGPT**: the
server was added as a custom MCP server in ChatGPT (Plugins → Add
custom MCP server, OAuth sign-in with my own account), and in a chat
inside the "Mehreen MCP Tests" project the policy search answered
live — an unopened item can be returned **within 30 days of delivery
for a full refund** (source: `returns` document, Rule 1), opened
items within 14 days unused in original packaging — and total 2025
revenue came back **351,160 across 75 orders**, the same as in
Claude. Screenshot saved as `chatgpt.png` in this folder.