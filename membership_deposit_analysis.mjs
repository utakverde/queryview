export function depositMonths(endMonth) {
  const [year, month] = endMonth.split('-').map(Number);
  return Array.from({length: 12}, (_, index) =>
    new Date(Date.UTC(year, month - 12 + index, 1)).toISOString().slice(0, 7));
}

export function depositHistorySql(months, depositTables = new Set()) {
  const billMonths = months.map(month => "'" + month.slice(5) + month.slice(2, 4) + "'").join(',');
  return ['', '_bm', '_bi'].map(suffix => `
    SELECT 'master${suffix}', TRIM(AccountNumber), Code, COALESCE(TRIM(Name),''),
      COALESCE(ConnStatus,''), COALESCE(RateCode,''),
      CASE WHEN UPPER(TRIM(ConnStatus))='D' AND DisconnectionDate>'0000-00-00'
        THEN DATE_FORMAT(DisconnectionDate,'%Y-%m-%d') END, 0, 0, NULL, 0, NULL,
      ${depositTables.has('master' + suffix) ? 'SecurityDeposit' : 'NULL'}
    FROM master${suffix}
    WHERE AccountNumber IS NOT NULL AND TRIM(AccountNumber)<>''
    UNION ALL
    SELECT 'billhistory${suffix}', TRIM(b.AccountNumber), b.Code, '', '', '', NULL,
      COUNT(*), COUNT(b.kwh), SUM(b.kwh), COUNT(b.amount), SUM(b.amount), NULL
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

const historyKey = (row, table = row.table) =>
  JSON.stringify([table, row.code, row.accountNumber.trim().toUpperCase()]);

export function latestDepositBillSql(accounts, firstMonth) {
  const missing = accounts.filter(account => !Number(account.amountMonths));
  const cutoff = firstMonth.replace('-', '').slice(2);
  return ['', '_bm', '_bi'].flatMap(suffix => {
    const table = 'master' + suffix;
    const numbers = [...new Set(missing.filter(account => account.table === table)
      .map(account => account.accountNumber))];
    if (!numbers.length) return [];
    const literals = numbers.map(number => /^[A-Za-z0-9 ._/-]+$/.test(number) ? "'" + number + "'" :
      "CONVERT(X'" + Buffer.from(number, 'utf8').toString('hex') + "' USING utf8mb4)");
    return [`
      SELECT '${table}', TRIM(AccountNumber), Code,
        MAX(CONCAT(bill_period, '|', amount))
      FROM (
        SELECT Code, AccountNumber, CONCAT(RIGHT(BillMonth,2), LEFT(BillMonth,2)) bill_period,
          MIN(TotalBill) amount
        FROM billhistory${suffix} FORCE INDEX (AccountNoIndex)
        WHERE AccountNumber IN (${literals.join(',')})
          AND BillMonth REGEXP '^(0[1-9]|1[0-2])[0-9]{2}$'
          AND CONCAT(RIGHT(BillMonth,2), LEFT(BillMonth,2)) < '${cutoff}'
        GROUP BY Code, AccountNumber, BillMonth
        HAVING COUNT(TotalBill)=COUNT(*) AND MIN(TotalBill)=MAX(TotalBill)
      ) monthly
      GROUP BY Code, AccountNumber
    `];
  }).join(' UNION ALL ');
}

export function applyLatestDepositBills(accounts, bills) {
  const latest = new Map(bills.map(row => [historyKey(row), row.latestBill]));
  return accounts.map(account => {
    const bill = latest.get(historyKey(account));
    if (!bill || Number(account.amountMonths)) return account;
    const [period, amount] = bill.split('|');
    return {...account, amountMonths: 1, amount, fallbackMonth: '20' + period.slice(0, 2) + '-' + period.slice(2)};
  });
}

export function matchDepositHistory(rows, office) {
  const history = new Map();
  for (const row of rows) {
    if (row.table.startsWith('billhistory')) history.set(historyKey(row), row);
  }
  return rows.filter(row => row.table.startsWith('master')).map(row => {
    const bills = history.get(historyKey(row, row.table.replace('master', 'billhistory')));
    if (!bills) return {...row, office};
    const {months, kwhMonths, kwh, amountMonths, amount} = bills;
    return {...row, office, months, kwhMonths, kwh, amountMonths, amount};
  });
}

export function depositAnalysisRow(match, recordedDeposit, basis, repeatedNumber) {
  const status = {A: 'Active', D: 'Disconnected'}[match?.status.trim().toUpperCase()] ?? 'Unknown';
  const kwhMonths = Number(match?.kwhMonths ?? 0);
  const billMonths = Number(match?.amountMonths ?? 0);
  const averageKwh = kwhMonths ? Number(match.kwh) / kwhMonths : null;
  const averageBill = billMonths ? Number(match.amount) / billMonths : null;
  const residential = match?.rateCode.trim().toUpperCase() === 'R' && match.table !== 'master_bm';
  const captive = basis === 'erc-2026';
  const eligibleClass = captive ? Boolean(match?.rateCode.trim()) : residential;
  const target = eligibleClass && Number.isFinite(averageBill) && averageBill >= 0 ? averageBill : null;
  const variance = target !== null && recordedDeposit > 0
    ? (target - recordedDeposit) / recordedDeposit * 100 : null;
  let review = 'Confirm current deposit balance and service anniversary';
  if (!eligibleClass) review = captive ? 'Rate classification unavailable' : 'Residential classification unconfirmed';
  else if (status !== 'Active') review = 'Verify service or reconnection eligibility';
  else if (!billMonths) review = 'No usable bills found';
  else if (target === null) review = 'Billing average is negative or invalid';
  else if (repeatedNumber) review = 'Account number appears on multiple billing records. Verify deposit ownership';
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
  const coverage = `${billMonths} of 12 monthly bills used`;
  if (match.fallbackMonth) {
    review = `1 bill used from ${match.fallbackMonth} (latest usable bill before the selected period). ${review}`;
  } else review = billMonths > 0 && billMonths < 12
    ? `${coverage} (partial history). ${review}`
    : `${coverage}. ${review}`;
  return {
    accountNumber: match.accountNumber, memberName: match.name,
    office: match?.office ?? '', source: match?.table ?? '', rateCode: match?.rateCode ?? '',
    status, disconnectionDate: match.disconnectionDate || null, monthsWithHistory: Number(match?.months ?? 0), kwhMonths, billMonths,
    database: match.database, code: match.code,
    masterDeposit: match.masterDeposit === 'NULL' || !match.masterDeposit ? null : Number(match.masterDeposit),
    canSaveDeposit: match.depositColumnReady && !repeatedNumber && recordedDeposit > 0,
    averageKwh, averageBill, recordedDeposit, target, variance, fallbackMonth: match.fallbackMonth ?? null, review
  };
}
