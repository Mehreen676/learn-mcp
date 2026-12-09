import { env } from "cloudflare:workers";
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth, mcpResource, type Auth } from "./auth";
import { consentPageHtml, signInPageHtml } from "./pages";

/**
 * Step 04: the step 03 notes server, now behind OAuth sign-in.
 *
 * What changed from step 03, and why:
 *
 * - Better Auth (src/auth.ts) is the OAuth authorization server, with
 *   Cloudflare D1 as its database. Claude and ChatGPT discover it,
 *   sign the user in, and send a signed access token (a JWT) with
 *   every /mcp request.
 * - /mcp is protected by `requireMcpAuth` from `@better-auth/mcp`: a
 *   request with no token — or an invalid or expired one — gets a 401
 *   with a `WWW-Authenticate` header pointing at the RFC 9728
 *   protected-resource metadata, which is how the client knows where
 *   to sign the user in. The discovery documents themselves are served
 *   by Better Auth at /.well-known/oauth-protected-resource and
 *   /api/auth/.well-known/oauth-authorization-server.
 * - Identity comes from the VERIFIED token only. The token's subject
 *   (`sub`) is the user id, and the `org_id` claim — added by Better
 *   Auth when the token was issued (see src/auth.ts) — is the company
 *   the user chose when they connected. No tool, resource or prompt
 *   ever takes a user or company id as an argument. The user's ROLE is
 *   not trusted from the token: it is looked up in the D1 `member`
 *   table on every request, so a demotion or removal takes effect on
 *   the very next call.
 * - Notes still live in Workers KV, but every key is now
 *   `org:<orgId>:user:<userId>:note:<noteId>`, and lists only ever read
 *   the caller's own prefix — so one user cannot see, read or delete
 *   another user's notes, even inside the same company.
 * - A new admin-only tool, list_company_members, shows a role check at
 *   work: members get a clear 403-style error; admins get their
 *   company's member list from D1.
 *
 * The server stays stateless, exactly as in steps 01–03: the MCP
 * handler is created once at module level, a fresh McpServer is built
 * per request, and the verified identity reaches that factory through
 * the handler's `authInfo` (its `extra` carries the identity resolved
 * from the token for this one request).
 */

// --- Identity ---------------------------------------------------------------

/** Who is calling, resolved from the verified access token for one request. */
interface Identity {
	userId: string;
	orgId: string;
	role: string;
	clientId: string;
}

type StepEnv = Env & {
	BETTER_AUTH_SECRET?: string;
	BETTER_AUTH_URL?: string;
};

/** Fallback used ONLY for local development and the offline test suite,
 * when no BETTER_AUTH_SECRET binding exists. Production deployments set
 * the real secret with `wrangler secret put BETTER_AUTH_SECRET`, which
 * always wins over this value. */
const LOCAL_DEV_ONLY_SECRET = "<MASKED_SECRET_002>";

function baseURL(request: Request): string {
	const configured = (env as StepEnv).BETTER_AUTH_URL;
	return (configured ?? new URL(request.url).origin).replace(/\/$/, "");
}

function getAuth(request: Request): Auth {
	return createAuth({
		db: env.AUTH_DB,
		baseURL: baseURL(request),
		secret: (env as StepEnv).BETTER_AUTH_SECRET ?? LOCAL_DEV_ONLY_SECRET,
	});
}

/**
 * Resolve the caller's identity from a VERIFIED token's claims: the
 * user id and company come from the token itself, and the role is
 * looked up in the membership table right now. Returns null when the
 * token carries no company, or the user is not (or no longer) a member
 * of it — the caller answers 403 in that case.
 */
async function resolveIdentity(claims: Record<string, unknown>): Promise<Identity | null> {
	const userId = typeof claims.sub === "string" ? claims.sub : null;
	const orgId = typeof claims.org_id === "string" ? claims.org_id : null;
	if (!userId || !orgId) {
		return null;
	}
	const membership = await env.AUTH_DB.prepare(
		"SELECT role FROM member WHERE user_id = ? AND organization_id = ?",
	)
		.bind(userId, orgId)
		.first<{ role: string }>();
	if (!membership) {
		return null;
	}
	return {
		userId,
		orgId,
		role: membership.role,
		clientId: typeof claims.client_id === "string" ? claims.client_id : "",
	};
}

