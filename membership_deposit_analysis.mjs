export function depositMonths(endMonth) {
  const [year, month] = endMonth.split('-').map(Number);
  return Array.from({length: 12}, (_, index) =>
    new Date(Date.UTC(year, month - 12 + index, 1)).toISOString().slice(0, 7));
}

export function depositHistorySql(months) {
  const billMonths = months.map(month => "'" + month.slice(5) + month.slice(2, 4) + "'").join(',');
  return ['', '_bm', '_bi'].map(suffix => `
    SELECT 'master${suffix}', TRIM(AccountNumber), Code,
      COALESCE(ConnStatus,''), COALESCE(RateCode,''), 0, 0, NULL, 0, NULL
    FROM master${suffix}
    WHERE AccountNumber IS NOT NULL AND TRIM(AccountNumber)<>''
    UNION ALL
    SELECT 'billhistory${suffix}', TRIM(b.AccountNumber), b.Code, '', '',
      COUNT(*), COUNT(b.kwh), SUM(b.kwh), COUNT(b.amount), SUM(b.amount)
    FROM (
      SELECT Code, AccountNumber, BillMonth,
        CASE WHEN MIN(KilowattHour)=MAX(KilowattHour)
          AND COUNT(KilowattHour)=COUNT(*) THEN MIN(KilowattHour) END kwh,
        CASE WHEN MIN(TotalBill)=MAX(TotalBill)
          AND COUNT(TotalBill)=COUNT(*) THEN MIN(TotalBill) END amount
      FROM billhistory${suffix}
      WHERE BillMonth IN (${billMonths})
      GROUP BY Code, AccountNumber, BillMonth
    ) b
    GROUP BY b.AccountNumber, b.Code
  `).join(' UNION ALL ');
}

export function matchDepositHistory(rows, office) {
  const history = new Map();
  const key = (row, table) => JSON.stringify([table, row.code, row.accountNumber.trim().toUpperCase()]);
  for (const row of rows) {
    if (row.table.startsWith('billhistory')) history.set(key(row, row.table), row);
  }
  return rows.filter(row => row.table.startsWith('master')).map(row => {
    const bills = history.get(key(row, row.table.replace('master', 'billhistory')));
    if (!bills) return {...row, office};
    const {months, kwhMonths, kwh, amountMonths, amount} = bills;
    return {...row, office, months, kwhMonths, kwh, amountMonths, amount};
  });
}

export function depositAnalysisRow(account, matches, basis) {
  const match = matches.length === 1 ? matches[0] : null;
  const status = {A: 'Active', D: 'Inactive'}[match?.status.trim().toUpperCase()] ?? 'Unknown';
  const kwhMonths = Number(match?.kwhMonths ?? 0);
  const billMonths = Number(match?.amountMonths ?? 0);
  const averageKwh = kwhMonths ? Number(match.kwh) / kwhMonths : null;
  const averageBill = billMonths ? Number(match.amount) / billMonths : null;
  const recordedDeposit = account.securityDepositPayments ? account.securityDepositAmount : null;
  const residential = match?.rateCode.trim().toUpperCase() === 'R' && match.table !== 'master_bm';
  const captive = basis === 'erc-2026';
  const eligibleClass = captive ? Boolean(match?.rateCode.trim()) : residential;
  const target = eligibleClass && billMonths === 12 && averageBill >= 0 ? averageBill : null;
  const variance = target !== null && recordedDeposit > 0
    ? (target - recordedDeposit) / recordedDeposit * 100 : null;
  let review = 'Confirm current deposit balance and service anniversary';
  if (!matches.length) review = 'No billing match';
  else if (!match) review = 'Multiple billing matches';
  else if (!eligibleClass) review = captive ? 'Rate classification unavailable' : 'Residential classification unconfirmed';
  else if (status !== 'Active') review = 'Verify service or reconnection eligibility';
  else if (target === null) review = 'Incomplete or invalid billing basis';
  else if (!(recordedDeposit > 0)) review = 'Verify deposit, exemption and refund history';
  else {
    const difference = target - recordedDeposit;
    review = Math.abs(difference) <= recordedDeposit * 0.10 + 1e-8
      ? 'Within 10% of recorded payments'
      : difference > 0 ? 'Review possible increase' : 'Review possible decrease';
  }
  if (basis === 'erc-2026' && status === 'Active' && target !== null) {
    review += '. Verify captive status, Lifeline and refund or reimposition eligibility';
  }
  return {
    accountNumber: account.accountNumber, memberName: account.memberName,
    office: match?.office ?? '', source: match?.table ?? '', rateCode: match?.rateCode ?? '',
    status, monthsWithHistory: Number(match?.months ?? 0), kwhMonths, billMonths,
    averageKwh, averageBill, recordedDeposit, target, variance, review
  };
}
