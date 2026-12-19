function isUsd(value) {
  return Number.isFinite(value) && value >= 0;
}

function toCount(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

// Record spend as it settles, including charges from concurrent processes. Only
// the dispatcher reads exhausted(); running models never see a budget decision.
export function createExperimentBudget(exp) {
  let spent = exp.totalCostUsd;
  function startTask(alreadyIncludedUsd = 0) {
    let metered = alreadyIncludedUsd;
    let incomplete = false;
    let observed = alreadyIncludedUsd > 0;
    let liveTotal = 0;
    let liveUnmetered = 0;

    function onInferenceCost(usd) {
      observed = true;
      liveTotal += 1;
      if (!isUsd(usd)) {
        incomplete = true;
        liveUnmetered += 1;
        exp.costIncomplete = true;
        return;
      }
      metered += usd;
      spent += usd;
      exp.totalCostUsd = Number(spent.toFixed(8));
    }

    // Returns this task's known spend; incomplete means some of it was never reported.
    function finish(summary) {
      const cost = summary?.cost;
      if (!observed && (!summary || (summary.proxy?.requests?.length === 0 && !cost?.totalUsd && !cost?.unmeteredRequests))) {
        return { usd: 0, incomplete: false, unmeteredRequests: 0, totalRequests: 0 };
      }
      // A summary may include additional charges; do not charge live reports twice.
      if (isUsd(cost?.totalUsd) && cost.totalUsd > metered) {
        onInferenceCost(cost.totalUsd - metered);
      }
      if (summary && (!isUsd(cost?.totalUsd) || cost.source === "unavailable" || cost.incomplete === true)) {
        incomplete = true;
        exp.costIncomplete = true;
      }
      const summaryUnmetered = toCount(cost?.unmeteredRequests);
      const summaryTotal = toCount(cost?.totalRequests) || toCount(summary?.proxy?.requests?.length);
      const unmeteredRequests = Math.max(liveUnmetered, summaryUnmetered, incomplete ? 1 : 0);
      const totalRequests = Math.max(liveTotal, summaryTotal, unmeteredRequests);
      return { usd: Number(metered.toFixed(8)), incomplete, unmeteredRequests, totalRequests };
    }

    return { onInferenceCost, finish };
  }

  return { exhausted: () => exp.totalCostUsd >= exp.maxTotalCostUsd, startTask };
}