// --- Tool schemas -----------------------------------------------------------
// One Zod schema per tool: it is the TypeScript type, the runtime check and
// the JSON Schema the model sees, all in one place. The notes schemas are
// unchanged from steps 02–03; note that NONE of them accepts a user or
// company id — identity never comes from a tool argument.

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

const ListCompanyMembersInput = z.object({});

const ListCompanyMembersOutput = z.object({
	companyId: z.string().describe("The caller's company (organization) id, from their verified token."),
	count: z.number().describe("How many members the company has."),
	members: z
		.array(
			z.object({
				userId: z.string().describe("The member's user id."),
				name: z.string().describe("The member's name."),
				email: z.string().describe("The member's email address."),
				role: z.string().describe("The member's role in the company: 'member' or 'admin'."),
			}),
		)
		.describe("Every member of the caller's company, with their role."),
});

// --- Prompt arguments ---------------------------------------------------------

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

// --- Note storage (Workers KV, per user) --------------------------------------
// One KV entry per note under the key
// `org:<orgId>:user:<userId>:note:<noteId>`, holding the note as JSON. A
// small summary rides along as KV metadata, so list_notes and
// resources/list can answer from one `list` call scoped to the caller's
// own prefix instead of reading every note in full. Because every read
// and list is built from the caller's own prefix, another user's notes
// are unreachable — there is no key a caller can name that points at
// somebody else's note.

type NoteRecord = z.infer<typeof Note>;
type NoteMeta = Pick<NoteRecord, "account" | "kind" | "createdAt" | "updatedAt"> & {
	preview: string;
};

const PREVIEW_LENGTH = 100;

function keyPrefix(identity: Identity): string {
	return `org:${identity.orgId}:user:${identity.userId}:note:`;
}

function keyFor(identity: Identity, id: string): string {
	return `${keyPrefix(identity)}${id}`;
}

function previewOf(text: string): string {
	return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH)}…`;
}

async function readNote(identity: Identity, id: string): Promise<NoteRecord | null> {
	return env.NOTES.get<NoteRecord>(keyFor(identity, id), "json");
}

/** Every one of the CALLER's saved notes' summaries, newest first. */
async function listNoteSummaries(identity: Identity): Promise<z.infer<typeof NoteSummary>[]> {
	const prefix = keyPrefix(identity);
	const listed = await env.NOTES.list<NoteMeta>({ prefix, limit: 1000 });
	const summaries = listed.keys
		.filter((key) => key.metadata !== undefined)
		.map((key) => ({
			id: key.name.slice(prefix.length),
			account: key.metadata!.account,
			kind: key.metadata!.kind,
			preview: key.metadata!.preview,
			createdAt: key.metadata!.createdAt,
			updatedAt: key.metadata!.updatedAt,
		}));
	// KV lists keys in alphabetical order, not by time; sort newest first.
	summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return summaries;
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
		`No note with id "${id}" exists among your own notes. It may have been deleted, the id may be mistyped, or it may belong to another user — other users' notes are never visible here. ` +
			"Call list_notes to see the notes that do exist, pick the right id, and try again.",
	);
}

// --- Resources ----------------------------------------------------------------

const NOTE_URI_PREFIX = "note://";

function noteUri(id: string): string {
	return `${NOTE_URI_PREFIX}${id}`;
}

// --- Server factory -----------------------------------------------------------

