import { forTenant, ToolDataError, type QueryExecutor } from "./db/queries";
import type { TenantContext } from "./tenant";

/**
 * Billing (step 20) — plans, usage limits and Stripe, on the server.
 *
 * The rules this module enforces (book lessons 17.9 / 20.15):
 *   - The plan check is on the SERVER, on every tool call (wired in
 *     src/index.ts): the model and the widget are never trusted to
 *     enforce payment.
 *   - Payment happens OUTSIDE the chat, on Stripe's own Checkout
 *     page. No card detail ever passes through a tool, a form or a
 *     widget; upgrade_plan only returns the Checkout link (the
 *     URL-mode elicitation / link fallback).
 *   - Only a company owner or admin may start an upgrade.
 *   - Each Checkout session is created here, for the signed-in
 *     company, and recorded against that company in Neon
 *     (checkout_sessions, migration 0012). The webhook finds the
 *     company from that stored record through one narrow lookup —
 *     never from Stripe metadata or anything the client sent — so a
 *     session recorded against company A cannot change company B's
 *     plan even if its metadata names B.
 *   - Webhooks verify Stripe's signature, process each event once
 *     (billing_events ledger, same transaction as the plan change)
 *     and ignore an event older than the plan change already applied.
 *   - The plan changes ONLY when the webhook says so. Returning from
 *     Checkout proves nothing.
 *
 * Stripe is reached over its REST API with fetch — no SDK, no key in
 * code. STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET are Wrangler
 * secrets (see .dev.vars.example); until they are set, upgrade_plan
 * answers with a clear "billing is not configured yet" error and the
 * webhook refuses everything. Test mode only for this step.
 */

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface Plan {
	planId: PlanId;
	name: string;
	monthlyToolCallLimit: number;
	priceCents: number;
	stripePriceId: string | null;
}

/**
 * The catalogue as seeded by migration 0012. Used as the fallback
 * when the database cannot be read (offline tests, a database that
 * has not applied 0012 yet): an unknown company is FREE — the most
 * restrictive plan — never unlimited.
 */
export const DEFAULT_PLANS: Record<PlanId, Plan> = {
	free: { planId: "free", name: "Free", monthlyToolCallLimit: 1000, priceCents: 0, stripePriceId: null },
	pro: { planId: "pro", name: "Pro", monthlyToolCallLimit: 10000, priceCents: 1900, stripePriceId: null },
	team: { planId: "team", name: "Team", monthlyToolCallLimit: 100000, priceCents: 4900, stripePriceId: null },
};

export type BillingStatus = "active" | "canceled" | "past_due";

export interface CompanyBilling {
	orgId: string;
	plan: Plan;
	status: BillingStatus;
	stripeCustomerId: string | null;
	stripeSubscriptionId: string | null;
	currentPeriodEnd: string | null;
	/** False when no company_billing row exists yet (implicit free). */
	recorded: boolean;
}

function freeBilling(orgId: string): CompanyBilling {
	return {
		orgId,
		plan: DEFAULT_PLANS.free,
		status: "active",
		stripeCustomerId: null,
		stripeSubscriptionId: null,
		currentPeriodEnd: null,
		recorded: false,
	};
}

type BillingRow = {
	plan_id: string;
	plan_name: string;
	monthly_tool_call_limit: number;
	price_cents: number;
	stripe_price_id: string | null;
	status: string;
	stripe_customer_id: string | null;
	stripe_subscription_id: string | null;
	current_period_end: string | Date | null;
};

/**
 * A company's current plan, read fresh from its own database inside
 * forTenant (RLS). No row = free. Throws on database failure; the
 * caller decides whether that is fatal (get_my_plan: yes, clear
 * error; the per-call usage check: fall back to free, see index.ts).
 */
