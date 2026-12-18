import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/queries";
import {
	applyStripeEvent,
	createCheckoutSession,
	getCompanyBilling,
	listPlans,
	queuedWorkBillingRefusal,
	usageLimitError,
	verifyStripeSignature,
	DEFAULT_PLANS,
	type StripeEvent,
} from "../src/billing";
import { createImport, parseImportCsv, processImportBatch } from "../src/imports";
import type { TenantContext } from "../src/tenant";

/**
 * Step 20 billing attack tests, in Node against PGlite (a real
 * Postgres engine) with the real migrations including 0012 — the
 * same SQL the Worker runs against Neon. Stripe itself is faked at
 * the fetch boundary; no network, no keys.
 *
 * The six proofs the step README asks for:
 *   1. a non-admin upgrade is refused;
 *   2. a Checkout session recorded against company A cannot change
 *      company B's plan, even when its metadata names B;
 *   3. the same webhook event delivered twice changes the plan once;
 *   4. an older event arriving after a newer one is ignored;
 *   5. concurrent calls cannot pass the usage limit (the Durable
 *      Object half lives in test/billing-workers.test.ts);
 *   6. a cancellation stops queued work at its run-time check.
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";

let exec: QueryExecutor;
let customerId: string;
let productId: string;

const adminA: TenantContext = {
	orgId: ORG_A,
	userId: "user-admin-a",
	role: "admin",
	tier: "shared",
	clientId: "",
};
const memberA: TenantContext = { ...adminA, userId: "user-member-a", role: "member" };

const stripeConfig = {
	secretKey: "sk_test_placeholder",
	priceIds: { pro: "price_pro_test", team: "price_team_test" },
	successUrl: "https://example.com/billing/success",
	cancelUrl: "https://example.com/billing/cancel",
};

/** Fake Stripe: records the form body, returns a fixed session. */
function fakeStripe(sessionId: string) {
	const calls: Array<{ url: string; body: string }> = [];
	const fetchFn = async (url: string, init: RequestInit) => {
		calls.push({ url, body: String(init.body) });
		return Response.json({ id: sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}` });
	};
	return { calls, fetchFn };
}

function checkoutCompleted(
	eventId: string,
	created: number,
	sessionId: string,
	metadataOrg: string,
): StripeEvent {
	return {
		id: eventId,
		type: "checkout.session.completed",
		created,
		data: {
			object: {
				id: sessionId,
				mode: "subscription",
				payment_status: "paid",
				customer: "cus_test_a",
				subscription: "sub_test_a",
				// The attack: metadata naming another company. The
				// webhook must ignore this completely.
				metadata: { org_id: metadataOrg, plan_id: "team" },
			},
		},
	};
}

beforeAll(async () => {
	const db = new PGlite({ extensions: { vector } });
	const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
	for (const file of [
		"0001_staging_flat_sales.sql",
		"0002_normalized_3nf.sql",
		"0003_rls_and_app_role.sql",
		"0004_tenants_and_company_settings.sql",
		"0005_pgvector_policies_and_product_descriptions.sql",
		"0006_company_playbook_settings.sql",
		"0007_bulk_imports.sql",
		"0010_events.sql",
		"0011_audit_log.sql",
		"0012_billing.sql",
	]) {
		await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
	}
	exec = {
		async query<Row extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
			const result = await db.query(sql, params as unknown[]);
			return result.rows as Row[];
		},
		async transaction<T>(run: (tx: QueryExecutor) => Promise<T>): Promise<T> {
			await db.query("BEGIN");
			try {
				const value = await run(exec);
				await db.query("COMMIT");
				return value;
			} catch (error) {
				await db.query("ROLLBACK").catch(() => undefined);
				throw error;
			}
		},
	};
	const customers = await exec.query<{ customer_id: string }>(
		"SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1",
		[ORG_A],
	);
	const products = await exec.query<{ product_id: string }>(
		"SELECT product_id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1",
		[ORG_A],
	);
	customerId = customers[0]!.customer_id;
	productId = products[0]!.product_id;
}, 60_000);

describe("plans and the free default", () => {
	it("seeds free/pro/team with monthly limits", async () => {
		const plans = await listPlans(exec);
		expect(plans.map((p) => p.planId)).toEqual(["free", "pro", "team"]);
		expect(plans[0]!.monthlyToolCallLimit).toBe(1000);
		expect(plans[1]!.monthlyToolCallLimit).toBeGreaterThan(plans[0]!.monthlyToolCallLimit);
		expect(plans[2]!.monthlyToolCallLimit).toBeGreaterThan(plans[1]!.monthlyToolCallLimit);
	});

	it("a company with no billing row is free, never unlimited", async () => {
		const billing = await getCompanyBilling(exec, ORG_A);
		expect(billing.plan.planId).toBe("free");
		expect(billing.status).toBe("active");
		expect(billing.recorded).toBe(false);
	});
});

describe("upgrade: who may, and what gets recorded", () => {
	it("refuses a member who is not an owner or admin", async () => {
		const { fetchFn, calls } = fakeStripe("cs_should_not_exist");
		await expect(
			createCheckoutSession({ exec, ctx: memberA, planId: "pro", stripe: stripeConfig, fetchFn }),
		).rejects.toThrow(/owner or admin only/);
		expect(calls).toHaveLength(0); // Stripe was never even called
	});

	it("an admin creates a session recorded against their own company", async () => {
		const { fetchFn, calls } = fakeStripe("cs_test_a_pro");
		const session = await createCheckoutSession({
			exec,
			ctx: adminA,
			planId: "pro",
			stripe: stripeConfig,
			fetchFn,
		});
		expect(session.url).toContain("checkout.stripe.com");
		expect(calls[0]!.body).toContain("price_pro_test");
		// Recorded against A (the narrow lookup finds A), plan pro.
		const rows = await exec.query<{ org_id: string; plan_id: string }>(
			"SELECT org_id, plan_id FROM billing_lookup_checkout_session($1)",
			["cs_test_a_pro"],
		);
		expect(rows).toEqual([{ org_id: ORG_A, plan_id: "pro" }]);
		// The plan has NOT changed yet — only the webhook changes it.
		expect((await getCompanyBilling(exec, ORG_A)).plan.planId).toBe("free");
	});
});

describe("webhook: the stored record decides, never metadata", () => {
	it("a session recorded against A cannot change B, even if metadata names B", async () => {
		const outcome = await applyStripeEvent(
			exec,
			checkoutCompleted("evt_upgrade_1", 1000, "cs_test_a_pro", ORG_B),
		);
		expect(outcome).toMatchObject({ outcome: "applied", orgId: ORG_A, planId: "pro" });
		expect((await getCompanyBilling(exec, ORG_A)).plan.planId).toBe("pro");
		// B untouched: still implicit free, despite the metadata.
		const billingB = await getCompanyBilling(exec, ORG_B);
		expect(billingB.plan.planId).toBe("free");
		expect(billingB.recorded).toBe(false);
	});

	it("the same event delivered twice changes the plan once", async () => {
		const outcome = await applyStripeEvent(
			exec,
			checkoutCompleted("evt_upgrade_1", 1000, "cs_test_a_pro", ORG_B),
		);
		expect(outcome.outcome).toBe("duplicate");
		expect((await getCompanyBilling(exec, ORG_A)).plan.planId).toBe("pro");
	});

	it("an unknown session changes nothing", async () => {
		const outcome = await applyStripeEvent(
			exec,
			checkoutCompleted("evt_unknown", 1100, "cs_never_recorded", ORG_A),
		);
		expect(outcome.outcome).toBe("unknown-session");
		expect((await getCompanyBilling(exec, ORG_A)).plan.planId).toBe("pro");
	});
});

describe("cancellation, out-of-order events, and queued work", () => {
	it("a cancellation returns the company to free/canceled", async () => {
		const outcome = await applyStripeEvent(exec, {
			id: "evt_cancel_1",
			type: "customer.subscription.deleted",
			created: 2000,
			data: { object: { id: "sub_test_a", customer: "cus_test_a" } },
		});
		expect(outcome).toMatchObject({ outcome: "applied", orgId: ORG_A, planId: "free", status: "canceled" });
		const billing = await getCompanyBilling(exec, ORG_A);
		expect(billing.plan.planId).toBe("free");
		expect(billing.status).toBe("canceled");
	});

	it("an older event arriving after the cancellation does not undo it", async () => {
		// A late redelivery of the upgrade under a NEW event id but an
		// OLDER created timestamp than the cancellation.
		const outcome = await applyStripeEvent(
			exec,
			checkoutCompleted("evt_upgrade_late", 1500, "cs_test_a_pro", ORG_A),
		);
		expect(outcome.outcome).toBe("stale");
		const billing = await getCompanyBilling(exec, ORG_A);
		expect(billing.plan.planId).toBe("free");
		expect(billing.status).toBe("canceled");
	});

	it("queued import work stops at its run-time billing check after cancellation", async () => {
		const csv = `order_date,customer_id,product_id,quantity\n2026-03-01,${customerId},${productId},1`;
		const importId = await createImport(exec, ORG_A, adminA.userId, 1);
		const result = await processImportBatch(
			exec,
			{
				envelope: { orgId: ORG_A, userId: adminA.userId, requestId: "req-billing" },
				tier: "shared",
				importId,
				rows: parseImportCsv(csv),
			},
			{
				checkMembership: async () => true,
				checkBilling: (orgId) => queuedWorkBillingRefusal(exec, orgId),
			},
		);
		expect(result.outcome).toBe("refused");
		expect(result.rowsDone).toBe(0);
		expect(result.rowsFailed).toBe(1);
		// And company B (never subscribed, free+active) is not refused.
		expect(await queuedWorkBillingRefusal(exec, ORG_B)).toBeNull();
	});
});

describe("subscription lifecycle (payment_status, recovery, plan change)", () => {
	it("an unpaid completed session grants nothing; async payment success then applies", async () => {
		const { fetchFn } = fakeStripe("cs_test_a_pro2");
		await createCheckoutSession({ exec, ctx: adminA, planId: "pro", stripe: stripeConfig, fetchFn });
		const unpaid = checkoutCompleted("evt_unpaid_1", 3000, "cs_test_a_pro2", ORG_A);
		unpaid.data.object.payment_status = "unpaid";
		unpaid.data.object.subscription = "sub_test_a2";
		expect((await applyStripeEvent(exec, unpaid)).outcome).toBe("ignored");
		expect((await getCompanyBilling(exec, ORG_A)).plan.planId).toBe("free");
		// Not ledger-recorded as applied: the async success can apply.
		const paid: StripeEvent = {
			id: "evt_async_paid_1",
			type: "checkout.session.async_payment_succeeded",
			created: 3100,
			data: {
				object: {
					id: "cs_test_a_pro2",
					mode: "subscription",
					payment_status: "paid",
					customer: "cus_test_a",
					subscription: "sub_test_a2",
				},
			},
		};
		expect(await applyStripeEvent(exec, paid)).toMatchObject({
			outcome: "applied",
			planId: "pro",
			status: "active",
		});
	});

	it("invoice.payment_failed -> past_due, invoice.payment_succeeded recovers to active", async () => {
		const failed: StripeEvent = {
			id: "evt_inv_failed_1",
			type: "invoice.payment_failed",
			created: 3200,
			data: { object: { id: "in_1", customer: "cus_test_a", subscription: "sub_test_a2" } },
		};
		expect(await applyStripeEvent(exec, failed)).toMatchObject({ outcome: "applied", status: "past_due" });
		expect((await getCompanyBilling(exec, ORG_A)).status).toBe("past_due");
		const succeeded: StripeEvent = {
			id: "evt_inv_paid_1",
			type: "invoice.payment_succeeded",
			created: 3300,
			data: { object: { id: "in_1", customer: "cus_test_a", subscription: "sub_test_a2" } },
		};
		expect(await applyStripeEvent(exec, succeeded)).toMatchObject({
			outcome: "applied",
			planId: "pro",
			status: "active",
		});
	});

	it("subscription.updated maps the price id to a plan change; duplicate + older events ignored", async () => {
		const updated: StripeEvent = {
			id: "evt_sub_updated_1",
			type: "customer.subscription.updated",
			created: 3400,
			data: {
				object: {
					id: "sub_test_a2",
					customer: "cus_test_a",
					status: "active",
					current_period_end: 1_800_000_000,
					items: { data: [{ price: { id: "price_team_test" } }] },
					metadata: { org_id: ORG_B, plan_id: "free" },
				},
			},
		};
		const priceIds = { pro: "price_pro_test", team: "price_team_test" };
		expect(await applyStripeEvent(exec, updated, { priceIds })).toMatchObject({
			outcome: "applied",
			orgId: ORG_A,
			planId: "team",
			status: "active",
		});
		expect((await applyStripeEvent(exec, updated, { priceIds })).outcome).toBe("duplicate");
		const olderFailed: StripeEvent = {
			id: "evt_inv_failed_old",
			type: "invoice.payment_failed",
			created: 3350,
			data: { object: { id: "in_0", customer: "cus_test_a", subscription: "sub_test_a2" } },
		};
		expect((await applyStripeEvent(exec, olderFailed)).outcome).toBe("stale");
		expect((await getCompanyBilling(exec, ORG_A)).status).toBe("active");
		// Unknown subscription changes nothing.
		const unknown: StripeEvent = {
			id: "evt_sub_unknown",
			type: "customer.subscription.updated",
			created: 3450,
			data: { object: { id: "sub_never_recorded", status: "active" } },
		};
		expect((await applyStripeEvent(exec, unknown)).outcome).toBe("unknown-session");
	});

	it("cancel_at_period_end keeps the plan; an expired session grants nothing", async () => {
		const cancelling: StripeEvent = {
			id: "evt_sub_cancelling",
			type: "customer.subscription.updated",
			created: 3500,
			data: {
				object: {
					id: "sub_test_a2",
					customer: "cus_test_a",
					status: "active",
					cancel_at_period_end: true,
					current_period_end: 1_800_000_000,
					items: { data: [{ price: { id: "price_team_test" } }] },
				},
			},
		};
		expect(
			await applyStripeEvent(exec, cancelling, {
				priceIds: { pro: "price_pro_test", team: "price_team_test" },
			}),
		).toMatchObject({ outcome: "applied", planId: "team", status: "active" });

		const { fetchFn } = fakeStripe("cs_test_a_expired");
		await createCheckoutSession({ exec, ctx: adminA, planId: "pro", stripe: stripeConfig, fetchFn });
		const expired: StripeEvent = {
			id: "evt_session_expired",
			type: "checkout.session.expired",
			created: 3700,
			data: { object: { id: "cs_test_a_expired", mode: "subscription", payment_status: "unpaid" } },
		};
		expect((await applyStripeEvent(exec, expired)).outcome).toBe("ignored");
		expect((await getCompanyBilling(exec, ORG_A)).plan.planId).toBe("team");
		// An older completion redelivery cannot apply after expiry.
		const lateCompleted = checkoutCompleted("evt_expired_late", 3650, "cs_test_a_expired", ORG_A);
		expect((await applyStripeEvent(exec, lateCompleted)).outcome).toBe("stale");
		expect((await getCompanyBilling(exec, ORG_A)).plan.planId).toBe("team");
	});

	it("a canceled subscription is not resurrected by a later invoice payment", async () => {
		const deleted: StripeEvent = {
			id: "evt_cancel_2",
			type: "customer.subscription.deleted",
			created: 3800,
			data: { object: { id: "sub_test_a2", customer: "cus_test_a" } },
		};
		expect(await applyStripeEvent(exec, deleted)).toMatchObject({
			outcome: "applied",
			planId: "free",
			status: "canceled",
		});
		const finalInvoice: StripeEvent = {
			id: "evt_inv_final",
			type: "invoice.payment_succeeded",
			created: 3900,
			data: { object: { id: "in_final", customer: "cus_test_a", subscription: "sub_test_a2" } },
		};
		expect((await applyStripeEvent(exec, finalInvoice)).outcome).toBe("ignored");
		const billing = await getCompanyBilling(exec, ORG_A);
		expect(billing.plan.planId).toBe("free");
		expect(billing.status).toBe("canceled");
	});
});

describe("webhook signature verification", () => {
	async function sign(payload: string, secret: string, timestamp: number): Promise<string> {
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const mac = await crypto.subtle.sign(
			"HMAC",
			key,
			new TextEncoder().encode(`${timestamp}.${payload}`),
		);
		const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
		return `t=${timestamp},v1=${hex}`;
	}

	it("accepts a correctly signed, fresh payload", async () => {
		const payload = JSON.stringify({ id: "evt_sig" });
		const now = Math.floor(Date.now() / 1000);
		const header = await sign(payload, "whsec_test", now);
		expect(
			await verifyStripeSignature({ payload, signatureHeader: header, webhookSecret: "whsec_test" }),
		).toBe(true);
	});

	it("refuses a tampered payload, a wrong secret, and a stale timestamp", async () => {
		const payload = JSON.stringify({ id: "evt_sig" });
		const now = Math.floor(Date.now() / 1000);
		const header = await sign(payload, "whsec_test", now);
		expect(
			await verifyStripeSignature({ payload: payload + " ", signatureHeader: header, webhookSecret: "whsec_test" }),
		).toBe(false);
		expect(
			await verifyStripeSignature({ payload, signatureHeader: header, webhookSecret: "whsec_other" }),
		).toBe(false);
		const stale = await sign(payload, "whsec_test", now - 3600);
		expect(
			await verifyStripeSignature({ payload, signatureHeader: stale, webhookSecret: "whsec_test" }),
		).toBe(false);
		expect(
			await verifyStripeSignature({ payload, signatureHeader: null, webhookSecret: "whsec_test" }),
		).toBe(false);
	});
});

describe("the limit message", () => {
	it("is recoverable and links outside the chat when promotion is on", () => {
		const message = usageLimitError({
			plan: DEFAULT_PLANS.free,
			used: 1000,
			period: "2026-12",
			upgradeUrl: "https://example.com/billing/upgrade",
		});
		expect(message).toContain("Monthly usage limit reached");
		expect(message).toContain("https://example.com/billing/upgrade");
		expect(message).toContain("get_my_plan");
	});

	it("shows no upgrade link or promotion for a ChatGPT listing", () => {
		const message = usageLimitError({
			plan: DEFAULT_PLANS.free,
			used: 1000,
			period: "2026-12",
			upgradeUrl: null,
		});
		expect(message).toContain("Monthly usage limit reached");
		expect(message).not.toContain("http");
		expect(message.toLowerCase()).not.toContain("upgrade_plan");
	});
});
