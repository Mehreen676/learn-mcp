/**
 * The CIMD (Client ID Metadata Documents) transport for Cloudflare
 * Workers.
 *
 * Better Auth's `cimd()` plugin must fetch client metadata documents
 * (for example ChatGPT's https://chatgpt.com/oauth/client.json) and
 * discovery-owned resources such as a client's `jwks_uri`. The plugin
 * requires the application to supply that fetch, with a strict safety
 * contract: the URL must be HTTPS, and redirects must never be followed
 * automatically — a redirect could bounce the fetch to an internal or
 * unrelated address (SSRF), and the plugin itself decides what a
 * redirect means.
 *
 * The Node transport (`@better-auth/cimd/node`) additionally pins DNS
 * answers, which the Workers runtime cannot do: Workers' `fetch`
 * resolves and connects internally. This Workers transport therefore
 * implements everything that CAN be enforced at the fetch boundary:
 *
 * - HTTPS only.
 * - IP-literal hosts that are loopback, private, link-local or otherwise
 *   special-use (RFC 6890) are refused before any fetch happens.
 * - `redirect: "manual"`, and any 301/302/303/307/308 response is turned
 *   into an error instead of being returned or followed.
 * - A 304 Not Modified response is passed through untouched: the plugin
 *   revalidates a cached metadata document with `If-None-Match`, and a
 *   304 is its "still fresh" answer, not a redirect.
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** True for IPv4 literals in loopback / private / link-local / reserved ranges. */
function isSpecialUseIpv4(host: string): boolean {
	const parts = host.split(".").map((part) => Number(part));
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
		return false; // not an IPv4 literal at all
	}
	const [a, b] = parts;
	return (
		a === 0 || // 0.0.0.0/8 "this host on this network"
		a === 10 || // 10.0.0.0/8 private
		a === 127 || // 127.0.0.0/8 loopback
		(a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 shared address space
		(a === 169 && b === 254) || // 169.254.0.0/16 link-local
		(a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
		(a === 192 && b === 168) || // 192.168.0.0/16 private
		(a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
		a >= 240 // 240.0.0.0/4 reserved + 255.255.255.255 broadcast
	);
}

function isSpecialUseHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (isSpecialUseIpv4(host)) return true;
	// IPv6 literals: refuse loopback, link-local, unique-local and unspecified.
	if (host.startsWith("[")) {
		const inner = host.slice(1, -1);
		return (
			inner === "::1" ||
			inner === "::" ||
			inner.startsWith("fe8") ||
			inner.startsWith("fe9") ||
			inner.startsWith("fea") ||
			inner.startsWith("feb") ||
			inner.startsWith("fc") ||
			inner.startsWith("fd")
		);
	}
	return false;
}

export async function fetchClientMetadataResource(
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
	if (url.protocol !== "https:") {
		throw new Error(`CIMD metadata fetch refused: only HTTPS URLs are allowed (got ${url.protocol})`);
	}
	if (isSpecialUseHost(url.hostname)) {
		throw new Error(`CIMD metadata fetch refused: ${url.hostname} is a special-use address`);
	}
	const response = await fetch(url, { ...init, redirect: "manual" });
	if (REDIRECT_STATUSES.has(response.status)) {
		throw new Error(
			`CIMD metadata fetch refused: ${url.href} answered with a redirect (HTTP ${response.status}), and redirects are never followed`,
		);
	}
	// Every other status — including 304 Not Modified, which the plugin
	// relies on when revalidating a cached document — passes through.
	return response;
}
