import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, organization } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/d1";
import { asc, eq } from "drizzle-orm";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import * as schema from "./auth-schema";
import { fetchClientMetadataResource } from "./cimd-fetch";

/**
 * Step 07: Better Auth as the MCP server's OAuth authorization server.
 *
 * One `betterAuth` instance is built per request from the Worker's
 * bindings (D1 for auth data, the public base URL, and the secret),
 * because Workers bindings only exist while a request is being served.
 * The instance is stateless configuration — all state lives in D1.
 *
 * What is configured here, and why:
 *
 * - D1 (through Drizzle) is the auth database: users, sessions,
 *   accounts, verifications, organizations/members/invitations, the
 *   JWKS signing keys and every OAuth table the MCP plugin needs. D1 is
 *   used ONLY for auth data; the notes stay in Workers KV.
 * - Email + password sign-in is enabled: it is the sign-in the built-in
 *   `/sign-in` page uses when a client sends a user here during the
 *   OAuth flow. (SSO for a client company would be added later with the
 *   `@better-auth/sso` plugin; it is not part of this step.)
 * - `organization()` — every user belongs to a company (a tenant) with
 *   a role. A database hook creates a personal company, with the user
 *   as its `admin`, the moment a user is created, so nobody can ever
 *   sign in without a company. `creatorRole: "admin"` keeps the roles
 *   on this server to the two this step uses: `member` and `admin`.
 * - `jwt()` — required by the MCP plugin: it provides the stable
 *   signing key (stored in the `jwks` table) that signs the OAuth
 *   access tokens, and the `/jwks` endpoint resource servers verify
 *   them against. Its own `/token` route is disabled (`disabledPaths`)
 *   and it must not set a session JWT header
 *   (`disableSettingJwtHeader`), exactly as the MCP plugin docs say.
 * - `mcp()` from `@better-auth/mcp` — this IS the OAuth server (do not
 *   add `oauthProvider()` as well). It is given the canonical MCP
 *   resource identifier (`<base URL>/mcp`): issued access tokens are
 *   audience-bound to it, and it serves the RFC 9728 protected-resource
 *   metadata clients discover after a 401. Dynamic Client Registration
 *   is enabled explicitly, as the fallback the current spec still
 *   allows for clients that do not use CIMD.
 * - `cimd()` from `@better-auth/cimd` — Client ID Metadata Documents,
 *   the registration the 2026-07-28 MCP spec prefers: the client's ID
 *   is a URL to its own description (ChatGPT connects this way, with
 *   https://chatgpt.com/oauth/client.json). Claude.ai connects with
 *   Dynamic Client Registration instead, which is why DCR stays on as
 *   the fallback. The fetch transport is our own Workers-safe one (see
 *   cimd-fetch.ts): HTTPS only, no redirects, 304 passes through.
 * - A claims contribution (`extensions`) adds an `org_id` claim to
 *   every access token at issuance time: the company the user chose
 *   when they connected — their session's active organization, or
 *   their personal company when none was chosen. Because the claim is
 *   inside the signed token, the MCP route can trust it: the company
 *   always comes from the VERIFIED TOKEN, never from a tool argument.
 *   Roles are deliberately NOT put in the token — they can change, so
 *   the MCP route looks the role up in the `member` table on every
 *   request instead.
 */

export interface AuthConfig {
	/** The AUTH_DB D1 binding. */
	db: D1Database;
	/** Public base URL of this Worker, e.g. https://…workers.dev (no trailing slash). */
	baseURL: string;
	/** BETTER_AUTH_SECRET. */
	secret: string;
}

/** The canonical MCP resource identifier for this Worker. */
export function mcpResource(baseURL: string): string {
	return `${baseURL.replace(/\/$/, "")}/mcp`;
}

