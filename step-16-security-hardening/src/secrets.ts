/**
 * Fail-closed secret access. There is deliberately NO committed
 * fallback value: a missing secret is a deployment error and the
 * server refuses to serve auth/confirmation paths until it is set
 * (`wrangler secret put <NAME>` in production, `.dev.vars` locally,
 * Miniflare bindings in the offline test suite). The error names
 * the missing variable only — never any value.
 */
export function requireSecret(value: string | undefined, name: string): string {
	if (!value) {
		throw new Error(
			`Server misconfiguration: ${name} is not set. Refusing to start auth with a fallback secret — set it with \`wrangler secret put ${name}\` (or in .dev.vars for local development) and redeploy.`,
		);
	}
	return value;
}
