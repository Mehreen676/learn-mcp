import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * Step 02: a notes toolset for Stockroom, designed so the model calls the
 * right tool every time.
 *
 * The server is still stateless (a fresh McpServer per request, exactly as
 * in step 01), but the notes themselves must survive between calls. They
 * live in Cloudflare Workers KV, bound as NOTES — never in the Worker's
 * memory, because Cloudflare may run many copies of this Worker and a
 * note written by one copy would be invisible (then lost) to the others.
 * Tool callbacks read the binding from `cloudflare:workers`' `env`, which
 * is scoped to the request being served, so concurrent calls never mix.
 *
 * Tool design is the real subject of this step:
 * - Names use the words users say ("create_note", not "note_ops").
 * - Descriptions start with what the tool does and when to use it, with an
 *   example in the user's own language, because the model picks tools from
 *   names and descriptions alone — it never reads this code.
 * - Schemas are tight: required fields, length limits, an enum for the
 *   note kind, so bad calls fail early with a clear message.
 * - Every tool returns structured content plus a short text summary.
 * - Annotations tell the host what is safe: reads are readOnlyHint, and
 *   delete_note is destructiveHint so the client can ask first.
 * - Failures are recoverable tool errors (isError) that say what to try
 *   next, never thrown exceptions the model cannot act on.
 * See COMPARISON.md for the deliberately badly designed version of this
 * toolset (src/bad-design.ts) and why it would be called wrongly.
 */

// --- Tool schemas -----------------------------------------------------------
// One Zod schema per tool: it is the TypeScript type, the runtime check and
// the JSON Schema the model sees, all in one place.

const NoteKind = z
	.enum(["call", "meeting", "email", "task", "note"])
	.describe(
		"What kind of note this is: 'call' for a phone call, 'meeting' for a meeting, 'email' for an email, 'task' for something someone must do, or 'note' for anything else.",
	);

const Note = z.object({
	id: z.string().describe("The note's unique id. Use it with get_note and delete_note."),
	account: z.string().describe("The customer account the note is about, e.g. \"Karachi Foods\"."),
	kind: NoteKind,
	text: z.string().describe("The full text of the note."),
	createdAt: z.string().describe("When the note was saved, as an ISO 8601 UTC timestamp."),
	updatedAt: z.string().describe("When the note was last changed, as an ISO 8601 UTC timestamp."),
});

const NoteSummary = z.object({
	id: z.string().describe("The note's unique id. Use it with get_note and delete_note."),
	account: z.string().describe("The customer account the note is about."),
	kind: NoteKind,
	preview: z
		.string()
		.describe("The first characters of the note's text, so the right note can be picked without opening every one."),
	createdAt: z.string().describe("When the note was saved, as an ISO 8601 UTC timestamp."),
	updatedAt: z.string().describe("When the note was last changed, as an ISO 8601 UTC timestamp."),
});

const CreateNoteInput = z.object({
	account: z
		.string()
		.trim()
		.min(1, "account must not be empty")
		.max(100, "account is too long")
		.describe("The customer account the note is about, e.g. \"Karachi Foods\". Required."),
	text: z
		.string()
		.trim()
		.min(1, "text must not be empty")
		.max(2000, "text is too long")
		.describe(
			"The note itself, in the rep's own words, e.g. \"Called Ali, wants a price list on Friday\". Required.",
		),
	kind: NoteKind.optional().describe("Optional. Defaults to 'note' when not given."),
});

const CreateNoteOutput = Note;

