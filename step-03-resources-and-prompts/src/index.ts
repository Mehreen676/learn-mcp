import { env } from "cloudflare:workers";
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * Step 03: the step 02 notes server, now offering the SAME notes three
 * ways — the three MCP server primitives, each controlled by a different
 * party:
 *
 * - Tools (create_note, list_notes, get_note, delete_note) — the MODEL
 *   chooses these, from their names, descriptions and schemas, when a
 *   conversation needs to save, find, read or remove a note.
 * - Resources (one per note, at note://{id}) — the APP or the USER
 *   chooses these: a rep can attach a specific note to a chat on purpose,
 *   instead of hoping the model fetches it. Resources are read-only data
 *   at a fixed address.
 * - One prompt (summarize_notes) — the USER chooses this from the
 *   client's prompt menu: a ready-made "summarize my notes" request, with
 *   an optional tag, so nobody has to retype the instructions each week.
 *
 * The data does not change: notes still live one-per-key in Workers KV
 * (binding NOTES), never in the Worker's memory, and the server stays
 * stateless — a fresh McpServer per request, exactly as in steps 01–02.
 * Tool callbacks read the binding from `cloudflare:workers`'
 * request-scoped `env`, so concurrent calls never mix.
 *
 * When a note is created or deleted, the resource LIST has changed, so
 * the tool tells the handler to publish a resources/list_changed
 * notification (handler.notify.resourcesChanged()). The notification only
 * reaches clients that hold an open subscriptions/listen stream on this
 * same handler — on Cloudflare that means the same Worker isolate,
 * because the handler's event bus lives in this isolate's memory. That is
 * fine here: the list itself is never cached in the notification, KV is
 * the source of truth, and any client can re-run resources/list at any
 * time and get the current truth.
 */

// --- Tool schemas -----------------------------------------------------------
// One Zod schema per tool: it is the TypeScript type, the runtime check and
// the JSON Schema the model sees, all in one place. (Unchanged from step 02.)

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

// --- Prompt arguments ---------------------------------------------------------
// Prompt arguments are always strings on the wire. summarize_notes takes
// one optional argument, `tag`: the word the user picked the prompt with
// (for example from the client's prompt menu) to narrow the summary.

const SummarizeNotesArgs = z.object({
	tag: z
		.string()
		.trim()
		.min(1, "tag must not be empty when given")
		.max(100, "tag is too long")
		.optional()
		.describe(
			"Optional. Only summarize notes of this kind (call, meeting, email, task or note) or about an account whose name contains the tag, e.g. \"call\" or \"Karachi\". Leave out to summarize every saved note.",
		),
});

// --- Note storage (Workers KV) ----------------------------------------------
// One KV entry per note under the key `note:<id>`, holding the note as
// JSON. A small summary rides along as KV metadata, so list_notes and
// resources/list can answer from one `list` call instead of reading every
// note in full.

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

/**
 * Every saved note's summary, newest first, from one KV list call.
 * KV returns at most 1000 keys per call; `truncated` is true when
 * more notes exist than were scanned, so callers can say the list
 * may be incomplete instead of silently truncating.
 */
async function listNoteSummaries(): Promise<{
	summaries: z.infer<typeof NoteSummary>[];
	truncated: boolean;
}> {
	const listed = await env.NOTES.list<NoteMeta>({ prefix: KEY_PREFIX, limit: 1000 });
	const summaries = listed.keys
		.filter((key) => key.metadata !== undefined)
		.map((key) => ({
			id: key.name.slice(KEY_PREFIX.length),
			account: key.metadata!.account,
			kind: key.metadata!.kind,
			preview: key.metadata!.preview,
			createdAt: key.metadata!.createdAt,
			updatedAt: key.metadata!.updatedAt,
		}));
	// KV lists keys in alphabetical order, not by time; sort newest first.
	summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return { summaries, truncated: !listed.list_complete };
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

// --- Resources ----------------------------------------------------------------
// Every note is also a resource at note://<id>. One registration — a
// resource TEMPLATE — covers all of them: its list callback enumerates
// the notes in KV for resources/list, and its read callback answers
// resources/read for any note://{id} URI.

const NOTE_URI_PREFIX = "note://";

function noteUri(id: string): string {
	return `${NOTE_URI_PREFIX}${id}`;
}

// --- Server factory -----------------------------------------------------------

function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-03",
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
			// The resource list just changed: a new note://<id> exists.
			notifyResourceListChanged();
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
			const listed = await listNoteSummaries();
			let summaries = listed.summaries;
			if (account !== undefined) {
				const wanted = account.toLowerCase();
				summaries = summaries.filter((note) => note.account.toLowerCase() === wanted);
			}
			summaries = summaries.slice(0, limit ?? 20);
			let text =
				summaries.length === 0
					? account
						? `No notes saved for ${account} yet. Use create_note to save the first one.`
						: "No notes saved yet. Use create_note to save the first one."
					: summaries
							.map((note) => `- [${note.id}] ${note.account} (${note.kind}, ${note.createdAt}): ${note.preview}`)
							.join("\n");
			if (listed.truncated) {
				text += "\n\nNote: this list is truncated — more than 1000 notes are stored and only the first 1000 keys were scanned, so some notes may be missing from this result.";
			}
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: {
					count: summaries.length,
					notes: summaries,
					truncated: listed.truncated,
				},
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
			// The resource list just changed: one note://<id> is gone.
			notifyResourceListChanged();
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

	// The same notes, as resources. The template's list callback is what
	// resources/list returns; the read callback answers resources/read.
	// Reading an id that does not exist throws ResourceNotFoundError, so
	// the client gets a proper protocol error (not a tool-style isError —
	// resources are read by the app, not called by the model).
	server.registerResource(
		"note",
		new ResourceTemplate(`${NOTE_URI_PREFIX}{id}`, {
			list: async () => {
				// resources/list has no field to flag truncation in;
				// list_notes and the prompt surface it (see below).
				const { summaries } = await listNoteSummaries();
				return {
					resources: summaries.map((note) => ({
						uri: noteUri(note.id),
						name: `Note for ${note.account}`,
						description: `${note.kind} note saved ${note.createdAt}: ${note.preview}`,
						mimeType: "text/plain",
					})),
				};
			},
		}),
		{
			title: "Account note",
			description:
				"One saved Stockroom account note, addressed as note://{id}. Attach it to a chat when a specific note must be in context; " +
				"its content is the note's full text. List the note:// resources to see every saved note.",
			mimeType: "text/plain",
		},
		async (uri, { id }) => {
			const noteId = Array.isArray(id) ? id[0] : id;
			const note = noteId ? await readNote(noteId) : null;
			if (note === null) {
				throw new ResourceNotFoundError(
					uri.href,
					`No note with id "${noteId ?? ""}" exists. It may have been deleted. List the note:// resources to see the notes that do exist.`,
				);
			}
			return {
				contents: [{ uri: uri.href, mimeType: "text/plain", text: note.text }],
			};
		},
	);

	// The one prompt. It does no work itself — prompts never do. It builds
	// the message a person would otherwise have to type: instructions for
	// the model plus the actual notes (read from KV at pick time, so the
	// summary is never stale), and it points the model at the tools and
	// resources for anything beyond the included text.
	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize my notes",
			description:
				"Prepare a summary of the saved Stockroom account notes — the ready-made weekly summary a manager asks for. " +
				"Pick this prompt instead of typing the request; optionally pass a tag to summarize only notes of one kind or about one account.",
			argsSchema: SummarizeNotesArgs,
		},
		async ({ tag }) => {
			const { summaries, truncated } = await listNoteSummaries();
			const wanted = tag?.toLowerCase();
			const matching =
				wanted === undefined
					? summaries
					: summaries.filter(
							(note) =>
								note.kind.toLowerCase() === wanted ||
								note.account.toLowerCase().includes(wanted),
						);

			if (summaries.length === 0) {
				return {
					description: "Summary request — no notes are saved yet.",
					messages: [
						{
							role: "user" as const,
							content: {
								type: "text" as const,
								text:
									"I would like a summary of my saved Stockroom account notes, but I have not saved any yet. " +
									"Please tell me there is nothing to summarize yet, and that I can save my first note by asking you to use the create_note tool " +
									"(for example: \"note that I called Ali at Karachi Foods, he wants a price list on Friday\"). Do not invent any notes.",
							},
						},
					],
				};
			}

			if (matching.length === 0) {
				return {
					description: `Summary request — no notes match the tag "${tag}".`,
					messages: [
						{
							role: "user" as const,
							content: {
								type: "text" as const,
								text:
									`I asked for a summary of my Stockroom account notes with the tag "${tag}", but none of my ${summaries.length} saved notes match it ` +
									"(a tag matches a note's kind — call, meeting, email, task or note — or part of an account name). " +
									"Please tell me that no notes match, and offer to call the list_notes tool to show me what notes I do have. Do not invent any notes.",
							},
						},
					],
				};
			}

			// Read the matching notes in full — the prompt promises a summary
			// of the real text, not of the 100-character previews.
			const notes: NoteRecord[] = [];
			for (const summary of matching) {
				const note = await readNote(summary.id);
				if (note !== null) {
					notes.push(note);
				}
			}

			const scope = tag ? ` matching the tag "${tag}"` : "";
			const truncationNote = truncated
				? "\n\nNote: more than 1000 notes are stored and only the first 1000 keys were scanned, so this summary may be missing some notes — say so in the summary."
				: "";
			const listing = notes
				.map(
					(note) =>
						`- [${note.account} — ${note.kind}, saved ${note.createdAt}, resource ${noteUri(note.id)}] ${note.text}`,
				)
				.join("\n");
			return {
				description: `Summary request for ${notes.length} saved note${notes.length === 1 ? "" : "s"}${scope}.`,
				messages: [
					{
						role: "user" as const,
						content: {
							type: "text" as const,
							text:
								`Please summarize my Stockroom account notes${scope}.\n\n` +
								"Write a short summary a sales manager can read in under a minute:\n" +
								"- Group the notes by account.\n" +
								"- For each account, give the latest state and anything with a deadline or a promise (for example a price list to send).\n" +
								"- End with a short list of follow-ups.\n\n" +
								"The notes are included below, newest first. Each note is also published as a resource at the note:// address shown, " +
								"and you can call the list_notes and get_note tools if you need to check anything in full — " +
								"prefer the text below when it already answers the question. Do not invent notes that are not listed.\n\n" +
								`Notes (${notes.length}):\n${listing}${truncationNote}`,
						},
					},
				],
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

/**
 * Publish a resources/list_changed notification through the handler's
 * notify controls. Only clients holding an open subscriptions/listen
 * stream on this handler (on Cloudflare: served by this same Worker
 * isolate, whose memory holds the handler's event bus) can receive it —
 * see the note at the top of this file for why that is fine.
 */
function notifyResourceListChanged(): void {
	handler.notify.resourcesChanged();
}

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
