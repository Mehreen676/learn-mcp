import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import {
	AddToDraftInputSchema,
	DRAFT_TTL_MS,
	RATE_LIMIT_MAX_CALLS,
	RATE_LIMIT_WINDOW_MS,
	MAX_DRAFT_LINES,
	MAX_DRAFT_QUANTITY,
	rateLimitError,
	type AddToDraftInput,
	type DraftOrder,
	type DraftStore,
	type RateLimitResult,
} from "./draft";
import { tenantObjectName, type TenantContext } from "./tenant";

/**
 * The UserState Durable Object (step 11) — one per signed-in user.
 *
 * A Durable Object is one named instance of a class with its own
 * storage, and every request for that name reaches the same object,
 * so its reads and writes are strongly consistent: two parallel
 * write-tool calls cannot both read a stale rate-limit count, and a
 * draft built over several tool calls is never half-seen. That is
 * what Workers KV cannot promise (briefly out of date) and what
 * Neon should not be asked to do (a draft and a counter are not
 * business records).
 *
 * The object is named org:<orgId>:user:<userId> — built ONLY from
 * the verified tenant context (step 7's tenantObjectName helper),
 * never from tool input. Two users with the same user id in
 * different companies get different names, hence different objects.
 * The /mcp handler stays stateless (createMcpHandler): the object
 * holds the state behind the verified user id, not an MCP session —
 * unlike the deprecated McpAgent pattern of one object per session.
 *
 * State kept here, and only here:
 *   - "draft": the user's draft order (or nothing when empty);
 *   - "draftTouchedAt": when the draft was last changed;
 *   - "rateLimit": { windowStart, count } for this minute's writes.
 *
 * An alarm, set 24 hours out on every draft change, clears a draft
 * left untouched for a day. When no requests arrive the object is
 * unloaded by the runtime; its storage stays, and the next request
 * for its name wakes the same object with the same stored state.
 */

interface RateLimitState {
	windowStart: number;
	count: number;
}

export class UserState extends DurableObject<Env> {
	/** Storage keys, kept in one place so no method invents its own. */
	private static readonly DRAFT_KEY = "draft";
	private static readonly TOUCHED_KEY = "draftTouchedAt";
	private static readonly RATE_LIMIT_KEY = "rateLimit";
	private static readonly EVENT_SUBS_KEY = "eventSubscriptions";
	private static readonly LAST_THRESHOLD_KEY = "lastThresholdEventId";
	private static readonly SEEN_EVENTS_KEY = "seenEventIds";
	private static readonly CONFIRMATION_NONCES_KEY = "consumedConfirmationNonces";

	// --- Draft -----------------------------------------------------------------

	/** The user's current draft, or null when they have none. */
	async getDraft(): Promise<DraftOrder | null> {
		const draft = await this.ctx.storage.get<DraftOrder>(UserState.DRAFT_KEY);
		return draft ?? null;
	}

