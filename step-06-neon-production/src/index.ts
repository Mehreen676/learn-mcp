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
	SUMMARY_GROUPINGS,
	ToolDataError,
	answerQuestion,
	compareDesigns,
	createOrder,
	describeSchema,
	getSalesSummary,
	listOrders,
	type QuestionName,
	type QueryExecutor,
} from "./db/queries";
import { neonExecutor } from "./db/neon";

/**
 * Step 06: the step 05 server, made production-ready.
 *
 * - Auth is unchanged: Better Auth is the OAuth authorization server,
 *   with Cloudflare D1 (binding AUTH_DB) holding ONLY auth data, and
 *   /mcp protected by requireMcpAuth. Identity — user id, company
 *   (org_id claim) and the role looked up in the member table on every
 *   request — comes from the VERIFIED token, never a tool argument.
 * - Business data lives in Neon Postgres (the step 05 normalized
 *   3NF design), now reached in production through Cloudflare
 *   Hyperdrive (binding HYPERDRIVE, query caching off) as the
 *   least-privilege stockroom_app role, with row-level security
 *   FORCED on every business table (migration 0003). Every business
 *   tool runs inside forTenant: one transaction that sets
 *   app.tenant_id from the verified token, so the database itself
 *   scopes every query to the caller's company.
 * - Tools: the step 05 read-only trio (describe_schema,
 *   answer_business_question, compare_designs) plus step 06's
 *   production tools — list_orders (filters + cursor pagination),
 *   get_sales_summary (totals by month, product or customer) and
 *   create_order (validated, transactional writes) — and
 *   list_company_members (admin-only) from step 04.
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
	HYPERDRIVE?: Hyperdrive;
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
	// Hyperdrive first: its connection string is the pooled production
	// path to this step's Neon branch. DATABASE_URL is this step's
	// temporary fallback until the Hyperdrive config exists (AGENTS.md),
	// and is deleted once Hyperdrive is live.
	const hyperdrive = (env as StepEnv).HYPERDRIVE;
	if (hyperdrive?.connectionString) {
		return neonExecutor(hyperdrive.connectionString);
	}
	const url = (env as StepEnv).DATABASE_URL;
	return url ? neonExecutor(url) : null;
}

const DATABASE_NOT_CONFIGURED =
	"The sales database is not configured on this server yet (neither the HYPERDRIVE binding nor the DATABASE_URL secret is set), so this tool cannot answer. " +
	"Create the Hyperdrive config for the step-06 Neon branch and bind it in wrangler.jsonc (or, temporarily, set DATABASE_URL with `wrangler secret put DATABASE_URL` and in .dev.vars for local runs), apply the migrations in db/migrations/ with `npm run db:migrate:neon`, then try again.";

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
		// ToolDataError messages are written for the caller (validation,
		// identical "not found") and carry no rows — pass them through.
		// Anything else is a database failure; report it without rows.
		if (error instanceof ToolDataError) {
			return { ok: false, message: error.message };
		}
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


const ListOrdersInput = z.object({
	fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.").optional()
		.describe("Optional. Only orders on or after this date (YYYY-MM-DD)."),
	toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.").optional()
		.describe("Optional. Only orders on or before this date (YYYY-MM-DD)."),
	customerId: z.string().min(1).max(200).optional()
		.describe("Optional. Only this customer's orders (a customer id from your own company)."),
	productId: z.string().min(1).max(200).optional()
		.describe("Optional. Only orders that contain this product (a product id from your own company)."),
	limit: z.number().int().min(1).max(50).optional()
		.describe("Optional page size, 1–50. Defaults to 20."),
	cursor: z.string().min(1).max(500).optional()
		.describe("Optional. The nextCursor from a previous list_orders answer, to fetch the next page."),
});

const OrderRowSchema = z.object({
	order_id: z.string(),
	order_date: z.string(),
	customer_id: z.string(),
	customer_name: z.string(),
	items: z.number(),
	total: z.number(),
});

const ListOrdersOutput = z.object({
	companyId: z.string().describe("The caller's company the orders are scoped to, from their verified token."),
	count: z.number().describe("How many orders this page contains."),
	orders: z.array(OrderRowSchema).describe("This page of orders, oldest first."),
	nextCursor: z.string().nullable().describe("Pass this as cursor to get the next page, or null when this is the last page."),
});

const GetSalesSummaryInput = z.object({
	groupBy: z.enum(SUMMARY_GROUPINGS).describe(
		"How to group the totals: month (per calendar month), product (per product) or customer (per customer).",
	),
});

const GetSalesSummaryOutput = z.object({
	companyId: z.string(),
	groupBy: z.enum(SUMMARY_GROUPINGS),
	rows: z.array(z.object({
		key: z.string(), label: z.string(), orders: z.number(), quantity: z.number(), revenue: z.number(),
	})).describe("One row per month, product or customer, with its totals."),
	totals: z.object({ orders: z.number(), quantity: z.number(), revenue: z.number() })
		.describe("The totals across the returned groups."),
});

const CreateOrderInput = z.object({
	customerId: z.string().min(1).max(200)
		.describe("The customer id, from your own company. The customer must belong to your company."),
	orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.").optional()
		.describe("Optional order date (YYYY-MM-DD). Defaults to today."),
	items: z.array(z.object({
		productId: z.string().min(1).max(200).describe("A product id from your own company."),
		quantity: z.number().int().min(1).max(1000).describe("How many units, 1–1000."),
	})).min(1).max(50).describe("The order lines: at least one, each product at most once."),
});

const CreateOrderOutput = z.object({
	companyId: z.string(),
	orderId: z.string().describe("The new order's id."),
	orderDate: z.string(),
	customerId: z.string(),
	customerName: z.string(),
	items: z.number().describe("How many order lines the order has."),
	total: z.number().describe("The order total, at the products' current prices."),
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
	const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });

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
		"list_orders",
		{
			title: "List orders (paged, with filters)",
			description:
				"List the signed-in user's company's orders, oldest first, one page at a time. " +
				"Optional filters: fromDate / toDate (YYYY-MM-DD), customerId, productId. " +
				"Each answer returns at most `limit` orders (default 20, max 50) plus a nextCursor — " +
				"pass that cursor back to get the next page; nextCursor is null on the last page. " +
				"Use this to page through orders without flooding the conversation. Read-only; only the caller's company is ever listed.",
			inputSchema: ListOrdersInput,
			outputSchema: ListOrdersOutput,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ fromDate, toDate, customerId, productId, limit, cursor }) => {
			const result = await withExecutor((exec) =>
				listOrders(exec, identity.orgId, {
					fromDate, toDate, customerId, productId, limit: limit ?? 20, cursor,
				}),
			);
			if (!result.ok) return toolError(result.message);
			const { orders, nextCursor } = result.value;
			const text = orders.length === 0
				? "No orders match those filters for your company."
				: orders.map((o) => `${o.order_date} ${o.order_id} — ${o.customer_name}: ${o.items} item(s), total ${o.total}`).join("\n") +
					(nextCursor ? "\nMore orders: call again with the nextCursor." : "");
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { companyId: identity.orgId, count: orders.length, orders, nextCursor },
			};
		},
	);

	server.registerTool(
		"get_sales_summary",
		{
			title: "Sales summary grouped by month, product or customer",
			description:
				"Totals for the signed-in user's company grouped by month, product or customer: " +
				"orders, units and revenue per group, plus overall totals. " +
				"Use this for 'how did we do in March', 'which product sells most' or 'who is our biggest customer' " +
				"instead of listing every order. Read-only.",
			inputSchema: GetSalesSummaryInput,
			outputSchema: GetSalesSummaryOutput,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ groupBy }) => {
			const result = await withExecutor((exec) => getSalesSummary(exec, identity.orgId, groupBy));
			if (!result.ok) return toolError(result.message);
			const summary = result.value;
			const text = summary.rows.length === 0
				? "No sales data for your company yet."
				: summary.rows.map((r) => `${r.label}: ${r.orders} order(s), ${r.quantity} unit(s), revenue ${r.revenue}`).join("\n") +
					`\nTotal: ${summary.totals.orders} order(s), revenue ${summary.totals.revenue}`;
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { companyId: identity.orgId, ...summary },
			};
		},
	);

	server.registerTool(
		"create_order",
		{
			title: "Create an order for your company",
			description:
				"Create a new order for the signed-in user's company: one customer and one or more items " +
				"(product id + quantity). The customer and every product must belong to the caller's company; " +
				"each item is priced at the product's current catalog price, copied onto the order line. " +
				"The order and its items are written in one transaction — if anything fails validation, nothing is written " +
				"and you get a clear, recoverable error saying what to fix. This is a WRITE tool.",
			inputSchema: CreateOrderInput,
			outputSchema: CreateOrderOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async ({ customerId, orderDate, items }) => {
			const result = await withExecutor((exec) =>
				createOrder(exec, identity.orgId, { customerId, orderDate, items }),
			);
			if (!result.ok) return toolError(result.message);
			const order = result.value;
			return {
				content: [{ type: "text" as const, text:
					`Created order ${order.orderId} for ${order.customerName} on ${order.orderDate}: ${order.items} item(s), total ${order.total}.` }],
				structuredContent: { companyId: identity.orgId, ...order },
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
		return new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });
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
				"Learn MCP Step 06 — Stockroom production sales-data server (Neon Postgres via Hyperdrive, row-level security). The MCP endpoint is /mcp and requires OAuth sign-in (Better Auth). Sign in at /sign-in.",
				{ headers: { "Content-Type": "text/plain; charset=utf-8" } },
			);
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
