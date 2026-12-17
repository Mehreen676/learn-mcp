import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { UsageCounter } from "../src/usage-counter";

/**
 * Step 20 usage-counter tests, in the Workers runtime against the
 * real UsageCounter Durable Object binding from wrangler.jsonc.
 *
 * The proof that matters: twenty calls at once cannot pass a limit
 * of five — the object counts them one at a time
 * (blockConcurrencyWhile), so exactly five are allowed. And the
 * counter is per company: org:<orgId> names a different object for
 * every company, so one company's usage never counts against
 * another's.
 */

function counterFor(orgId: string): DurableObjectStub<UsageCounter> {
	const namespace = (
		env as Env & { USAGE_COUNTER: DurableObjectNamespace<UsageCounter> }
	).USAGE_COUNTER;
	return namespace.get(namespace.idFromName(`org:${orgId}`));
}

describe("UsageCounter Durable Object", () => {
	// Warm the Worker/DO cold start once (the bundle is large; the
	// other Workers suites do the same in their 60s beforeAll).
	beforeAll(async () => {
		await counterFor("org-billing-warmup").consume(1, "2026-12");
	}, 60_000);

	it("twenty concurrent calls cannot pass a limit of five", async () => {
		const counter = counterFor("org-billing-concurrent");
		const results = await Promise.all(
			Array.from({ length: 20 }, () => counter.consume(5, "2026-12")),
		);
		expect(results.filter((r) => r.allowed)).toHaveLength(5);
		expect(results.filter((r) => !r.allowed)).toHaveLength(15);
		// Refused calls spent nothing: the count is exactly the limit.
		expect(await counter.peek("2026-12")).toBe(5);
	}, 60_000);

	it("one company's usage never counts against another's", async () => {
		const a = counterFor("org-billing-a");
		const b = counterFor("org-billing-b");
		for (let i = 0; i < 3; i++) {
			expect((await a.consume(3, "2026-12")).allowed).toBe(true);
		}
		expect((await a.consume(3, "2026-12")).allowed).toBe(false);
		// B is untouched by A's limit.
		expect(await b.peek("2026-12")).toBe(0);
		expect((await b.consume(3, "2026-12")).allowed).toBe(true);
	}, 60_000);

	it("a new month starts from zero", async () => {
		const counter = counterFor("org-billing-months");
		expect((await counter.consume(1, "2026-12")).allowed).toBe(true);
		expect((await counter.consume(1, "2026-12")).allowed).toBe(false);
		expect((await counter.consume(1, "2027-01")).allowed).toBe(true);
	}, 60_000);
});