const ListNotesInput = z.object({
	account: z
		.string()
		.trim()
		.min(1)
		.max(100)
		.optional()
		.describe("Optional. When given, only notes about this customer account are listed."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.optional()
		.describe("Optional. Maximum number of notes to return, newest first. Defaults to 20."),
});

const ListNotesOutput = z.object({
	count: z.number().describe("How many notes are in this result."),
	notes: z.array(NoteSummary).describe("The note summaries, newest first."),
	truncated: z
		.boolean()
		.describe(
			"True when more than 1000 notes exist and only the first 1000 stored keys were scanned, so this list may be incomplete. When true, say so instead of presenting the list as complete.",
		),
});

const GetNoteInput = z.object({
	id: z
		.string()
		.trim()
		.min(1, "id must not be empty")
		.max(80, "id is too long")
		.describe("The id of the note to read, as returned by create_note or list_notes. Required."),
});

const GetNoteOutput = Note;

const DeleteNoteInput = z.object({
	id: z
		.string()
		.trim()
		.min(1, "id must not be empty")
		.max(80, "id is too long")
		.describe("The id of the note to delete permanently, as returned by create_note or list_notes. Required."),
});

const DeleteNoteOutput = z.object({
	id: z.string().describe("The id of the note that was deleted."),
	deleted: z.literal(true).describe("Always true: the note is gone."),
	message: z.string().describe("A short confirmation of what was deleted."),
});

// --- Note storage (Workers KV) ----------------------------------------------
// One KV entry per note under the key `note:<id>`, holding the note as
// JSON. A small summary rides along as KV metadata, so list_notes can
// answer from one `list` call instead of reading every note in full.

type NoteRecord = z.infer<typeof Note>;
type NoteMeta = Pick<NoteRecord, "account" | "kind" | "createdAt" | "updatedAt"> & {
	preview: string;
};

const KEY_PREFIX = "note:";
const PREVIEW_LENGTH = 100;

function keyFor(id: string): string {
	return `${KEY_PREFIX}${id}`;
}

function previewOf(text: string): string {
	return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH)}…`;
}

async function readNote(id: string): Promise<NoteRecord | null> {
	return env.NOTES.get<NoteRecord>(keyFor(id), "json");
}

/** A recoverable tool error: the model reads it and can fix its next call. */
function toolError(message: string) {
	return {
		content: [{ type: "text" as const, text: message }],
		isError: true,
	};
}

function notFoundError(id: string) {
	return toolError(
		`No note with id "${id}" exists. It may have been deleted, or the id may be mistyped. ` +
			"Call list_notes to see the notes that do exist, pick the right id, and try again.",
	);
}

// --- Server factory -----------------------------------------------------------

function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-02",
		version: "1.0.0",
	});

	server.registerTool(
		"create_note",
		{
			title: "Save an account note",
			description:
				"Save a note about a customer account for Stockroom's sales reps. Use this when a rep wants to record something about a customer, " +
				"for example \"note that I called Ali at Karachi Foods, he wants a price list on Friday\". " +
				"The note is stored permanently and can be found later with list_notes or get_note. " +
				"Do not use this to read notes back — use list_notes or get_note for that.",
			inputSchema: CreateNoteInput,
			outputSchema: CreateNoteOutput,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ account, text, kind }) => {
			const now = new Date().toISOString();
			const note: NoteRecord = {
				id: crypto.randomUUID(),
				account,
				kind: kind ?? "note",
				text,
				createdAt: now,
				updatedAt: now,
			};
			const meta: NoteMeta = {
				account: note.account,
				kind: note.kind,
				createdAt: note.createdAt,
				updatedAt: note.updatedAt,
				preview: previewOf(note.text),
			};
			await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata: meta });
			return {
				content: [
					{
						type: "text" as const,
						text: `Saved a ${note.kind} note for ${note.account} (id: ${note.id}): "${previewOf(note.text)}"`,
					},
				],
				structuredContent: note,
			};
		},
	);

	server.registerTool(
		"list_notes",
		{
			title: "List account notes",
			description:
				"List the saved notes about customer accounts, newest first, as short summaries. Use this when someone asks \"show me the notes\", " +
				"\"what notes do we have\" or \"what did we record about Karachi Foods\" (pass that account name to filter). " +
				"Returns ids and previews only; call get_note with an id to read one note in full.",
			inputSchema: ListNotesInput,
			outputSchema: ListNotesOutput,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ account, limit }) => {
			const listed = await env.NOTES.list<NoteMeta>({ prefix: KEY_PREFIX, limit: 1000 });
			// KV returns at most 1000 keys per list call. If more exist,
			// say so in the result instead of silently presenting a
			// partial list (filtering/sorting only saw that first page).
			const truncated = !listed.list_complete;
			let summaries = listed.keys
				.filter((key) => key.metadata !== undefined)
				.map((key) => ({
					id: key.name.slice(KEY_PREFIX.length),
					account: key.metadata!.account,
					kind: key.metadata!.kind,
					preview: key.metadata!.preview,
					createdAt: key.metadata!.createdAt,
					updatedAt: key.metadata!.updatedAt,
				}));
			if (account !== undefined) {
				const wanted = account.toLowerCase();
				summaries = summaries.filter((note) => note.account.toLowerCase() === wanted);
			}
			// KV lists keys in alphabetical order, not by time; sort newest first.
			summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
			summaries = summaries.slice(0, limit ?? 20);
			let text =
				summaries.length === 0
					? account
						? `No notes saved for ${account} yet. Use create_note to save the first one.`
						: "No notes saved yet. Use create_note to save the first one."
					: summaries
							.map((note) => `- [${note.id}] ${note.account} (${note.kind}, ${note.createdAt}): ${note.preview}`)
							.join("\n");
			if (truncated) {
				text += "\n\nNote: this list is truncated — more than 1000 notes are stored and only the first 1000 keys were scanned, so some notes may be missing from this result.";
			}
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { count: summaries.length, notes: summaries, truncated },
			};
		},
	);

	server.registerTool(
		"get_note",
		{
			title: "Read one account note",
			description:
				"Read one saved note in full by its id. Use this when someone asks to open, read or show a specific note, " +
				"for example \"read that Karachi Foods note\". The id comes from create_note or list_notes; " +
				"if you do not know the id, call list_notes first.",
			inputSchema: GetNoteInput,
			outputSchema: GetNoteOutput,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ id }) => {
			const note = await readNote(id);
			if (note === null) {
				return notFoundError(id);
			}
			return {
				content: [
					{
						type: "text" as const,
						text: `Note for ${note.account} (${note.kind}, saved ${note.createdAt}): ${note.text}`,
					},
				],
				structuredContent: note,
			};
		},
	);

	server.registerTool(
		"delete_note",
		{
			title: "Delete an account note",
			description:
				"Delete one saved note permanently by its id. Use this only when someone clearly asks to delete or remove a specific note, " +
				"for example \"delete that Karachi Foods note\". This cannot be undone. " +
				"If you do not know the id, call list_notes first and confirm which note is meant before deleting.",
			inputSchema: DeleteNoteInput,
			outputSchema: DeleteNoteOutput,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				// Deleting the same id twice leaves the same end state (the note
				// is gone), so the call is idempotent even though the second
				// call reports the note as not found.
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ id }) => {
			const note = await readNote(id);
			if (note === null) {
				return notFoundError(id);
			}
			await env.NOTES.delete(keyFor(id));
			const output = {
				id,
				deleted: true as const,
				message: `Deleted the ${note.kind} note for ${note.account}: "${previewOf(note.text)}"`,
			};
			return {
				content: [{ type: "text" as const, text: output.message }],
				structuredContent: output,
			};
		},
	);

	return server;
}

// --- Worker entry point -------------------------------------------------------
// The handler is created once, when the Worker starts. It holds no request
// data; per request it calls createServer() above to build a fresh server.
// The notes are not in the handler or the server either — they are in KV,
// shared by every copy of the Worker.

const handler = createMcpHandler(createServer);

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
