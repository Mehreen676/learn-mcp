import { useState } from "react";
import { useApp, type App } from "@modelcontextprotocol/ext-apps/react";

/**
 * Shared widget plumbing (step 10).
 *
 * Every widget is a standard MCP App: it connects to the host with the
 * standard ext-apps `App` bridge (via the `useApp` React hook), receives
 * the tool result that opened it through `ontoolresult`, and — when it
 * needs more data or a write — calls a tool back through
 * `app.callServerTool`, which the host forwards over the SAME
 * authenticated MCP session. The widget never sees a company id, a
 * token or a connection string: the server resolves the caller's
 * company from the verified token on every call, so a widget can only
 * ever show or change its own company's data.
 *
 * No client-specific APIs are used anywhere (no window.openai, no
 * Claude-only behaviour), so the same bundles render in Claude,
 * ChatGPT and any other MCP Apps host. Hosts without MCP Apps support
 * ignore the widget metadata and show the tool's text result instead —
 * every widget-linked tool still returns a full text summary.
 */

export interface ToolResultState<T> {
	app: App | null;
	isConnected: boolean;
	/** The structuredContent of the tool result that opened the widget. */
	data: T | null;
	/** Text of an error tool result that opened the widget, if any. */
	error: string | null;
	connectionError: string | null;
	setData: (data: T) => void;
}

function resultText(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (result.content ?? [])
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("\n");
}

/**
 * Connect to the host and collect the structured result of the tool
 * call that opened this widget.
 */
export function useToolResult<T>(appName: string): ToolResultState<T> {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);

	const { app, isConnected, error: connectionError } = useApp({
		appInfo: { name: appName, version: "1.0.0" },
		capabilities: {},
		onAppCreated: (created) => {
			created.ontoolresult = (result) => {
				if (result.isError) {
					setError(resultText(result) || "The tool returned an error.");
					return;
				}
				const structured = result.structuredContent as T | undefined;
				if (structured) {
					setData(structured);
					return;
				}
				// Fallback: some hosts pass the payload as JSON text.
				try {
					setData(JSON.parse(resultText(result)) as T);
				} catch {
					setError("This widget did not receive structured data from the tool.");
				}
			};
		},
	});

	return {
		app,
		isConnected,
		data,
		error,
		connectionError: connectionError ? connectionError.message : null,
		setData,
	};
}

/** Pull the human-readable text out of a callServerTool result. */
export function callResultText(result: {
	content?: Array<{ type: string; text?: string }>;
}): string {
	return resultText(result);
}
