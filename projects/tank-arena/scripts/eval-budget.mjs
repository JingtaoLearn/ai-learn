function isUsd(value) {
  return Number.isFinite(value) && value >= 0;
}

// Record spend as it settles, including charges from concurrent processes. Only
// the dispatcher reads exhausted(); running models never see a budget decision.
export function createExperimentBudget(exp) {
  let spent = exp.totalCostUsd;
  function startTask() {
    let metered = 0;
    let incomplete = false;
    let observed = false;

    function onInferenceCost(usd) {
      observed = true;
      if (!isUsd(usd)) {
        incomplete = true;
        exp.costIncomplete = true;
        return;
      }
      metered += usd;
      spent += usd;
      exp.totalCostUsd = Number(spent.toFixed(8));
    }

    function finish(summary) {
      const cost = summary?.cost;
      if (!observed && (!summary || (summary.proxy?.requests?.length === 0 && !cost?.totalUsd))) {
        return 0;
      }
      // A summary may include additional charges; do not charge live reports twice.
      if (isUsd(cost?.totalUsd) && cost.totalUsd > metered) {
        onInferenceCost(cost.totalUsd - metered);
      }
      if (summary && (!isUsd(cost?.totalUsd) || cost.source === "unavailable")) {
        onInferenceCost(null);
      }
      return incomplete ? null : Number(metered.toFixed(8));
    }

    return { onInferenceCost, finish };
  }

  return { exhausted: () => exp.totalCostUsd >= exp.maxTotalCostUsd, startTask };
}
