import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

/**
 * The UsageCounter Durable Object (step 20) — one per COMPANY.
 *
 * Named org:<orgId> from the VERIFIED tenant context (step 7's
 * tenantObjectName helper, never from tool input), so one company's
 * usage can never count against another's: different name, different
 * object, different storage.
 *
 * It holds one counter per calendar month (key "usage:YYYY-MM", UTC).
 * consume() runs its read-check-write inside blockConcurrencyWhile,
 * so twenty tool calls arriving at once are counted one at a time
 * and cannot slip past the plan limit together — the race a KV
 * counter (eventually consistent) or a read-then-write in Neon
 * without a lock would lose. A refused call does NOT consume a
 * ticket, so retrying after an upgrade is not punished.
 *
 * The plan and its limit live in Neon (migration 0012); this object
 * only counts. The caller passes the company's current limit on each
 * call, so an upgrade takes effect on the very next call with no
 * counter reset.
 */

export interface UsageResult {
	allowed: boolean;
	/** Calls counted this month, including this one when allowed. */
	used: number;
	limit: number;
	/** The month the counter belongs to, YYYY-MM (UTC). */
	period: string;
}

/** The current billing period key, YYYY-MM in UTC. */
export function currentPeriod(now: Date = new Date()): string {
	return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export class UsageCounter extends DurableObject<Env> {
	/**
	 * Spend one of this company's tool calls for the month. Atomic:
	 * the read, the limit check and the write happen with no other
	 * call to this object in between.
	 */
	async consume(limit: number, period: string = currentPeriod()): Promise<UsageResult> {
		return this.ctx.blockConcurrencyWhile(async () => {
			const key = `usage:${period}`;
			const used = (await this.ctx.storage.get<number>(key)) ?? 0;
			if (used >= limit) {
				return { allowed: false, used, limit, period };
			}
			const next = used + 1;
			await this.ctx.storage.put(key, next);
			return { allowed: true, used: next, limit, period };
		});
	}

	/** This month's count without spending a call (get_my_plan). */
	async peek(period: string = currentPeriod()): Promise<number> {
		return (await this.ctx.storage.get<number>(`usage:${period}`)) ?? 0;
	}
}

/**
 * The signed-in company's own UsageCounter, or null when the
 * USAGE_COUNTER binding is not configured. The name comes ONLY from
 * the verified tenant context — org:<orgId>.
 */
export function getUsageCounter(
	env: Env,
	ctx: Pick<TenantContext, "orgId">,
): DurableObjectStub<UsageCounter> | null {
	const namespace = (env as Env & { USAGE_COUNTER?: DurableObjectNamespace<UsageCounter> })
		.USAGE_COUNTER;
	if (!namespace) {
		return null;
	}
	return namespace.get(namespace.idFromName(tenantObjectName({ orgId: ctx.orgId, userId: "" })));
}