export async function getCompanyBilling(
	exec: QueryExecutor,
	orgId: string,
): Promise<CompanyBilling> {
	return forTenant(exec, orgId, async (tx) => {
		const rows = await tx.query<BillingRow>(
			`SELECT cb.plan_id, p.name AS plan_name, p.monthly_tool_call_limit,
			        p.price_cents, p.stripe_price_id, cb.status,
			        cb.stripe_customer_id, cb.stripe_subscription_id,
			        cb.current_period_end
			 FROM company_billing cb JOIN plans p ON p.plan_id = cb.plan_id
			 WHERE cb.org_id = $1`,
			[orgId],
		);
		const row = rows[0];
		if (!row) return freeBilling(orgId);
		const planId = (PLAN_IDS as readonly string[]).includes(row.plan_id)
			? (row.plan_id as PlanId)
			: "free";
		return {
			orgId,
			plan: {
				planId,
				name: row.plan_name,
				monthlyToolCallLimit: Number(row.monthly_tool_call_limit),
				priceCents: Number(row.price_cents),
				stripePriceId: row.stripe_price_id,
			},
			status: (["active", "canceled", "past_due"].includes(row.status)
				? row.status
				: "active") as BillingStatus,
			stripeCustomerId: row.stripe_customer_id,
			stripeSubscriptionId: row.stripe_subscription_id,
			currentPeriodEnd: row.current_period_end
				? new Date(row.current_period_end).toISOString()
				: null,
			recorded: true,
		};
	});
}

/** The whole catalogue (for get_my_plan / the upgrade page). */
export async function listPlans(exec: QueryExecutor): Promise<Plan[]> {
	const rows = await exec.query<{
		plan_id: string;
		name: string;
		monthly_tool_call_limit: number;
		price_cents: number;
		stripe_price_id: string | null;
	}>(
		"SELECT plan_id, name, monthly_tool_call_limit, price_cents, stripe_price_id FROM plans ORDER BY price_cents",
	);
	if (rows.length === 0) return Object.values(DEFAULT_PLANS);
	return rows.map((row) => ({
		planId: row.plan_id as PlanId,
		name: row.name,
		monthlyToolCallLimit: Number(row.monthly_tool_call_limit),
		priceCents: Number(row.price_cents),
		stripePriceId: row.stripe_price_id,
	}));
}

/** Only an owner or admin may change what a company pays for. */
export function canManageBilling(role: string): boolean {
	return role === "owner" || role === "admin";
}

export function billingAdminOnlyError(ctx: TenantContext): string {
	return (
		`403 Forbidden: upgrade_plan is for a company owner or admin only, and your role in this company is "${ctx.role}". ` +
		"Ask an owner or admin of your company to run the upgrade. " +
		"Do not retry this call with different arguments — no argument can change your role."
	);
}

/**
 * The clear, recoverable limit message. The upgrade link opens
 * OUTSIDE the chat; when showUpgradeLink is false (a ChatGPT
 * directory listing — OpenAI's commerce rules) the limit still
 * applies but no plan promotion or checkout link is shown.
 */
export function usageLimitError(args: {
	plan: Plan;
	used: number;
	period: string;
	upgradeUrl: string | null;
}): string {
	const base =
		`Monthly usage limit reached: your company is on the ${args.plan.name} plan ` +
		`(${args.plan.monthlyToolCallLimit} tool calls per month) and has used ${args.used} in ${args.period}. ` +
		"This call was not run and did not count against the limit. ";
	return args.upgradeUrl
		? base +
				`An owner or admin can upgrade outside the chat here: ${args.upgradeUrl} ` +
				"(or by asking for the upgrade_plan tool). The limit resets next month; " +
				"get_my_plan still works so you can check usage any time."
		: base +
				"The limit resets next month. get_my_plan still works so you can check usage any time; " +
				"an owner or admin of your company can arrange a higher plan outside this app.";
}

// --- Stripe Checkout ------------------------------------------------------------

export interface StripeConfig {
	secretKey: string;
	/** Price ids per paid plan, from secrets/vars or the plans table. */
	priceIds: Partial<Record<PlanId, string>>;
	successUrl: string;
	cancelUrl: string;
}

export interface CheckoutSession {
	sessionId: string;
	url: string;
	planId: PlanId;
}

/** Injectable fetch so tests never touch the network. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Create a Stripe Checkout session for the signed-in company and
 * record it against that company BEFORE returning the link, so the
 * webhook can always find its company from our own record. The
 * metadata carries the org id for humans debugging in Stripe's
 * dashboard only — the webhook never trusts it.
 */