function createServer(identity: Identity): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-04",
		version: "1.0.0",
	});

	server.registerTool(
		"create_note",
		{
			title: "Save an account note",
			description:
				"Save a note about a customer account for Stockroom's sales reps. Use this when a rep wants to record something about a customer, " +
				"for example \"note that I called Ali at Karachi Foods, he wants a price list on Friday\". " +
				"The note is stored permanently under the signed-in user's own account and can be found later with list_notes or get_note. " +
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
			await env.NOTES.put(keyFor(identity, note.id), JSON.stringify(note), { metadata: meta });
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
				"List the signed-in user's own saved notes about customer accounts, newest first, as short summaries. Use this when someone asks \"show me the notes\", " +
				"\"what notes do we have\" or \"what did we record about Karachi Foods\" (pass that account name to filter). " +
				"Only the caller's own notes are ever listed — never another user's. " +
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
			let summaries = await listNoteSummaries(identity);
			if (account !== undefined) {
				const wanted = account.toLowerCase();
				summaries = summaries.filter((note) => note.account.toLowerCase() === wanted);
			}
			summaries = summaries.slice(0, limit ?? 20);
			const text =
				summaries.length === 0
					? account
						? `No notes saved for ${account} yet. Use create_note to save the first one.`
						: "No notes saved yet. Use create_note to save the first one."
					: summaries
							.map((note) => `- [${note.id}] ${note.account} (${note.kind}, ${note.createdAt}): ${note.preview}`)
							.join("\n");
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { count: summaries.length, notes: summaries },
			};
		},
	);

	server.registerTool(
		"get_note",
		{
			title: "Read one account note",
			description:
				"Read one of the signed-in user's own saved notes in full by its id. Use this when someone asks to open, read or show a specific note, " +
				"for example \"read that Karachi Foods note\". The id comes from create_note or list_notes; " +
				"if you do not know the id, call list_notes first. Notes belonging to other users cannot be read.",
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
			const note = await readNote(identity, id);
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
				"Delete one of the signed-in user's own saved notes permanently by its id. Use this only when someone clearly asks to delete or remove a specific note, " +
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
			const note = await readNote(identity, id);
			if (note === null) {
				return notFoundError(id);
			}
			await env.NOTES.delete(keyFor(identity, id));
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

	server.registerTool(
		"list_company_members",
		{
			title: "List company members (admins only)",
			description:
				"List every member of the signed-in user's company, with each member's name, email and role (member or admin). " +
				"This tool is ADMIN-ONLY: it works only when the caller's current role in their company is admin, and returns a 403 error for members. " +
				"Use it when an admin asks \"who is on my team\" or \"who belongs to my company\". The company is always the caller's own company from their sign-in — it cannot be chosen or changed here.",
			inputSchema: ListCompanyMembersInput,
			outputSchema: ListCompanyMembersOutput,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			// The role was looked up in the member table for THIS request
			// (see resolveIdentity), so a demotion takes effect immediately.
			if (identity.role !== "admin") {
				return toolError(
					`403 Forbidden: list_company_members is an admin-only tool, and your role in this company is "${identity.role}". ` +
						"Only a company admin can list the company's members. Ask an admin of your company to run this, or ask them to make you an admin first. " +
						"Do not retry this call with different arguments — no argument can change your role.",
				);
			}
			const result = await env.AUTH_DB.prepare(
				"SELECT member.user_id AS userId, user.name AS name, user.email AS email, member.role AS role " +
					"FROM member JOIN user ON user.id = member.user_id " +
					"WHERE member.organization_id = ? ORDER BY member.created_at ASC",
			)
				.bind(identity.orgId)
				.all<{ userId: string; name: string; email: string; role: string }>();
			const members = result.results;
			const text =
				members.length === 0
					? "Your company has no members yet."
					: members.map((member) => `- ${member.name} <${member.email}> — ${member.role}`).join("\n");
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { companyId: identity.orgId, count: members.length, members },
			};
		},
	);

	// The same notes, as resources — scoped to the caller exactly like
	// the tools: the template's list callback enumerates only the
	// caller's own KV prefix, and the read callback reads only from it.
	server.registerResource(
		"note",
		new ResourceTemplate(`${NOTE_URI_PREFIX}{id}`, {
			list: async () => {
				const summaries = await listNoteSummaries(identity);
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
				"One of the signed-in user's own saved Stockroom account notes, addressed as note://{id}. Attach it to a chat when a specific note must be in context; " +
				"its content is the note's full text. List the note:// resources to see every saved note of yours.",
			mimeType: "text/plain",
		},
		async (uri, { id }) => {
			const noteId = Array.isArray(id) ? id[0] : id;
			const note = noteId ? await readNote(identity, noteId) : null;
			if (note === null) {
				throw new ResourceNotFoundError(
					uri.href,
					`No note with id "${noteId ?? ""}" exists among your own notes. It may have been deleted, or it may belong to another user. List the note:// resources to see the notes that do exist.`,
				);
			}
			return {
				contents: [{ uri: uri.href, mimeType: "text/plain", text: note.text }],
			};
		},
	);

	// The one prompt, unchanged in spirit from step 03 — it reads the
	// caller's own notes from KV at pick time and builds the summary
	// request from them.
	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize my notes",
			description:
				"Prepare a summary of the signed-in user's own saved Stockroom account notes — the ready-made weekly summary a manager asks for. " +
				"Pick this prompt instead of typing the request; optionally pass a tag to summarize only notes of one kind or about one account.",
			argsSchema: SummarizeNotesArgs,
		},
		async ({ tag }) => {
			const summaries = await listNoteSummaries(identity);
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
				const note = await readNote(identity, summary.id);
				if (note !== null) {
					notes.push(note);
				}
			}

			const scope = tag ? ` matching the tag "${tag}"` : "";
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
								`Notes (${notes.length}):\n${listing}`,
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
// data; per request it calls the factory to build a fresh server for the
// identity that arrived in that request's authInfo.

const handler = createMcpHandler((options) => {
	const extra = options?.authInfo?.extra as { identity?: Identity } | undefined;
	if (!extra?.identity) {
		// Unreachable in practice: /mcp is only ever called through
		// requireMcpAuth below, which sets the identity after verifying
		// the token. Fail closed with an empty server rather than
		// serving any tool without an identity.
		return new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
	}
	return createServer(extra.identity);
});

/**
 * Publish a resources/list_changed notification through the handler's
 * notify controls. Only clients holding an open subscriptions/listen
 * stream on this handler (on Cloudflare: served by this same Worker
 * isolate, whose memory holds the handler's event bus) can receive it.
 */
function notifyResourceListChanged(): void {
	handler.notify.resourcesChanged();
}

function htmlResponse(html: string): Response {
	return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		const { pathname } = url;

		// The sign-in and consent pages the OAuth flow sends users to.
		if (pathname === "/sign-in") {
			return htmlResponse(signInPageHtml);
		}
		if (pathname === "/consent") {
			return htmlResponse(consentPageHtml);
		}

		// Better Auth owns everything under /api/auth (sign-in, the OAuth
		// endpoints under /oauth2/*, JWKS, and the authorization-server
		// discovery document) and the protected-resource discovery
		// document at the well-known root. Hand those requests to it
		// untouched.
		if (
			pathname === "/api/auth" ||
			pathname.startsWith("/api/auth/") ||
			pathname.startsWith("/.well-known/")
		) {
			return getAuth(request).handler(request);
		}

		if (pathname === "/mcp") {
			const auth = getAuth(request);
			const resource = mcpResource(baseURL(request));
			// requireMcpAuth verifies the bearer token against the auth
			// instance's signing keys (signature, issuer, audience =
			// this resource, expiry) and answers 401 with the RFC 9728
			// WWW-Authenticate discovery challenge when the token is
			// missing or invalid. Only a verified token reaches the
			// callback, with its claims.
			const protectedMcp = requireMcpAuth(
				auth,
				async (mcpRequest, accessTokenClaims) => {
					const identity = await resolveIdentity(
						accessTokenClaims as unknown as Record<string, unknown>,
					);
					if (!identity) {
						return Response.json(
							{
								jsonrpc: "2.0",
								error: {
									code: -32001,
									message:
										"Forbidden: the signed-in user is not a member of the company named in their token. " +
										"Membership is checked on every request; if you were removed from the company, reconnect and sign in again.",
								},
								id: null,
							},
							{ status: 403 },
						);
					}
					const authorization = mcpRequest.headers.get("Authorization") ?? "";
					const token = authorization.replace(/^Bearer\s+/i, "");
					const scopes =
						typeof accessTokenClaims.scope === "string"
							? accessTokenClaims.scope.split(" ").filter(Boolean)
							: [];
					return handler.fetch(mcpRequest, {
						authInfo: {
							token,
							clientId: identity.clientId,
							scopes,
							expiresAt:
								typeof accessTokenClaims.exp === "number" ? accessTokenClaims.exp : undefined,
							resource: new URL(resource),
							extra: { identity },
						},
					});
				},
				{ resource },
			);
			return protectedMcp(request);
		}

		if (pathname === "/") {
			return new Response(
				"Learn MCP Step 04 — Stockroom notes server. The MCP endpoint is /mcp and requires OAuth sign-in (Better Auth). Sign in at /sign-in.",
				{ headers: { "Content-Type": "text/plain; charset=utf-8" } },
			);
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
