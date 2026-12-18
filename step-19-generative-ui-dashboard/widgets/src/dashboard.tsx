import { createRoot } from "react-dom/client";
import { useToolResult } from "./shared";
import "./styles.css";

/**
 * Dashboard widget (step 19) — linked to show_dashboard.
 *
 * Generative UI from approved parts: the server composes blocks
 * (KPI cards, chart, table) for the user's intent and this widget
 * only renders them. All text is rendered as React text nodes, so
 * data values can never inject markup (book lesson 20.7).
 */

type Block =
	| { kind: "kpi"; label: string; value: string }
	| { kind: "chart"; title: string; rows: Array<{ label: string; revenue: number }> }
	| { kind: "table"; title: string; columns: string[]; rows: string[][] };

interface DashboardResult {
	companyId: string;
	intent: string;
	title: string;
	blocks: Block[];
	note: string;
	period?: string;
}

function Dashboard() {
	const { data, error, connectionError, isConnected } =
		useToolResult<DashboardResult>("Dashboard");
	const kpis = data?.blocks.filter((b) => b.kind === "kpi") ?? [];
	const rest = data?.blocks.filter((b) => b.kind !== "kpi") ?? [];

	return (
		<main>
			<h1>{data?.title ?? "Dashboard"}</h1>
			<p className="sub">{data?.note ?? "Your company's live sales dashboard."}</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{!data && !error && <p>{isConnected ? "Building your dashboard…" : "Connecting…"}</p>}
			{data && (
				<>
					<div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
						{kpis.map((b) =>
							b.kind === "kpi" ? (
								<div
									key={b.label}
									style={{
										border: "1px solid var(--border, #8884)",
										borderRadius: 12,
										padding: "10px 14px",
										minWidth: 120,
									}}
								>
									<div className="sub">{b.label}</div>
									<div style={{ fontSize: 22, fontWeight: 700 }}>{b.value}</div>
								</div>
							) : null,
						)}
					</div>
					{rest.map((block, i) => {
						if (block.kind === "chart") {
							const max = Math.max(1, ...block.rows.map((r) => r.revenue));
							return (
								<section key={i}>
									<h2>{block.title}</h2>
									{block.rows.length === 0 && <p className="sub">No data yet for this period.</p>}
									<div role="img" aria-label={block.title}>
										{block.rows.map((row, r) => (
											<div className="bar-row" key={`${row.label}-${r}`}>
												<span>{row.label}</span>
												<span className="bar-track">
													<span
														className="bar-fill"
														style={{
															display: "block",
															width: `${Math.max(1, (row.revenue / max) * 100)}%`,
														}}
													/>
												</span>
												<span>{Math.round(row.revenue).toLocaleString("en-US")}</span>
											</div>
										))}
									</div>
								</section>
							);
						}
						if (block.kind === "table") {
							return (
								<section key={i}>
									<h2>{block.title}</h2>
									{block.rows.length === 0 && <p className="sub">No data yet for this period.</p>}
									<table>
										<thead>
											<tr>
												{block.columns.map((c) => (
													<th key={c}>{c}</th>
												))}
											</tr>
										</thead>
										<tbody>
											{block.rows.map((row, r) => (
												<tr key={r}>
													{row.map((cell, c) => (
														<td key={c}>{cell}</td>
													))}
												</tr>
											))}
										</tbody>
									</table>
								</section>
							);
						}
						return null;
					})}
				</>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<Dashboard />);
