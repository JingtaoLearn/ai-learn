import React from "react";

/** Known spend, a partial subtotal with "+", or "Unpriced" when nothing was billable. */
export const CostDisplay: React.FC<{
  costUsd?: number | null;
  costIncomplete?: boolean;
  unmeteredRequests?: number;
  totalRequests?: number;
  decimals?: number;
}> = ({ costUsd, costIncomplete, unmeteredRequests, totalRequests, decimals = 4 }) => {
  const hasKnown = typeof costUsd === "number" && Number.isFinite(costUsd);
  if (hasKnown && !costIncomplete) {
    return <>${costUsd.toFixed(decimals)}</>;
  }
  if (hasKnown && costUsd > 0 && costIncomplete) {
    const missing = typeof unmeteredRequests === "number" && unmeteredRequests > 0 ? unmeteredRequests : null;
    const total = typeof totalRequests === "number" && totalRequests > 0 ? totalRequests : null;
    const detail =
      missing && total
        ? `Metered $${costUsd.toFixed(decimals)} across ${Math.max(0, total - missing)}/${total} calls (${missing} interrupted or unpriced)`
        : missing
        ? `Metered $${costUsd.toFixed(decimals)} (${missing} interrupted or unpriced call${missing === 1 ? "" : "s"})`
        : `Known subtotal ($${costUsd.toFixed(decimals)}): some spend was not reported`;
    return (
      <span className="cost-partial" title={detail}>
        ${costUsd.toFixed(decimals)}+
      </span>
    );
  }
  if (costIncomplete) {
    return (
      <span className="cost-unpriced" title="No inference calls returned billable usage or model pricing">
        Unpriced
      </span>
    );
  }
  return <>—</>;
};
