/**
 * The Better Auth secret, fail-closed.
 *
 * There is deliberately NO fallback value in the code: a committed
 * default would be a publicly known signing secret the moment the
 * real binding was missing. If BETTER_AUTH_SECRET is absent the
 * Worker refuses to build the auth instance and says so, instead of
 * silently running production auth on a known value. Set it with
 * `wrangler secret put BETTER_AUTH_SECRET` for the deployed Worker,
 * or in the git-ignored `.dev.vars` for local development. The
 * offline test suite injects a clearly labelled test-only value
 * through the Miniflare bindings in vitest.config.ts — that value
 * exists only inside the test runtime, never in deployed code.
 */
export function requireBetterAuthSecret(secret: string | undefined): string {
	if (!secret || secret.trim().length === 0) {
		throw new Error(
			"BETTER_AUTH_SECRET is not set. Refusing to start auth without it " +
			"(there is no fallback secret). Set it with " +
			"`wrangler secret put BETTER_AUTH_SECRET`, or in .dev.vars locally.",
		);
	}
	return secret;
}