	/**
	 * Add one product to the draft (merging with an existing line for
	 * the same product). The first item of a draft must name the
	 * customer; later items keep the draft's customer unless a
	 * different one is named — and a different customer is refused,
	 * because one draft is one order for one customer.
	 */
	async addToDraft(input: AddToDraftInput): Promise<DraftOrder> {
		// blockConcurrencyWhile makes the read-check-write below
		// atomic: while this call awaits storage, no other call to
		// this object can slip in between the read and the write and
		// overwrite the merge. (A single storage call is atomic; a
		// read followed by a write is not, without this.)
		return this.ctx.blockConcurrencyWhile(async () => {
			let parsed: z.infer<typeof AddToDraftInputSchema>;
			try {
				parsed = AddToDraftInputSchema.parse(input);
			} catch (error) {
				throw new Error(
					`Invalid draft item: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const existing = await this.getDraft();
			let draft: DraftOrder;
			if (!existing) {
				if (!parsed.customerId) {
					throw new Error(
						"A draft needs a customer first: call add_to_draft with a customerId for the first item, then add more items without one.",
					);
				}
				draft = {
					customerId: parsed.customerId,
					orderDate: parsed.orderDate ?? null,
					items: [],
				};
			} else {
				draft = existing;
				if (parsed.customerId && parsed.customerId !== draft.customerId) {
					throw new Error(
						`This draft is already for customer ${draft.customerId}. A draft is one order for one customer — clear it with clear_draft first, then start a draft for ${parsed.customerId}.`,
					);
				}
				if (parsed.orderDate) {
					draft.orderDate = parsed.orderDate;
				}
			}
			const line = draft.items.find((item) => item.productId === parsed.productId);
			if (line) {
				const merged = line.quantity + parsed.quantity;
				if (merged > MAX_DRAFT_QUANTITY) {
					throw new Error(
						`Product ${parsed.productId} would reach ${merged} units in this draft, over the 1000-unit limit for one order line. Lower the quantity or submit the draft first.`,
					);
				}
				line.quantity = merged;
			} else {
				if (draft.items.length >= MAX_DRAFT_LINES) {
					throw new Error(
						`A draft holds at most ${MAX_DRAFT_LINES} different products. Submit this draft first, then start a new one.`,
					);
				}
				draft.items.push({ productId: parsed.productId, quantity: parsed.quantity });
			}
			await this.putDraft(draft);
			return draft;
		});
	}

	/** Remove the draft entirely (and its clean-up alarm with it). */
	async clearDraft(): Promise<void> {
		const hadDraft = (await this.getDraft()) !== null;
		await this.ctx.storage.delete(UserState.DRAFT_KEY);
		await this.ctx.storage.delete(UserState.TOUCHED_KEY);
		if (hadDraft) {
			// The alarm was set when the draft was last touched; no
			// draft, no alarm to fire.
			await this.ctx.storage.deleteAlarm();
		}
	}

	/**
	 * Store the draft and stamp it touched: the alarm is (re)set 24
	 * hours out, so a draft left untouched for a day is cleared.
	 */
	private async putDraft(draft: DraftOrder): Promise<void> {
		const now = Date.now();
		await this.ctx.storage.put(UserState.DRAFT_KEY, draft);
		await this.ctx.storage.put(UserState.TOUCHED_KEY, now);
		await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
	}

	// --- Rate limit ------------------------------------------------------------

	/**
	 * One write-tool call's ticket: at most RATE_LIMIT_MAX_CALLS per
	 * user per minute, counted in a fixed window. Because every
	 * request for this user reaches THIS object, and the object runs
	 * one request at a time, two truly simultaneous calls cannot both
	 * slip past the limit — the count is read, checked and written
	 * with nothing in between. A refused call does NOT consume a
	 * ticket; a call that later fails validation still does, because
	 * the check runs before the tool's own work.
	 */
	async checkRateLimit(nowMs: number = Date.now()): Promise<RateLimitResult> {
		// The read-check-write runs inside blockConcurrencyWhile, so
		// two truly simultaneous calls cannot both read the same
		// count and both pass: the second waits, then reads the
		// count the first one wrote.
		return this.ctx.blockConcurrencyWhile(async () => {
			const stored = await this.ctx.storage.get<RateLimitState>(UserState.RATE_LIMIT_KEY);
			let state: RateLimitState =
				stored && nowMs - stored.windowStart < RATE_LIMIT_WINDOW_MS
					? stored
					: { windowStart: nowMs, count: 0 };
			if (state.count >= RATE_LIMIT_MAX_CALLS) {
				return {
					allowed: false,
					retryAfterMs: state.windowStart + RATE_LIMIT_WINDOW_MS - nowMs,
					remaining: 0,
				};
			}
			state = { windowStart: state.windowStart, count: state.count + 1 };
			await this.ctx.storage.put(UserState.RATE_LIMIT_KEY, state);
			return {
				allowed: true,
				retryAfterMs: 0,
				remaining: RATE_LIMIT_MAX_CALLS - state.count,
			};
		});
	}

	// --- Event subscriptions (step 15) -----------------------------------------
	// The user's own copy of their event choices, mirrored from the
	// event_subscriptions table (the fan-out index) so per-user
	// state stays strongly consistent here. Also the last
	// threshold event delivered to this user and a bounded seen-set
	// of event ids, so a duplicate delivery is ignored client-side
	// too, not only in the Neon delivery ledger.

	async setEventSubscriptions(names: string[]): Promise<string[]> {
		await this.ctx.storage.put(UserState.EVENT_SUBS_KEY, names);
		return names;
	}

	async getEventSubscriptions(): Promise<string[]> {
		return (await this.ctx.storage.get<string[]>(UserState.EVENT_SUBS_KEY)) ?? [];
	}

	/** Record a delivered event; returns false when already seen. */
	async recordDeliveredEvent(eventId: string, name: string): Promise<boolean> {
		return this.ctx.blockConcurrencyWhile(async () => {
			const seen = (await this.ctx.storage.get<string[]>(UserState.SEEN_EVENTS_KEY)) ?? [];
			if (seen.includes(eventId)) return false;
			seen.push(eventId);
			await this.ctx.storage.put(UserState.SEEN_EVENTS_KEY, seen.slice(-200));
			if (name === "sales.threshold_reached") {
				await this.ctx.storage.put(UserState.LAST_THRESHOLD_KEY, eventId);
			}
			return true;
		});
	}

	async getLastThresholdEventId(): Promise<string | null> {
		return (await this.ctx.storage.get<string>(UserState.LAST_THRESHOLD_KEY)) ?? null;
	}

	// --- Confirmation single-use (step 16) ------------------------------------
	// Sealed confirmation tokens carry a nonce; consuming it here
	// (atomic read-check-write in this user's own object) makes each
	// token single-use inside its five-minute window. Entries are
	// pruned after ten minutes and capped, so storage stays tiny.

	/** Consume a confirmation nonce; false when already used. */
	async consumeConfirmationNonce(nonce: string, nowMs: number = Date.now()): Promise<boolean> {
		return this.ctx.blockConcurrencyWhile(async () => {
			const stored =
				(await this.ctx.storage.get<Array<{ nonce: string; expiresAt: number }>>(
					UserState.CONFIRMATION_NONCES_KEY,
				)) ?? [];
			const live = stored.filter((entry) => entry.expiresAt > nowMs);
			if (live.some((entry) => entry.nonce === nonce)) return false;
			live.push({ nonce, expiresAt: nowMs + 10 * 60 * 1000 });
			await this.ctx.storage.put(
				UserState.CONFIRMATION_NONCES_KEY,
				live.slice(-50),
			);
			return true;
		});
	}

	// --- Alarm -----------------------------------------------------------------

	/**
	 * The alarm's work, split out so tests can call it directly with
	 * a chosen "now": clear the draft when it has been untouched for
	 * DRAFT_TTL_MS. Returns true when a draft was cleared.
	 */
	async expireStaleDraft(nowMs: number): Promise<boolean> {
		return this.ctx.blockConcurrencyWhile(async () => {
			const draft = await this.getDraft();
			const touchedAt = await this.ctx.storage.get<number>(UserState.TOUCHED_KEY);
			if (!draft || touchedAt === undefined) {
				return false;
			}
			if (nowMs - touchedAt < DRAFT_TTL_MS) {
				return false;
			}
			await this.clearDraft();
			return true;
		});
	}

	/** The runtime fires this when the alarm set by putDraft goes off. */
	async alarm(): Promise<void> {
		await this.expireStaleDraft(Date.now());
	}

	// --- Inspection (tests and debugging) ---------------------------------------

	/** The user's whole state in one read — draft, touch time, rate count. */
	async getState(): Promise<{
		draft: DraftOrder | null;
		draftTouchedAt: number | null;
		rateLimit: RateLimitState | null;
	}> {
		return {
			draft: await this.getDraft(),
			draftTouchedAt: (await this.ctx.storage.get<number>(UserState.TOUCHED_KEY)) ?? null,
			rateLimit: (await this.ctx.storage.get<RateLimitState>(UserState.RATE_LIMIT_KEY)) ?? null,
		};
	}
}

/**
 * The DraftStore the tool handlers use: a thin wrapper around the
 * stub for the caller's own object. The stub's RPC methods are the
 * object's methods above — no fetch handler, no hand-rolled
 * protocol.
 */
export class DurableObjectDraftStore implements DraftStore {
	constructor(private readonly stub: DurableObjectStub<UserState>) {}

	getDraft(): Promise<DraftOrder | null> {
		return this.stub.getDraft();
	}

	addToDraft(input: AddToDraftInput): Promise<DraftOrder> {
		return this.stub.addToDraft(input);
	}

	clearDraft(): Promise<void> {
		return this.stub.clearDraft();
	}

	checkRateLimit(nowMs?: number): Promise<RateLimitResult> {
		return this.stub.checkRateLimit(nowMs);
	}

	consumeConfirmationNonce(nonce: string): Promise<boolean> {
		return this.stub.consumeConfirmationNonce(nonce);
	}
}

/**
 * The signed-in user's own UserState object, or null when the
 * USER_STATE binding is not configured (local runs without the
 * migration applied). The name comes ONLY from the verified tenant
 * context — org:<orgId>:user:<userId> — never from tool input.
 */
export function getUserStateStore(
	env: Env,
	ctx: TenantContext,
): DraftStore | null {
	const namespace = env.USER_STATE;
	if (!namespace) {
		return null;
	}
	const id = namespace.idFromName(tenantObjectName(ctx, { userScoped: true }));
	return new DurableObjectDraftStore(namespace.get(id));
}

/** Re-exported for the tool handlers: the refused-call error text. */
export { rateLimitError };
