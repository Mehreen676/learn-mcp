# Step 00 — Readiness Check — NOTES

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp
**Hackathon:** Pakistan's First FDE Hackathon — Build and Sell MCP Apps (deadline: Sunday 13 December 2026, 11:59 PM PKT)

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Name](https://img.shields.io/badge/👩‍💻_Mehreen_Asghar_Ali-FF6B9D?style=for-the-badge)
![GitHub](https://img.shields.io/badge/GitHub-Mehreen676-181717?style=for-the-badge&logo=github&logoColor=white)
![Step 00](https://img.shields.io/badge/Step_00-Readiness_Check-00B894?style=for-the-badge)
![Deadline](https://img.shields.io/badge/⏰_Deadline-13_Dec_2026-E17055?style=for-the-badge)


## 💻 Environment (my own laptop, Windows)

![Node.js](https://img.shields.io/badge/Node.js-v24.19.0-339933?style=flat-square&logo=node.js&logoColor=white) ![npm](https://img.shields.io/badge/npm-12.0.2-CB3837?style=flat-square&logo=npm&logoColor=white) ![Git](https://img.shields.io/badge/Git-2.56.1-F05032?style=flat-square&logo=git&logoColor=white) ![Wrangler](https://img.shields.io/badge/Wrangler-4.170.0-F6821F?style=flat-square&logo=cloudflare&logoColor=white) ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white) ![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)

| Tool | Installed Version | Status |
|---|---|---|
| Node.js | v24.19.0 | Works, but below the 24.22.1 minimum the MCP Inspector needs — updating to the latest Node 24 LTS before the Step 01 Inspector test |
| npm | 12.0.2 | 🟢 Passed |
| Git | 2.56.1.windows.1 | 🟢 Passed |
| Wrangler | 4.170.0 | 🟢 Passed |

## ✅ The seven checks

| # | Check | Status | Evidence |
|---|---|---|---|
| 1 | Git and GitHub | 🟢 Passed | Forked panaversity/learn-mcp to my account and cloned it. This file's first version was committed by me in GitHub Desktop with the message `step-00: readiness check` and tagged `step-00-done` — both visible on my fork. I read diffs before committing, and I commit, tag and push myself; the AI never does. |
| 2 | Terminal | 🟢 Passed | Node, npm, Git and Wrangler versions verified (table above). `STOCKROOM_ENV` set to `dev` and read back; a new terminal prints nothing for it because an environment variable lives only in the terminal session that set it. |
| 3 | Reading TypeScript | 🟢 Passed | Test answers below. |
| 4 | HTTP and JSON | 🟢 Passed | `curl -i https://api.github.com/repos/panaversity/learn-mcp` returned status **200**, `content-type: application/json; charset=utf-8`, and `"default_branch": "main"` in the JSON body. A repo that does not exist returns **404**. An `Authorization: Bearer` header carries the caller's token so the server can check who is calling. |
| 5 | SQL basics | 🟢 Passed | Test answer below. |
| 6 | Keeping secrets safe | 🟢 Passed | Test answers below. `.gitignore` keeps `.dev.vars` out of git (`git check-ignore` confirms it), `.dev.vars.example` with placeholders only is committed, and no real credentials are stored anywhere in this fork. |
| 7 | Working with an AI coding partner | 🟢 Passed (adapted) | I do not have a paid Claude plan, so instead of a Claude Desktop project I work with **Muse (my AI agent) as my coding partner**, following the repo's own budget guide (`docs/affordable-agentic-ai.md`). The bootcamp's human-in-the-loop rule is in force and confirmed by me: the AI proposes a plan before writing code and **never commits or pushes** — I review, commit, tag and push myself in GitHub Desktop. For a server that Claude and ChatGPT reach over the internet, the right model is a **remote server over Streamable HTTP**, not a local stdio server. Development happens in VS Code on my own clone. |

### 🧪 Check 3 — TypeScript test answers (`checkStock`)

1. `checkStock({ sku: "A-1", quantity: 2.5 }, url)` returns
   `{ ok: false, message: "sku and a positive whole quantity are required" }` —
   the Zod schema requires a whole number (`.int().positive()`), so `safeParse`
   fails and the function returns before any network request.
2. `await` before `fetch`: `fetch` returns a Promise, and `await` waits for the
   response so the next lines can read its status and body.
3. If the stock service answers 404, `res.ok` is false, so it returns
   `{ ok: false, message: "Stock service answered 404" }`.

### 🗄️ Check 5 — SQL test answer

One row: **`Karachi Foods | 500`**. `WHERE o.total > 100` removes order 12
(total 50) before grouping, so Lahore Traders has no orders left and does not
appear; Karachi Foods' 300 + 200 = 500. `customers.id` is the **primary key**
and `orders.customer_id` is the **foreign key** the JOIN matches on.

### 🔐 Check 6 — Secrets test answers

- Locally, a Worker reads `NEON_URL` from **`.dev.vars`** (ignored by git).
- In production, from a secret set with **`wrangler secret put NEON_URL`**.
- If a real key were pushed to this public fork, the first step is to
  **rotate it** — create a new key and revoke the old one. Deleting the commit
  is not enough, because the fork is public.

## 🌟 Reflection

- **What I learned:** A remote MCP server is a normal web service with tools — Claude
  and ChatGPT call my tools over HTTP, so the server must be deployed at a public URL,
  stay stateless, and keep each company's data apart.
- **What was hard and how I got past it:** I have no paid Claude plan, and going back
  and forth with a chat AI left my notes half-finished and out of date. I fixed it by
  completing every check's test properly, correcting this file, and continuing with one
  coding partner under a clear rule: it builds and explains, I review and push.
- **What I will learn next on my own:** Updating Node to the latest 24 LTS, then Step 01 —
  my first deployed MCP server with `greet` and `get_time`, tested in the MCP Inspector.

## 🚀 To finish

1. This file is `step-00-readiness-check/NOTES.md` in my clone.
2. Commit in GitHub Desktop: `step-00: correct readiness notes`
3. Tag the new commit `step-00-done-v2` and Push origin.
