import { z } from "zod";
import { forTenant, ToolDataError, type QueryExecutor } from "./db/queries";
import type { TenantEnvelope, TenantTier } from "./tenant";
import { emitOrderEvents } from "./db/events-outbox";

/**
 * Step 12: background bulk imports with Cloudflare Queues.
 *
 * bulk_import_orders validates the CSV header, records the import in
 * Neon, splits the rows into batches of 50 and sends them to the
 * queue, then answers straight away with the import id. The Worker's
 * queue() consumer (src/index.ts) hands each message to
 * processImportBatch here.
 *
 * Three rules keep this safe:
 *  - Tenant envelope: every message carries { orgId, userId,
 *    requestId } stamped from the VERIFIED token (src/tenant.ts),
 *    plus the tier so the consumer routes to the same database. The
 *    CSV itself never names a company — a `company` column is
 *    refused, so a file can never choose where its rows land.
 *  - Authority at run time: before writing, the consumer re-checks
 *    in D1 that the user who started the import is STILL a member of
 *    that company. If they were removed mid-import, the remaining
 *    batches are refused, the import is marked refused with a
 *    reason, and nothing is written.
 *  - Idempotency: delivery is at least once, so each row is keyed by
 *    (import_id, row_number) in import_rows and the order it creates
 *    has the deterministic id imp-<import_id>-<row_number>. A
 *    redelivered message changes nothing.
 *
 * Row-level problems (unknown customer/product, bad date, bad
 * quantity) are recorded as failed rows with a reason and the
 * message is acked — retrying would never fix them. Only unexpected
 * database failures throw, so the queue retries those, and after the
 * retries run out the dead-letter consumer marks the rows failed so
 * the import still finishes instead of waiting forever.
 */

export const IMPORT_CSV_HEADER = "order_date,customer_id,product_id,quantity";
export const IMPORT_BATCH_SIZE = 50;
export const IMPORT_MAX_ROWS = 5000;
export const IMPORT_MAX_CSV_CHARS = 200_000;

export interface ImportRowInput {
	rowNumber: number;
	orderDate: string;
	customerId: string;
	productId: string;
	quantity: string;
}

export interface ImportMessage {
	envelope: TenantEnvelope;
	tier: TenantTier;
	importId: string;
	rows: ImportRowInput[];
}

export const ImportMessageSchema = z.object({
	envelope: z.object({
		orgId: z.string().min(1).max(200),
		userId: z.string().min(1).max(200),
		requestId: z.string().min(1).max(200),
	}),
	tier: z.enum(["shared", "enterprise"]),
	importId: z.string().min(1).max(200),
	rows: z
		.array(
			z.object({
				rowNumber: z.number().int().min(1),
				orderDate: z.string().max(50),
				customerId: z.string().max(200),
				productId: z.string().max(200),
				quantity: z.string().max(50),
			}),
		)
		.min(1)
		.max(IMPORT_BATCH_SIZE),
});

/** Split one CSV line, honouring double-quoted fields. */
function splitCsvLine(line: string): string[] {
	const fields: string[] = [];
	let field = "";
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (quoted) {
			if (ch === '"' && line[i + 1] === '"') {
				field += '"';
				i++;
			} else if (ch === '"') {
				quoted = false;
			} else {
				field += ch;
			}
		} else if (ch === '"') {
			quoted = true;
		} else if (ch === ",") {
			fields.push(field.trim());
			field = "";
		} else {
			field += ch;
		}
	}
	fields.push(field.trim());
	return fields;
}

/**
 * Parse and validate the CSV text. The header must be exactly
 * IMPORT_CSV_HEADER; row values are NOT validated here (bad rows are
 * recorded per-row by the consumer so the user sees which rows
 * failed and why), but the shape and size limits are enforced up
 * front so the tool answers with a clear error instead of queueing
 * work that can never succeed.
 */
