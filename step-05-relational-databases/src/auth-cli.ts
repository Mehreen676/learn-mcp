// TEMPORARY-looking but KEPT on purpose: this is the config the Better
// Auth CLI loads for `npm run auth:generate` (it cannot load the
// request-time factory in ./auth.ts, which needs live Workers
// bindings). It mirrors the plugin set in ./auth.ts — schema generation
// depends only on the plugins — and its stub D1 binding is never
// queried. If you change the plugins in ./auth.ts, mirror them here and
// re-run `npm run auth:generate`.
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, organization } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/d1";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "./cimd-fetch";

const db = drizzle({} as D1Database);

export const auth = betterAuth({
	baseURL: "https://example.com",
	secret: "cli-schema-generation-only-not-a-real-value",
	database: drizzleAdapter(db, { provider: "sqlite" }),
	emailAndPassword: { enabled: true },
	disabledPaths: ["/token"],
	plugins: [
		organization({ creatorRole: "admin" }),
		jwt({ disableSettingJwtHeader: true }),
		mcp({
			loginPage: "/sign-in",
			consentPage: "/consent",
			resource: "https://example.com/mcp",
			scopes: ["openid", "profile", "email", "offline_access"],
			allowDynamicClientRegistration: true,
			allowUnauthenticatedClientRegistration: true,
			clientRegistrationDefaultApplicationType: "infer",
		}),
		cimd({
			fetchClientMetadataResource,
			metadataProfile: "mcp-2026-07-28",
		}),
	],
});
