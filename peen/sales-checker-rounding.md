# Sales checker: component rounding

**Recorded:** 2026-11-12
**Topic:** Approved-rate checker for Sales reporting

## Decision

When the checker is intended to reconcile against actual bills, calculate each account’s component using the same approved rate, basis, and billing formula used by the billing system. Round each account’s component to cents at the same point the billing system does, then sum those rounded amounts.

The regular-rate checker now sums per-bill amounts rounded to cents, matching the billing calculation point. The aggregate kWh × rate remains useful as a rough estimate but is not the reconciliation result.

## Components affected

The same issue can appear across kWh-based components, including Generation Charge, Transmission System, System Loss, Distribution System, Metering System, and MCC.

The Sales reconciliation also treats a bill for a lifeline account (`flagLifeline = 1`) at 50 kWh or below as fully discounted: its `LifelineDiscSubs` contribution is normalized as a negative amount in the audit total, consistent with the zero `TotalBill` described for those bills. The report’s **Other Charges** subtotal is the sum of `OCAmount1` through `OCAmount10` and is included in the audit total.

The legacy billing logic allows Lifeline Rate Subsidy for non-lifeline accounts at any usage, and lifeliner accounts above 50 kWh. It also allows a Residential (`R`) lifeliner at 50 kWh or below when there are no Other Charges and the account is not a senior citizen. The checker recognizes `1`, `Y`, `YES`, and `TRUE` lifeline flag values from bill history or the master record. The October 2026 MAIN residential verification brought the net reconciliation variance from about ₱9,162 to about ₱1,923; remaining eligible bills with a zero stored subsidy continue to appear as component discrepancies for review.

Other reviewed bases: kWh components use the approved rate × bill kWh; demand components use rate × multiplier × demand; consumer charges apply once per bill; Senior Citizen 5% Discount uses the eligible charge base; Senior Citizen Subsidy uses its approved month rate and eligibility rule; VAT Distribution includes its billing-class fixed adder, with Commercial CHV using demand. `OCAmount1` through `OCAmount10` are summed as Other Charges.

## Implementation reference

- The Sales checker and report calculations are in [`api_server.mjs`](../api_server.mjs) and [`web/sales.js`](../web/sales.js).
- The legacy query illustrates the report-side pattern of summing stored component values and rounding the aggregate to two decimal places: [`sales_report_mysql.sql`](../FUBCS/FUBCS%20BAPA/sales_report_mysql.sql).