export function parseImportCsv(csv: string): ImportRowInput[] {
	if (csv.length > IMPORT_MAX_CSV_CHARS) {
		throw new ToolDataError(
			`The CSV is too large (${csv.length} characters; the limit is ${IMPORT_MAX_CSV_CHARS}). ` +
				"CSV text travels through the model's context in this step, so split the file and import it in parts.",
		);
	}
	const lines = csv.split(/\r?\n/).filter((line) => line.trim() !== "");
	if (lines.length === 0) {
		throw new ToolDataError(
			`The CSV is empty. Send CSV text whose first line is exactly: ${IMPORT_CSV_HEADER}`,
		);
	}
	const header = splitCsvLine(lines[0]!).join(",");
	if (header !== IMPORT_CSV_HEADER) {
		throw new ToolDataError(
			`The CSV header must be exactly "${IMPORT_CSV_HEADER}" (got "${header}"). ` +
				"The company is taken from your sign-in, never from the file, so there is no company column.",
		);
	}
	const dataLines = lines.slice(1);
	if (dataLines.length === 0) {
		throw new ToolDataError("The CSV has a header but no data rows. Add at least one row and try again.");
	}
	if (dataLines.length > IMPORT_MAX_ROWS) {
		throw new ToolDataError(
			`The CSV has ${dataLines.length} rows; one import is at most ${IMPORT_MAX_ROWS} rows. Split the file and import it in parts.`,
		);
	}
	return dataLines.map((line, index) => {
		const fields = splitCsvLine(line);
		return {
			rowNumber: index + 1,
			orderDate: fields[0] ?? "",
			customerId: fields[1] ?? "",
			productId: fields[2] ?? "",
			quantity: fields[3] ?? "",
		};
	});
}

export function chunkImportRows(rows: ImportRowInput[]): ImportRowInput[][] {
	const batches: ImportRowInput[][] = [];
	for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
		batches.push(rows.slice(i, i + IMPORT_BATCH_SIZE));
	}
	return batches;
}

/** Record a new import for the caller's company; returns its id. */
export async function createImport(
	exec: QueryExecutor,
	orgId: string,
	userId: string,
	totalRows: number,
): Promise<string> {
	const importId = `imp-${crypto.randomUUID()}`;
	await forTenant(exec, orgId, (tx) =>
		tx.query(
			"INSERT INTO imports (org_id, import_id, user_id, total_rows) VALUES ($1, $2, $3, $4)",
			[orgId, importId, userId, totalRows],
		),
	);
	return importId;
}

export interface ImportStatus {
	importId: string;
	status: "running" | "finished" | "refused" | "not_found";
	totalRows: number;
	rowsDone: number;
	rowsFailed: number;
	rowsPending: number;
	refusalReason: string | null;
	failures: Array<{ rowNumber: number; reason: string }>;
	failuresTruncated: boolean;
}

/**
 * Status for one of the CALLER'S OWN imports. Another company's
 * import id answers exactly like a missing one, so the tool cannot
 * be used to probe other companies.
 */
export async function getImportStatus(
	exec: QueryExecutor,
	orgId: string,
	importId: string,
): Promise<ImportStatus> {
	return forTenant(exec, orgId, async (tx) => {
		const imports = await tx.query<{
			status: ImportStatus["status"];
			total_rows: number;
			refusal_reason: string | null;
		}>(
			"SELECT status, total_rows, refusal_reason FROM imports WHERE org_id = $1 AND import_id = $2",
			[orgId, importId],
		);
		if (imports.length === 0) {
			// A missing (or another company's) import id is a normal,
			// expected answer, not a tool failure: return it as a
			// structured not_found result so clients do not show a
			// "failed" label for a correct answer.
			return {
				importId,
				status: "not_found" as const,
				totalRows: 0,
				rowsDone: 0,
				rowsFailed: 0,
				rowsPending: 0,
				refusalReason:
					"Import not found in your company. Check the import id from bulk_import_orders and try again.",
				failures: [],
				failuresTruncated: false,
			};
		}
		const counts = await tx.query<{ status: string; n: number }>(
			"SELECT status, COUNT(*)::int AS n FROM import_rows WHERE org_id = $1 AND import_id = $2 GROUP BY status",
			[orgId, importId],
		);
		const rowsDone = counts.find((c) => c.status === "done")?.n ?? 0;
		const rowsFailed = counts.find((c) => c.status === "failed")?.n ?? 0;
		const failures = await tx.query<{ row_number: number; reason: string | null }>(
			"SELECT row_number, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND status = 'failed' ORDER BY row_number LIMIT 20",
			[orgId, importId],
		);
		const imp = imports[0]!;
		const rowsPending = Math.max(0, imp.total_rows - rowsDone - rowsFailed);
		return {
			importId,
			status:
				imp.status === "refused" ? "refused" : rowsPending === 0 ? "finished" : "running",
			totalRows: imp.total_rows,
			rowsDone,
			rowsFailed,
			rowsPending,
			refusalReason: imp.refusal_reason,
			failures: failures.map((f) => ({
				rowNumber: f.row_number,
				reason: f.reason ?? "Failed without a recorded reason.",
			})),
			failuresTruncated: rowsFailed > failures.length,
		};
	});
}

