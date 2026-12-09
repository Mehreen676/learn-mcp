import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth, mcpResource, type Auth } from "./auth";
import { consentPageHtml, signInPageHtml } from "./pages";
import {
	QUESTION_NAMES,
	QUESTIONS,
	answerQuestion,
	compareDesigns,
	describeSchema,
	type QuestionName,
	type QueryExecutor,
} from "./db/queries";
import { neonExecutor } from "./db/neon";

/**
 * Step 05: the step 04 server, now backed by Neon Postgres.
 *
 * - Auth is unchanged: Better Auth is the OAuth authorization server,
 *   with Cloudflare D1 (binding AUTH_DB) holding ONLY auth data, and
 *   /mcp protected by requireMcpAuth. Identity — user id, company
 *   (org_id claim) and the role looked up in the member table on every
 *   request — comes from the VERIFIED token, never a tool argument.
 * - The KV notes tools are GONE (the NOTES binding went with them).
 *   Business data now lives in Neon Postgres: migrations in
 *   db/migrations/ load a flat spreadsheet of a year's sales into a
 *   staging schema, then build the normalized 3NF design (customers,
 *   categories, products, orders, order_items), every business row
 *   owned by a company via org_id, with org_id in every key.
 * - Three read-only tools sit on top, each scoped to the caller's
 *   company: describe_schema, answer_business_question (ten named
 *   questions, each a fixed parameterized query — the model never
 *   supplies SQL) and compare_designs. list_company_members
 *   (admin-only) is kept from step 04.
 *
 * The server stays stateless: the MCP handler is created once at
 * module level, a fresh McpServer is built per request, and the
 * verified identity reaches that factory through the handler's
 * authInfo.
 */

// --- Identity ---------------------------------------------------------------

interface Identity {
	userId: string;
	orgId: string;
	role: string;
	clientId: string;
}

type StepEnv = Env & {
	BETTER_AUTH_SECRET?: string;
	BETTER_AUTH_URL?: string;
	DATABASE_URL?: string;
};

/** Fallback used ONLY for local development and the offline test suite. */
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

// --- The business database --------------------------------------------------

/**
 * The query executor for this request, or null when DATABASE_URL is
 * not configured (local runs and the offline test suite). The tools
 * answer with a clear, recoverable error in that case rather than
 * pretending the database answered.
 */
function getExecutor(): QueryExecutor | null {
	const url = (env as StepEnv).DATABASE_URL;
	return url ? neonExecutor(url) : null;
}

const DATABASE_NOT_CONFIGURED =
	"The sales database is not configured on this server yet (the DATABASE_URL secret is missing), so this tool cannot answer. " +
	"Set DATABASE_URL with `wrangler secret put DATABASE_URL` (and in .dev.vars for local runs), apply the migrations in db/migrations/ with `npm run db:migrate:neon`, then try again.";

function toolError(message: string) {
	return {
		content: [{ type: "text" as const, text: message }],
		isError: true,
	};
}

