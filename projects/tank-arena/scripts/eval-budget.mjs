function isUsd(value) {
  return Number.isFinite(value) && value >= 0;
}

// One ledger for the entire experiment. Admission and settlement are synchronous, so
// parallel proxies cannot spend the same balance between a check and a reservation.
// Estimates are not provider limits: already-issued requests can settle above them.
export function createExperimentBudget(exp, stopped) {
  let spent = exp.totalCostUsd;
  const holds = new Map();

  function skipReason() {
    if (exp.costIncomplete) return "Previous inference cost is unavailable.";
    if (!isUsd(exp.maxTotalCostUsd) || !isUsd(spent) || spent >= exp.maxTotalCostUsd) {
      return `Experiment reached maxTotalCostUsd ($${exp.maxTotalCostUsd}).`;
    }
    return null;
  }

  function startTask() {
    let metered = 0;
    let incomplete = false;
    let deniedLocally = false;
    let admitted = false;
    const outstanding = new Set();

    function record(usd) {
      if (!isUsd(usd)) {
        incomplete = true;
        exp.costIncomplete = true;
        return;
      }
      metered += usd;
      spent += usd;
      exp.totalCostUsd = Number(spent.toFixed(8));
    }

    function billingGuard(quote) {
      function deny(message) {
        deniedLocally = true;
        throw new Error(message);
      }
      if (stopped()) deny("Experiment stopped.");
      const reason = skipReason();
      if (reason) deny(reason);
      if (!isUsd(quote?.inputUsd) || !isUsd(quote?.outputUsd)) {
        record(null);
        deny("Inference pricing is unavailable.");
      }

      let available = exp.maxTotalCostUsd - spent;
      for (const amount of holds.values()) available -= amount;
      const estimate = quote.inputUsd + quote.outputUsd;
      if (available <= 0 || quote.inputUsd > available || estimate > available) {
        deny("Insufficient experiment budget for this inference.");
      }
      const report = (actualUsd) => {
        if (!outstanding.delete(report)) return;
        holds.delete(report);
        record(actualUsd);
      };
      admitted = true;
      outstanding.add(report);
      holds.set(report, estimate);
      return report;
    }

    function finish(cost) {
      if (deniedLocally && !admitted && !incomplete && cost?.totalUsd === 0) return 0;
      for (const report of outstanding) report(null);
      if (!["header", "litellm_model_info", "mixed"].includes(cost?.source) || !isUsd(cost.totalUsd)) {
        record(null);
      } else if (cost.totalUsd > metered) {
        // A summary can include charges not reported live. Don't count live reports twice.
        record(cost.totalUsd - metered);
      }
      return incomplete ? null : Number(metered.toFixed(8));
    }

    return { billingGuard, finish };
  }

  return { skipReason, startTask };
}