/** Membership re-check against the D1 auth database (member table). */
export async function isStillMember(
	authDb: D1Database,
	orgId: string,
	userId: string,
): Promise<boolean> {
	const row = await authDb
		.prepare("SELECT role FROM member WHERE user_id = ? AND organization_id = ?")
		.bind(userId, orgId)
		.first<{ role: string }>();
	return row !== null;
}

export interface ProcessBatchDeps {
	/** Re-check the starter's CURRENT membership before writing. */
	checkMembership: (orgId: string, userId: string) => Promise<boolean>;
	/**
	 * Step 20: re-check the company's CURRENT billing before writing.
	 * Returns a refusal reason when the subscription was canceled
	 * after the import was queued, else null.
	 */
	checkBilling?: (orgId: string) => Promise<string | null>;
}

export interface ProcessBatchResult {
	outcome: "processed" | "refused" | "unknown-import";
	rowsDone: number;
	rowsFailed: number;
	/** Step 15: outbox events written for imported orders. */
	eventIds: Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }>;
}

async function markImportRefused(
	exec: QueryExecutor,
	orgId: string,
	importId: string,
	rows: ImportRowInput[],
	reason: string,
): Promise<void> {
	await forTenant(exec, orgId, async (tx) => {
		await tx.query(
			"UPDATE imports SET status = 'refused', refusal_reason = $3, updated_at = now() WHERE org_id = $1 AND import_id = $2",
			[orgId, importId, reason],
		);
		for (const row of rows) {
			await tx.query(
				`INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
				 VALUES ($1, $2, $3, 'failed', $4)
				 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
				[orgId, importId, row.rowNumber, reason],
			);
		}
	});
}

/**
 * Process one queue message's batch. Throws ONLY on unexpected
 * database failure (the queue should retry); every expected problem
 * is recorded on the row and returns normally so the message acks.
 */
export async function processImportBatch(
	exec: QueryExecutor,
	message: ImportMessage,
	deps: ProcessBatchDeps,
): Promise<ProcessBatchResult> {
	const { orgId, userId } = message.envelope;

	// The import must belong to the envelope's company. RLS plus the
	// org filter make another company's import invisible here.
	const known = await forTenant(exec, orgId, (tx) =>
		tx.query<{ import_id: string }>(
			"SELECT import_id FROM imports WHERE org_id = $1 AND import_id = $2",
			[orgId, message.importId],
		),
	);
	if (known.length === 0) {
		// Nothing we may write to; acking is right — retrying cannot
		// create the import, and the envelope may be forged/stale.
		return { outcome: "unknown-import", rowsDone: 0, rowsFailed: 0, eventIds: [] };
	}

	// Authority at run time: rights are re-checked NOW, not trusted
	// from when the import started.
	if (!(await deps.checkMembership(orgId, userId))) {
		const reason =
			"Refused: the user who started this import is no longer a member of the company, so the remaining rows were not written.";
		await markImportRefused(exec, orgId, message.importId, message.rows, reason);
		return { outcome: "refused", rowsDone: 0, rowsFailed: message.rows.length, eventIds: [] };
	}

	// Billing at run time (step 20): a cancellation while this batch
	// sat in the queue stops the work here instead of finishing on a
	// plan the company no longer has.
	if (deps.checkBilling) {
		const billingRefusal = await deps.checkBilling(orgId);
		if (billingRefusal) {
			await markImportRefused(exec, orgId, message.importId, message.rows, billingRefusal);
			return { outcome: "refused", rowsDone: 0, rowsFailed: message.rows.length, eventIds: [] };
		}
	}

	let rowsDone = 0;
	let rowsFailed = 0;
	const eventIds: ProcessBatchResult["eventIds"] = [];
	await forTenant(exec, orgId, async (tx) => {
		for (const row of message.rows) {
			const outcome = await processRow(tx, orgId, message.importId, row, eventIds);
			if (outcome === "done") rowsDone++;
			else if (outcome === "failed") rowsFailed++;
			// "already-recorded" (a redelivery) counts as neither: the
			// first delivery already recorded the outcome.
		}
		await tx.query(
			"UPDATE imports SET updated_at = now() WHERE org_id = $1 AND import_id = $2",
			[orgId, message.importId],
		);
	});
	return { outcome: "processed", rowsDone, rowsFailed, eventIds };
}

async function processRow(
	tx: QueryExecutor,
	orgId: string,
	importId: string,
	row: ImportRowInput,
	eventIds: ProcessBatchResult["eventIds"],
): Promise<"done" | "failed" | "already-recorded"> {
	const existing = await tx.query<{ status: string }>(
		"SELECT status FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = $3",
		[orgId, importId, row.rowNumber],
	);
	if (existing.length > 0) return "already-recorded";

	const fail = async (reason: string): Promise<"failed"> => {
		await tx.query(
			`INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
			 VALUES ($1, $2, $3, 'failed', $4)
			 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
			[orgId, importId, row.rowNumber, reason],
		);
		return "failed";
	};

	if (!/^\d{4}-\d{2}-\d{2}$/.test(row.orderDate) || Number.isNaN(Date.parse(row.orderDate))) {
		return fail(`Invalid order_date "${row.orderDate}" — use YYYY-MM-DD.`);
	}
	const quantity = Number(row.quantity);
	if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
		return fail(`Invalid quantity "${row.quantity}" — a whole number between 1 and 1000.`);
	}
	const customers = await tx.query<{ customer_id: string; name: string }>(
		"SELECT customer_id, name FROM customers WHERE org_id = $1 AND customer_id = $2",
		[orgId, row.customerId],
	);
	if (customers.length === 0) {
		return fail(`Customer "${row.customerId}" not found in your company.`);
	}
	const products = await tx.query<{ product_id: string; unit_price: number }>(
		"SELECT product_id, unit_price FROM products WHERE org_id = $1 AND product_id = $2",
		[orgId, row.productId],
	);
	if (products.length === 0) {
		return fail(`Product "${row.productId}" not found in your company.`);
	}

	// NOTE (step 21): imported rows deliberately do NOT decrement
	// stock_levels or write 'sale' movements, unlike create_order /
	// submit_draft (src/db/queries.ts createOrder). A CSV import
	// records HISTORICAL orders after the fact — those units left
	// the shelf when the sale originally happened, so decrementing
	// again here would double-count the sale against today's stock.
	//
	// Deterministic order id: a redelivered batch inserts the same
	// order id and ON CONFLICT keeps exactly one order per row.
	const orderId = `imp-${importId}-${row.rowNumber}`;
	await tx.query(
		`INSERT INTO orders (org_id, order_id, customer_id, order_date)
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT (org_id, order_id) DO NOTHING`,
		[orgId, orderId, row.customerId, row.orderDate],
	);
	await tx.query(
		`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
		[orgId, orderId, row.productId, quantity, products[0]!.unit_price],
	);
	// Step 15: imported orders are orders too — same outbox, same
	// transaction, deterministic event id from the order id.
	eventIds.push(
		...(await emitOrderEvents(tx, orgId, {
			orderId,
			orderDate: row.orderDate,
			customerId: row.customerId,
			customerName: customers[0]!.name,
			items: 1,
			total: quantity * Number(products[0]!.unit_price),
		})),
	);
	await tx.query(
		`INSERT INTO import_rows (org_id, import_id, row_number, status, order_id)
		 VALUES ($1, $2, $3, 'done', $4)
		 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
		[orgId, importId, row.rowNumber, orderId],
	);
	return "done";
}

/**
 * Dead-letter handling: a message that exhausted its retries lands
 * here. Mark its rows failed with a reason (rows already recorded
 * keep their first outcome) so the import finishes and
 * get_import_status can explain what happened.
 */
export async function processDeadLetterBatch(
	exec: QueryExecutor,
	message: ImportMessage,
): Promise<void> {
	const { orgId } = message.envelope;
	await forTenant(exec, orgId, async (tx) => {
		for (const row of message.rows) {
			await tx.query(
				`INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
				 VALUES ($1, $2, $3, 'failed', $4)
				 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
				[
					orgId,
					message.importId,
					row.rowNumber,
					"The queue message for this row kept failing and was moved to the dead-letter queue; the row was not imported.",
				],
			);
		}
	});
}