export async function createCheckoutSession(args: {
	exec: QueryExecutor;
	ctx: TenantContext;
	planId: PlanId;
	stripe: StripeConfig;
	fetchFn?: FetchLike;
}): Promise<CheckoutSession> {
	const { exec, ctx, planId, stripe } = args;
	if (!canManageBilling(ctx.role)) {
		throw new ToolDataError(billingAdminOnlyError(ctx));
	}
	if (planId === "free") {
		throw new ToolDataError(
			"The free plan needs no checkout. Choose pro or team to upgrade; to cancel a paid plan, use Stripe's billing portal or ask the account owner.",
		);
	}
	const billing = await getCompanyBilling(exec, ctx.orgId);
	if (billing.plan.planId === planId && billing.status === "active" && billing.recorded) {
		throw new ToolDataError(
			`Your company is already on the ${billing.plan.name} plan. get_my_plan shows the current usage; choose a different plan to change.`,
		);
	}
	const plans = await listPlans(exec);
	const target = plans.find((p) => p.planId === planId);
	const resolvedPriceId = stripe.priceIds[planId] ?? target?.stripePriceId ?? undefined;
	if (!resolvedPriceId) {
		throw new ToolDataError(
			`Billing is not configured for the ${planId} plan yet: no Stripe price id is set. ` +
				"Create the product/price in Stripe (test mode), then set the STRIPE_PRICE_PRO / STRIPE_PRICE_TEAM secret " +
				"(or fill plans.stripe_price_id in Neon) and try again. No charge was made.",
		);
	}

	const form = new URLSearchParams({
		mode: "subscription",
		"line_items[0][price]": resolvedPriceId,
		"line_items[0][quantity]": "1",
		success_url: stripe.successUrl,
		cancel_url: stripe.cancelUrl,
		client_reference_id: ctx.orgId,
		"metadata[org_id]": ctx.orgId,
		"metadata[plan_id]": planId,
		"subscription_data[metadata][org_id]": ctx.orgId,
		"subscription_data[metadata][plan_id]": planId,
	});
	if (billing.stripeCustomerId) {
		form.set("customer", billing.stripeCustomerId);
	}
	const fetchFn = args.fetchFn ?? fetch;
	const response = await fetchFn("https://api.stripe.com/v1/checkout/sessions", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${stripe.secretKey}`,
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: form.toString(),
	});
	const body = (await response.json().catch(() => ({}))) as {
		id?: string;
		url?: string;
		error?: { message?: string };
	};
	if (!response.ok || !body.id || !body.url) {
		throw new ToolDataError(
			`Stripe could not create a checkout session (${response.status}): ${body.error?.message ?? "unknown error"}. No charge was made; check the Stripe test-mode keys and price ids, then try again.`,
		);
	}

	// Record first, link second: a session we cannot record is a
	// session whose webhook could not find its company.
	await forTenant(exec, ctx.orgId, async (tx) => {
		await tx.query(
			`INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (org_id, session_id) DO NOTHING`,
			[ctx.orgId, body.id, planId, ctx.userId],
		);
	});
	return { sessionId: body.id, url: body.url, planId };
}

// --- Stripe webhooks --------------------------------------------------------------

export interface StripeEvent {
	id: string;
	type: string;
	created: number;
	data: { object: Record<string, unknown> };
}

function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/**
 * Verify Stripe's webhook signature (t=…,v1=… HMAC-SHA256 over
 * "<timestamp>.<raw body>") with a 5-minute tolerance, exactly as
 * Stripe documents. Returns false — never throws — on any malformed
 * header, so the endpoint can answer 400 and stop.
 */
export async function verifyStripeSignature(args: {
	payload: string;
	signatureHeader: string | null;
	webhookSecret: string;
	nowSeconds?: number;
	toleranceSeconds?: number;
}): Promise<boolean> {
	if (!args.signatureHeader || !args.webhookSecret) return false;
	let timestamp: number | null = null;
	const signatures: string[] = [];
	for (const part of args.signatureHeader.split(",")) {
		const [key, value] = part.split("=", 2);
		if (key === "t") timestamp = Number(value);
		if (key === "v1" && value) signatures.push(value);
	}
	if (!timestamp || !Number.isFinite(timestamp) || signatures.length === 0) return false;
	const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
	if (Math.abs(now - timestamp) > (args.toleranceSeconds ?? 300)) return false;

	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(args.webhookSecret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(`${timestamp}.${args.payload}`),
	);
	const expected = [...new Uint8Array(mac)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	return signatures.some((sig) => timingSafeEqual(sig, expected));
}

export type WebhookOutcome =
	| { outcome: "applied"; orgId: string; planId: PlanId; status: BillingStatus }
	| { outcome: "duplicate"; orgId: string }
	| { outcome: "stale"; orgId: string }
	| { outcome: "unknown-session" }
	| { outcome: "ignored"; reason: string; orgId?: string };

function asString(value: unknown): string | null {
	return typeof value === "string" && value ? value : null;
}

/**
 * Apply one verified Stripe event. The company comes ONLY from our
 * stored records (checkout_sessions / company_billing) through the
 * narrow lookup functions — metadata in the event is ignored, which
 * is what the company-A-session-naming-B test proves.
 *
 * Handled events:
 *   - checkout.session.completed → the recorded plan, active, ONLY
 *     when mode=subscription and payment_status=paid. An unpaid /
 *     async-payment session changes nothing (and is not recorded in
 *     the ledger, so the later async_payment_succeeded can apply).
 *   - checkout.session.async_payment_succeeded → same, once paid.
 *   - checkout.session.expired / async_payment_failed → session
 *     marked expired, plan untouched.
 *   - customer.subscription.updated → status + period end from the
 *     subscription; plan from the subscription's price id mapped
 *     through OUR price configuration / plans table (never metadata).
 *     cancel_at_period_end keeps the plan active until deletion.
 *   - customer.subscription.deleted → back to free, canceled (queued
 *     work then stops at its next run-time check).
 *   - invoice.payment_failed → past_due (plan kept, grace period).
 *   - invoice.payment_succeeded → past_due recovers to active.
 * A canceled subscription is never resurrected by invoice/subscription
 * events for that same subscription; only a new paid checkout (new
 * subscription) reactivates. Duplicate deliveries and events older
 * than the last applied change are ignored via the billing_events
 * ledger + last_event_created guard, in the same transaction.
 * Anything else is acknowledged and ignored.
 */
export async function applyStripeEvent(
	exec: QueryExecutor,
	event: StripeEvent,
	options: { priceIds?: Partial<Record<PlanId, string | undefined>> } = {},
): Promise<WebhookOutcome> {
	const object = event.data.object;

	let orgId: string | null = null;
	let targetPlan: PlanId | null = null;
	let targetStatus: BillingStatus | null = null;
	let markSessionExpired = false;

	const isCheckoutPaid =
		event.type === "checkout.session.completed" ||
		event.type === "checkout.session.async_payment_succeeded";
	const isCheckoutDead =
		event.type === "checkout.session.expired" ||
		event.type === "checkout.session.async_payment_failed";

	if (isCheckoutPaid || isCheckoutDead) {
		const sessionId = asString(object.id);
		if (!sessionId) return { outcome: "ignored", reason: "no session id" };
		if (isCheckoutPaid) {
			// Fail closed on payment state: a completed session is not
			// proof of payment (async methods complete unpaid first).
			if (object.mode !== "subscription") {
				return { outcome: "ignored", reason: "checkout session is not a subscription" };
			}
			if (object.payment_status !== "paid") {
				return {
					outcome: "ignored",
					reason: `checkout session not paid (payment_status=${String(object.payment_status ?? "unknown")})`,
				};
			}
		}
		const rows = await exec.query<{ org_id: string; plan_id: string }>(
			"SELECT org_id, plan_id FROM billing_lookup_checkout_session($1)",
			[sessionId],
		);
		if (!rows[0]) return { outcome: "unknown-session" };
		orgId = rows[0].org_id;
		if (isCheckoutDead) {
			markSessionExpired = true;
		} else {
			targetPlan = rows[0].plan_id as PlanId;
			targetStatus = "active";
		}
	} else if (
		event.type === "customer.subscription.deleted" ||
		event.type === "customer.subscription.updated" ||
		event.type === "invoice.payment_failed" ||
		event.type === "invoice.payment_succeeded"
	) {
		const subscriptionId = subscriptionIdOf(event.type, object);
		if (!subscriptionId) return { outcome: "ignored", reason: "no subscription id" };
		const rows = await exec.query<{ org_id: string }>(
			"SELECT org_id FROM billing_lookup_subscription($1)",
			[subscriptionId],
		);
		if (!rows[0]) return { outcome: "unknown-session" };
		orgId = rows[0].org_id;
		if (event.type === "customer.subscription.deleted") {
			targetPlan = "free";
			targetStatus = "canceled";
		} else if (event.type === "invoice.payment_failed") {
			targetStatus = "past_due";
		} else if (event.type === "invoice.payment_succeeded") {
			targetStatus = "active";
		} else {
			// customer.subscription.updated
			const status = asString(object.status);
			if (status === "active" || status === "trialing") {
				targetStatus = "active";
			} else if (status === "past_due" || status === "unpaid" || status === "incomplete") {
				targetStatus = "past_due";
			} else if (status === "canceled" || status === "incomplete_expired") {
				targetPlan = "free";
				targetStatus = "canceled";
			} else {
				return { outcome: "ignored", reason: `subscription status ${status ?? "unknown"} not applied`, orgId };
			}
			// Plan change (e.g. portal upgrade/downgrade): map the
			// subscription's price id through our own configuration.
			// Unknown price = keep the current plan, never guess.
			const priceId = subscriptionPriceId(object);
			if (priceId && targetStatus !== "canceled") {
				targetPlan = await planForPriceId(exec, priceId, options.priceIds);
			}
		}
	} else {
		return { outcome: "ignored", reason: `unhandled event type ${event.type}` };
	}

	const company = orgId;
	const customerId = asString(object.customer);
	const subscriptionId = subscriptionIdOf(event.type, object);
	const periodEndSeconds = periodEndOf(object);

	return forTenant(exec, company, async (tx) => {
		// Idempotency first, in the same transaction as the change:
		// a redelivery finds its event id already recorded and stops.
		const inserted = await tx.query<{ event_id: string }>(
			`INSERT INTO billing_events (org_id, event_id, event_type, event_created)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (org_id, event_id) DO NOTHING
			 RETURNING event_id`,
			[company, event.id, event.type, event.created],
		);
		if (inserted.length === 0) {
			return { outcome: "duplicate", orgId: company } as WebhookOutcome;
		}
		const current = await tx.query<{
			plan_id: string;
			status: string;
			stripe_subscription_id: string | null;
			last_event_created: string | number;
		}>(
			"SELECT plan_id, status, stripe_subscription_id, last_event_created FROM company_billing WHERE org_id = $1",
			[company],
		);
		// Out-of-order guard: never let an older event undo a newer
		// plan change. (The event is still recorded above, so its
		// redelivery is a duplicate, not a second chance.)
		const lastApplied = Number(current[0]?.last_event_created ?? 0);
		if (event.created < lastApplied) {
			return { outcome: "stale", orgId: company } as WebhookOutcome;
		}
		if (markSessionExpired) {
			// Never overwrite a completed session (out-of-order expiry).
			await tx.query(
				"UPDATE checkout_sessions SET status = 'expired' WHERE org_id = $1 AND session_id = $2 AND status <> 'completed'",
				[company, asString(object.id)],
			);
			// Advance the out-of-order watermark so an older
			// completion redelivery cannot apply after expiry.
			await tx.query(
				"UPDATE company_billing SET last_event_created = GREATEST(last_event_created, $2) WHERE org_id = $1",
				[company, event.created],
			);
			return {
				outcome: "ignored",
				reason: "checkout session expired; plan unchanged",
				orgId: company,
			} as WebhookOutcome;
		}
		// No resurrection: invoice/subscription events for a canceled
		// subscription must not reactivate it (e.g. a final invoice
		// paid after cancellation). A new paid checkout reactivates.
		if (
			current[0]?.status === "canceled" &&
			targetStatus !== "canceled" &&
			!isCheckoutPaid
		) {
			return {
				outcome: "ignored",
				reason: "subscription already canceled; event does not reactivate it",
				orgId: company,
			} as WebhookOutcome;
		}
		const planId = targetPlan ?? ((current[0]?.plan_id as PlanId | undefined) ?? "free");
		await tx.query(
			`INSERT INTO company_billing
			   (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id,
			    current_period_end, last_event_created, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, now())
			 ON CONFLICT (org_id) DO UPDATE SET
			   plan_id = EXCLUDED.plan_id,
			   status = EXCLUDED.status,
			   stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, company_billing.stripe_customer_id),
			   stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, company_billing.stripe_subscription_id),
			   current_period_end = COALESCE(EXCLUDED.current_period_end, company_billing.current_period_end),
			   last_event_created = EXCLUDED.last_event_created,
			   updated_at = now()`,
			[
				company,
				planId,
				targetStatus,
				customerId,
				subscriptionId,
				periodEndSeconds ? new Date(periodEndSeconds * 1000).toISOString() : null,
				event.created,
			],
		);
		if (isCheckoutPaid) {
			await tx.query(
				"UPDATE checkout_sessions SET status = 'completed' WHERE org_id = $1 AND session_id = $2",
				[company, asString(object.id)],
			);
		}
		return {
			outcome: "applied",
			orgId: company,
			planId,
			status: targetStatus as BillingStatus,
		} as WebhookOutcome;
	});
}

/** Subscription id from a subscription or invoice event object. */
function subscriptionIdOf(type: string, object: Record<string, unknown>): string | null {
	const direct = asString(object.subscription);
	if (direct) return direct;
	if (type.startsWith("customer.subscription.")) return asString(object.id);
	// Newer Stripe invoice shape: parent.subscription_details.subscription
	const parent = object.parent as { subscription_details?: { subscription?: unknown } } | undefined;
	return asString(parent?.subscription_details?.subscription);
}

/** First line-item price id of a subscription object, if present. */
function subscriptionPriceId(object: Record<string, unknown>): string | null {
	const items = object.items as
		| { data?: Array<{ price?: { id?: unknown } }> }
		| undefined;
	return asString(items?.data?.[0]?.price?.id);
}

/** current_period_end lives on the subscription or its first item. */
function periodEndOf(object: Record<string, unknown>): number | null {
	if (typeof object.current_period_end === "number") return object.current_period_end;
	const items = object.items as
		| { data?: Array<{ current_period_end?: unknown }> }
		| undefined;
	const fromItem = items?.data?.[0]?.current_period_end;
	return typeof fromItem === "number" ? fromItem : null;
}

/**
 * Map a Stripe price id to our plan using only our own records:
 * the configured price ids (secrets) first, then plans.stripe_price_id.
 * Returns null for an unknown price — the caller keeps the current
 * plan rather than trusting anything in the event payload.
 */
async function planForPriceId(
	exec: QueryExecutor,
	priceId: string,
	configured?: Partial<Record<PlanId, string | undefined>>,
): Promise<PlanId | null> {
	for (const planId of PLAN_IDS) {
		if (configured?.[planId] === priceId) return planId;
	}
	const rows = await exec.query<{ plan_id: string }>(
		"SELECT plan_id FROM plans WHERE stripe_price_id = $1",
		[priceId],
	);
	const found = rows[0]?.plan_id;
	return found && (PLAN_IDS as readonly string[]).includes(found) ? (found as PlanId) : null;
}

/**
 * The run-time billing check for queued/background work: work queued
 * on a paid plan must not finish after the company canceled. Reads
 * the plan FRESH (never the KV cache). A company that never
 * subscribed (no row, or free+active) is fine — free work is allowed;
 * only an explicit cancellation stops the queue. Database failure
 * throws, so the queue retries instead of guessing.
 */
export async function queuedWorkBillingRefusal(
	exec: QueryExecutor,
	orgId: string,
): Promise<string | null> {
	const billing = await getCompanyBilling(exec, orgId);
	if (billing.status === "canceled") {
		return (
			"Refused: this company's subscription was canceled after the work was queued, " +
			"so it was stopped at its run-time billing check instead of finishing on a plan " +
			"the company no longer has. An owner or admin can re-subscribe with upgrade_plan, then queue the work again."
		);
	}
	return null;
}
