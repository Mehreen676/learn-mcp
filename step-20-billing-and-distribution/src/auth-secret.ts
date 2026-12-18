/**
 * Fail-closed auth secret (audit fix A).
 *
 * There is deliberately NO committed fallback secret: a Worker
 * deployed without BETTER_AUTH_SECRET must refuse to sign/verify
 * auth data rather than silently using a value anyone can read in
 * the repo. Local development sets the secret in .dev.vars (see
 * .dev.vars.example); the offline test suite injects a test-only
 * value through vitest.config.ts Miniflare bindings.
 */
export function requireAuthSecret(secret: string | undefined): string {
	if (!secret || secret.trim().length === 0) {
		throw new Error(
			"BETTER_AUTH_SECRET is not set on this server, so sign-in is refused (fail closed). " +
			"Set it with `wrangler secret put BETTER_AUTH_SECRET` in production, or in .dev.vars for local development, then redeploy/restart.",
		);
	}
	return secret;
}