async function withExecutor<T>(
	run: (exec: QueryExecutor) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
	const exec = getExecutor();
	if (!exec) {
		return { ok: false, message: DATABASE_NOT_CONFIGURED };
	}
	try {
		return { ok: true, value: await run(exec) };
	} catch (error) {
		return {
			ok: false,
			message: `The sales database query failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

// --- Tool schemas -------------------------------------------------------------
// One Zod schema per tool. NONE of them accepts a user or company id.

const DescribeSchemaInput = z.object({});

const DescribeSchemaOutput = z.object({
	tables: z
		.array(
			z.object({
				table: z.string().describe("The table's name."),
				columns: z
					.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() }))
					.describe("The table's columns, in order."),
				primaryKey: z
					.array(z.string())
					.describe("The columns of the primary key — org_id is always one of them."),
				foreignKeys: z
					.array(z.object({ column: z.string(), references: z.string() }))
					.describe("Foreign keys: which column points at which table(column)."),
			}),
		)
		.describe("The normalized (3NF) sales tables."),
});

const QuestionNameSchema = z
	.enum(QUESTION_NAMES)
	.describe(
		"Which named business question to answer. One of: " +
			QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title.toLowerCase()})`).join(", ") +
			". The server runs a fixed, reviewed query for each name — no other question can be asked.",
	);

const AnswerBusinessQuestionInput = z.object({ question: QuestionNameSchema });

const AnswerBusinessQuestionOutput = z.object({
	question: QuestionNameSchema.describe("The question that was answered."),
	title: z.string().describe("The question's human-readable title."),
	companyId: z.string().describe("The caller's company the answer is scoped to, from their verified token."),
	rows: z
		.array(z.record(z.string(), z.unknown()))
		.describe("The answer rows, computed only from the caller's company's data."),
});

const CompareDesignsInput = z.object({
	question: QuestionNameSchema.optional().describe(
		"Optional. Which question to run against both designs. Defaults to monthly_revenue.",
	),
});

const CompareDesignsOutput = z.object({
	question: QuestionNameSchema.describe("The question that was compared."),
	companyId: z.string().describe("The caller's company the comparison is scoped to."),
	flatRows: z.array(z.record(z.string(), z.unknown())).describe("The answer computed from the flat staging table."),
	normalizedRows: z
		.array(z.record(z.string(), z.unknown()))
		.describe("The answer computed from the normalized 3NF tables."),
	anomalies: z
		.array(z.string())
		.describe("Concrete anomalies found in the flat table for this company, and why the normalized design cannot have them."),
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

// --- Server factory -----------------------------------------------------------

function createServer(identity: Identity): McpServer {
	const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

	server.registerTool(
		"describe_schema",
		{
			title: "Describe the sales database schema",
			description:
				"Describe the normalized (third normal form) sales database: its tables (customers, categories, products, orders, order_items), " +
				"their columns, primary keys and foreign keys. Use this when someone asks how the data is organized, why it is split into tables, " +
				"or before explaining an answer from answer_business_question. Read-only; it returns the design, not sales rows.",
			inputSchema: DescribeSchemaInput,
			outputSchema: DescribeSchemaOutput,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async () => {
			const result = await withExecutor((exec) => describeSchema(exec));
			if (!result.ok) return toolError(result.message);
			const tables = result.value;
			const text = tables
				.map(
					(table) =>
						`${table.table} (PK: ${table.primaryKey.join(", ")}) — columns: ${table.columns.map((c) => `${c.name} ${c.type}`).join(", ")}` +
						(table.foreignKeys.length
							? `; FKs: ${table.foreignKeys.map((fk) => `${fk.column} -> ${fk.references}`).join(", ")}`
							: ""),
				)
				.join("\n");
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { tables },
			};
		},
	);

	server.registerTool(
		"answer_business_question",
		{
			title: "Answer a business question from the sales data",
			description:
				"Answer one of ten named business questions from the signed-in user's company's sales data in Neon Postgres: " +
				QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title.toLowerCase()})`).join(", ") +
				". Use this when someone asks about their sales — revenue, top products, best customers and so on. " +
				"Each question is a fixed, reviewed SQL query scoped to the caller's company (from their sign-in); " +
				"you cannot ask any other question and no SQL can be supplied. Read-only.",
			inputSchema: AnswerBusinessQuestionInput,
			outputSchema: AnswerBusinessQuestionOutput,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ question }) => {
			const chosen = question as QuestionName;
			const result = await withExecutor((exec) => answerQuestion(exec, identity.orgId, chosen));
			if (!result.ok) return toolError(result.message);
			const rows = result.value;
			const title = QUESTIONS[chosen].title;
			const text =
				rows.length === 0
					? `${title}: no data for your company yet.`
					: `${title} for your company:\n` +
						rows
							.map((row) =>
								Object.entries(row)
									.map(([key, value]) => `${key}: ${String(value)}`)
									.join(", "),
							)
							.join("\n");
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { question: chosen, title, companyId: identity.orgId, rows },
			};
		},
	);

	server.registerTool(
		"compare_designs",
		{
			title: "Compare the flat spreadsheet with the normalized design",
			description:
				"Run the same business question against the original flat spreadsheet table (staging.flat_sales) and against the normalized 3NF tables, " +
				"and list the anomalies the flat design causes for the caller's company (a customer with two cities, a product with two prices, cells holding several products). " +
				"Use this when someone asks why the data was normalized, or why the old spreadsheet gave a customer two different cities. Read-only.",
			inputSchema: CompareDesignsInput,
			outputSchema: CompareDesignsOutput,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ question }) => {
			const chosen = (question ?? "monthly_revenue") as QuestionName;
			const result = await withExecutor((exec) => compareDesigns(exec, identity.orgId, chosen));
			if (!result.ok) return toolError(result.message);
			const comparison = result.value;
			const text =
				`Compared "${chosen}" for your company.\n` +
				`Flat table rows: ${comparison.flatRows.length}; normalized rows: ${comparison.normalizedRows.length}.\n` +
				(comparison.anomalies.length
					? `Anomalies in the flat design:\n${comparison.anomalies.map((a) => `- ${a}`).join("\n")}`
					: "No anomalies found in the flat table for your company.");
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { ...comparison, companyId: identity.orgId },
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
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async () => {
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

	return server;
}

// --- Worker entry point -------------------------------------------------------

const handler = createMcpHandler((options) => {
	const extra = options?.authInfo?.extra as { identity?: Identity } | undefined;
	if (!extra?.identity) {
		// Unreachable in practice: /mcp is only ever called through
		// requireMcpAuth below. Fail closed with an empty server.
		return new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });
	}
	return createServer(extra.identity);
});

function htmlResponse(html: string): Response {
	return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		const { pathname } = url;

		if (pathname === "/sign-in") {
			return htmlResponse(signInPageHtml);
		}
		if (pathname === "/consent") {
			return htmlResponse(consentPageHtml);
		}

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
				"Learn MCP Step 05 — Stockroom sales-data server (Neon Postgres, normalized to 3NF). The MCP endpoint is /mcp and requires OAuth sign-in (Better Auth). Sign in at /sign-in.",
				{ headers: { "Content-Type": "text/plain; charset=utf-8" } },
			);
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
