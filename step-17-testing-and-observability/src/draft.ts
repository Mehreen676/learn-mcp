import { z } from "zod";
import {
	createOrder,
	type CreatedOrder,
	type QueryExecutor,
} from "./db/queries";

/**
 * The draft order (step 11) — the order a user builds over several
 * tool calls before submitting it. The draft itself lives in the
 * user's UserState Durable Object (src/user-state.ts); this file
 * holds the shape, the validation and the submit flow, with NO
 * Workers-only import, so the flow can be tested in Node against
 * PGlite exactly as it runs against Neon (see
 * test/draft-submit.test.ts).
 *
 * A draft is deliberately NOT a business record: it is short-lived
 * per-user state (AGENTS.md, "Coding conventions" — Durable Objects
 * for small per-key state, Neon for business records). It becomes a
 * business record only when submit_draft writes it to Neon through
 * the existing create_order logic.
 */

// --- Limits (the same numbers the tools promise) ----------------------------

/** At most this many write-tool calls per user per minute. */
export const RATE_LIMIT_MAX_CALLS = 20;
/** The rate-limit window: one minute. */
export const RATE_LIMIT_WINDOW_MS = 60_000;
/** A draft left untouched this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** A draft holds at most this many different products (create_order's cap). */
export const MAX_DRAFT_LINES = 50;
/** A draft line holds at most this many units (create_order's cap). */
export const MAX_DRAFT_QUANTITY = 1000;

// --- The draft ---------------------------------------------------------------

export interface DraftItem {
	productId: string;
	quantity: number;
}

export interface DraftOrder {
	customerId: string;
	/** YYYY-MM-DD, or null when the order should be dated today. */
	orderDate: string | null;
	items: DraftItem[];
}

export const DraftItemSchema = z.object({
	productId: z.string().min(1).max(200),
	quantity: z.number().int().min(1).max(MAX_DRAFT_QUANTITY),
});

export const DraftOrderSchema = z.object({
	customerId: z.string().min(1).max(200),
	orderDate: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
		.nullable(),
	items: z.array(DraftItemSchema).min(1).max(MAX_DRAFT_LINES),
});

/** One add_to_draft call: the product to add, and the customer the draft is for. */
export const AddToDraftInputSchema = z.object({
	customerId: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe("The customer id, from your own company. Required on the first item of a draft; later items default to the draft's customer."),
	orderDate: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
		.optional()
		.describe("Optional order date (YYYY-MM-DD). Defaults to today."),
	productId: z
		.string()
		.min(1)
		.max(200)
		.describe("A product id from your own company."),
	quantity: z
		.number()
		.int()
		.min(1)
		.max(MAX_DRAFT_QUANTITY)
		.describe("How many units, 1–1000. Adding a product already in the draft adds to its quantity."),
});

export type AddToDraftInput = z.infer<typeof AddToDraftInputSchema>;

// --- Rate limit --------------------------------------------------------------

export interface RateLimitResult {
	allowed: boolean;
	/** Milliseconds until the window resets (0 when allowed). */
	retryAfterMs: number;
	/** Write calls left in this window (0 when refused). */
	remaining: number;
}

/** The clear, recoverable error a refused write tool returns. */
export function rateLimitError(result: RateLimitResult): string {
	const seconds = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
	return (
		`Rate limit: you have made ${RATE_LIMIT_MAX_CALLS} write-tool calls in the last minute. ` +
		`Wait ${seconds} second${seconds === 1 ? "" : "s"} and try again — the limit resets then. ` +
		"Do not retry immediately; wait first, then repeat the exact same call."
	);
}

// --- The store interface -----------------------------------------------------
// The tool handlers talk to the draft through this interface, never to
// a Durable Object stub directly. In production the implementation is
// DurableObjectDraftStore (src/user-state.ts), one object per user;
// the node tests use a small in-memory stand-in with the same
// contract, so the submit flow below is tested against real Postgres
// without a Workers runtime.

export interface DraftStore {
	getDraft(): Promise<DraftOrder | null>;
	addToDraft(input: AddToDraftInput): Promise<DraftOrder>;
	clearDraft(): Promise<void>;
	checkRateLimit(nowMs?: number): Promise<RateLimitResult>;
	/** Step 16: single-use confirmation nonce consumption. */
	consumeConfirmationNonce?(nonce: string): Promise<boolean>;
}

// --- The submit flow ---------------------------------------------------------

/**
 * The submit outcome. An empty draft is a normal state, not a
 * failure (eval 22 rerun, 2026-12-19: Claude showed "1 failed" for
 * it), so it comes back as a clean structured result — the same
 * pattern as remove_member's "not_a_member" — while real failures
 * (unknown customer, unknown product, no database) still throw.
 */
export type SubmitDraftResult =
	| { status: "submitted"; order: CreatedOrder }
	| { status: "empty_draft" };

/**
 * Submit the caller's draft as a real order. The draft is validated
 * by the same create_order logic that the create_order tool uses
 * (customer and products must belong to the caller's company, one
 * transaction, nothing half-written), and the draft is cleared ONLY
 * after that order is saved — a failed submit (unknown customer,
 * unknown product, no database) leaves the draft untouched so the
 * user can fix it and try again.
 */
export async function submitDraftOrder(
	exec: QueryExecutor,
	orgId: string,
	store: DraftStore,
): Promise<SubmitDraftResult> {
	const draft = await store.getDraft();
	if (!draft || draft.items.length === 0) {
		return { status: "empty_draft" };
	}
	const order = await createOrder(exec, orgId, {
		customerId: draft.customerId,
		orderDate: draft.orderDate ?? undefined,
		items: draft.items,
	});
	// The order is saved — only now may the draft go.
	await store.clearDraft();
	return { status: "submitted", order };
}