export function createAuth(config: AuthConfig) {
	const db = drizzle(config.db, { schema });
	const resource = mcpResource(config.baseURL);

	return betterAuth({
		appName: "Learn MCP Step 07",
		baseURL: config.baseURL,
		secret: config.secret,
		database: drizzleAdapter(db, { provider: "sqlite", schema }),
		emailAndPassword: { enabled: true },
		// The jwt plugin's own /token route must stay off: session JWTs
		// share the access tokens' signing key, and the MCP docs require
		// this route disabled so a session JWT can never be mistaken for
		// an OAuth access token.
		disabledPaths: ["/token"],
		databaseHooks: {
			user: {
				create: {
					// A personal company on first sign-in: the moment a
					// user exists, they belong to a company as its admin.
					after: async (user) => {
						const organizationId = crypto.randomUUID();
						const slugBase = (user.name || user.email.split("@")[0] || "company")
							.toLowerCase()
							.replace(/[^a-z0-9]+/g, "-")
							.replace(/^-+|-+$/g, "")
							.slice(0, 40);
						await db.insert(schema.organization).values({
							id: organizationId,
							name: `${user.name || "Personal"}'s Company`,
							slug: `${slugBase || "company"}-${organizationId.slice(0, 8)}`,
							createdAt: new Date(),
						});
						await db.insert(schema.member).values({
							id: crypto.randomUUID(),
							organizationId,
							userId: user.id,
							role: "admin",
							createdAt: new Date(),
						});
					},
				},
			},
		},
		plugins: [
			organization({ creatorRole: "admin" }),
			jwt({ disableSettingJwtHeader: true }),
			mcp({
				loginPage: "/sign-in",
				consentPage: "/consent",
				resource,
				// mcp:* scopes are issuable so clients that support them
				// can request least privilege (e.g. a read-only token);
				// clients that only request OIDC scopes still connect —
				// the scope guard then derives the ceiling from the
				// caller live role (see effectiveScopes in security.ts).
				scopes: ["openid", "profile", "email", "offline_access", "mcp:read", "mcp:write", "mcp:admin"],
				// Dynamic Client Registration: the fallback for clients
				// (such as Claude) that do not present a Client ID
				// Metadata Document. CIMD below is the preferred path.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				clientRegistrationDefaultApplicationType: "infer",
				extensions: [
					{
						claims: {
							// Put the caller's company inside the signed
							// access token (see the header comment).
							accessToken: async ({ user, sessionId }) => {
							if (!user) return {};
							let organizationId: string | undefined;
							if (sessionId) {
								const sessions = await db
									.select({ activeOrganizationId: schema.session.activeOrganizationId })
									.from(schema.session)
									.where(eq(schema.session.id, sessionId))
									.limit(1);
								const active = sessions[0]?.activeOrganizationId ?? undefined;
								// Only honour the session's active company when the
								// user is actually a member of it; a stale or
								// foreign activeOrganizationId must never mint a
								// token for a company they do not belong to.
								if (active) {
									const membership = await db
										.select({ organizationId: schema.member.organizationId })
										.from(schema.member)
										.where(eq(schema.member.userId, user.id))
										.orderBy(asc(schema.member.createdAt), asc(schema.member.organizationId));
									if (membership.some((m) => m.organizationId === active)) {
										organizationId = active;
									}
								}
							}
							if (!organizationId) {
								// Deterministic fallback (never an unordered limit(1)
								// pick): the user's OLDEST membership — the personal
								// company created at sign-up — with the company id
								// as a stable tie-breaker.
								const memberships = await db
									.select({ organizationId: schema.member.organizationId })
									.from(schema.member)
									.where(eq(schema.member.userId, user.id))
									.orderBy(asc(schema.member.createdAt), asc(schema.member.organizationId))
									.limit(1);
								organizationId = memberships[0]?.organizationId;
							}
							return organizationId ? { org_id: organizationId } : {};
						}
						},
					},
				],
			}),
			cimd({
				fetchClientMetadataResource,
				metadataProfile: "mcp-2026-07-28",
			}),
		],
	});
}

export type Auth = ReturnType<typeof createAuth>;
