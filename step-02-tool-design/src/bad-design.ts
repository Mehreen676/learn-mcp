import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * ⚠️ DELIBERATELY BADLY DESIGNED — a teaching artifact for step 02.
 *
 * This file is NEVER imported by src/index.ts and is NEVER registered on
 * the live server. It exists so the bad design can be read side by side
 * with the good one and the difference explained (see COMPARISON.md).
 *
 * Everything wrong with it, on purpose:
 *
 * 1. Vague name: `notes` is a noun, not an action. Clients like claude.ai
 *    search tool names for the words in the user's request ("save", "list",
 *    "delete"); a user saying "delete that note" may never be shown this
 *    tool at all, and if they are, the model must guess what it does.
 * 2. No real description: "Does notes." tells the model nothing about when
 *    to use it, so it gets picked for the wrong jobs and skipped for the
 *    right ones. One vague tool doing four jobs (create/list/get/delete)
 *    forces the model to guess a `mode` string — granularity is wrong.
 * 3. Loose schema: every field is an optional free-form string. `mode`
 *    should be an enum; instead the model can send "crate", "Create" or
 *    "make new one" and each fails differently. Nothing is required, so a
 *    call with no data at all "succeeds" and does nothing.
 * 4. No output schema and no structured content: the reply is one prose
 *    string, so neither the model nor a UI can reliably pull out the id of
 *    the note that was just created — and without the id, the note can
 *    never be read back or deleted.
 * 5. No annotations: the host cannot tell this tool deletes data, so it
 *    cannot ask the user for confirmation first. A delete that looks like
 *    a read is exactly how trust gets lost in front of a customer.
 * 6. State in module memory: the Map below lives in one copy of the
 *    Worker. Cloudflare runs many copies; a note saved by copy A is
 *    invisible to copy B and vanishes when A is recycled. (Step 02's real
 *    tools store notes in Workers KV for this reason.)
 * 7. Opaque failures: a missing note throws a bare "not found" with no id
 *    and no next step, so the model cannot recover — it can only apologise.
 */

// Flaw 6, on display: notes kept in this Worker's memory only.
const notesInMemory = new Map<string, string>();

export function registerBadlyDesignedNotesTool(server: McpServer): void {
	server.registerTool(
		// Flaws 1 and 2: vague name, useless description.
		"notes",
		{
			title: "Notes",
			description: "Does notes.",
			// Flaw 3: loose schema — everything optional, mode is free text.
			inputSchema: z.object({
				mode: z.string().optional(),
				data: z.string().optional(),
				id: z.string().optional(),
			}),
			// Flaws 4 and 5: no outputSchema, no annotations.
		},
		async ({ mode, data, id }) => {
			if (mode === "create") {
				const newId = String(notesInMemory.size + 1);
				notesInMemory.set(newId, data ?? "");
				return { content: [{ type: "text" as const, text: `ok ${newId}` }] };
			}
			if (mode === "get") {
				const found = notesInMemory.get(id ?? "");
				if (found === undefined) {
					// Flaw 7: an error the model cannot act on.
					throw new Error("not found");
				}
				return { content: [{ type: "text" as const, text: found }] };
			}
			if (mode === "delete") {
				notesInMemory.delete(id ?? "");
				return { content: [{ type: "text" as const, text: "done" }] };
			}
			// A call with a missing or misspelt mode silently "succeeds".
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	);
}
