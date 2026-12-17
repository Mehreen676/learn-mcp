import { createRoot } from "react-dom/client";
import { useToolResult } from "./shared";
import "./styles.css";

/**
 * Plan widget (step 20) — linked to get_my_plan.
 *
 * Shows the signed-in company's plan and this month's usage, and —
 * when the server includes one — an upgrade link that opens OUTSIDE
 * the chat (Stripe Checkout). There is deliberately NO checkout, no
 * card form and no payment button inside this widget: payment happens
 * on Stripe's own page (book lesson 20.15). On a ChatGPT directory
 * listing the server sends upgradeUrl: null and this widget shows
 * usage only, with no plan promotion.
 */

interface PlanResult {
	companyId: string;
	planId: string;
	planName: string;
	status: string;
	usedThisMonth: number;
	monthlyLimit: number;
	period: string;
	upgradeUrl: string | null;
	plans: Array<{ planId: string; name: string; monthlyToolCallLimit: number; priceCents: number }>;
}

function Plan() {
	const { data, error, connectionError, isConnected } = useToolResult<PlanResult>("Plan");

	return (
		<main>
			<h1>Your plan{data ? ` — ${data.planName}` : ""}</h1>
			<p className="sub">Plan and usage for your company only.</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{!data && !error && <p>{isConnected ? "Loading your plan…" : "Connecting…"}</p>}
			{data && (
				<>
					<p>
						<strong>Usage in {data.period}:</strong> {data.usedThisMonth} of{" "}
						{data.monthlyLimit} tool calls
						<br />
						<strong>Status:</strong> {data.status}
					</p>
					<table aria-label="Available plans">
						<thead>
							<tr>
								<th>Plan</th>
								<th>Tool calls / month</th>
								<th>Price</th>
							</tr>
						</thead>
						<tbody>
							{data.plans.map((plan) => (
								<tr key={plan.planId}>
									<td>
										{plan.name}
										{plan.planId === data.planId ? " (current)" : ""}
									</td>
									<td>{plan.monthlyToolCallLimit}</td>
									<td>{plan.priceCents === 0 ? "Free" : `$${(plan.priceCents / 100).toFixed(2)}/month`}</td>
								</tr>
							))}
						</tbody>
					</table>
					{data.upgradeUrl && (
						<p>
							An owner or admin can upgrade outside the chat:{" "}
							<a href={data.upgradeUrl} target="_blank" rel="noreferrer">
								{data.upgradeUrl}
							</a>
						</p>
					)}
				</>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<Plan />);
