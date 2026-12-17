const $ = id => document.getElementById(id);
const currency = new Intl.NumberFormat('en-PH', {style: 'currency', currency: 'PHP'});
const decimal = new Intl.NumberFormat('en-PH', {maximumFractionDigits: 2});
const pageSize = 50;
const endMonth = $('deposit-end');
const dateParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit'
}).formatToParts();
const year = Number(dateParts.find(part => part.type === 'year').value);
const month = Number(dateParts.find(part => part.type === 'month').value);
endMonth.value = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);

let data, page = 0, filtered = [];
const officeFilter = $('deposit-office-filter');
const typeFilter = $('deposit-type-filter');
const sources = {
  master: {type: 'non-bapa', label: 'Non-BAPA (Regular)'},
  master_bm: {type: 'bapa-mother', label: 'BAPA mother meter'},
  master_bi: {type: 'bapa-individual', label: 'BAPA individual'}
};
const cells = (row, display) => [
  row.accountNumber, row.memberName, row.office, sources[row.source]?.label ?? row.source, row.status, row.disconnectionDate, row.rateCode,
  row.kwhMonths, display && row.averageKwh !== null ? decimal.format(row.averageKwh) : row.averageKwh,
  row.billMonths,
  ...[row.averageBill, row.recordedDeposit, row.target].map(value =>
    display && value !== null ? currency.format(value) : value),
  display && row.variance !== null ? decimal.format(row.variance) + '%' : row.variance,
  row.review, display && row.masterDeposit != null ? currency.format(row.masterDeposit) : row.masterDeposit
];

function render() {
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const body = $('deposit-rows');
  body.replaceChildren();
  for (const row of filtered.slice(page * pageSize, (page + 1) * pageSize)) {
    const tr = body.insertRow();
    for (const value of cells(row, true)) tr.insertCell().textContent = value ?? '—';
    const action = tr.insertCell();
    if (row.canSaveDeposit) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = row.masterDeposit === null ? 'Add deposit' : 'Edit deposit';
      button.addEventListener('click', () => openMasterDeposit(row));
      action.append(button);
    }
  }
  $('deposit-page').textContent = data ? `Page ${page + 1} of ${pages} · ${filtered.length.toLocaleString()} accounts` : '';
  $('deposit-prev').disabled = page === 0;
  $('deposit-next').disabled = page + 1 >= pages;
  $('deposit-export').disabled = !filtered.length;
}

function filterRows() {
  const status = $('deposit-status-filter').value;
  const search = $('deposit-search').value.trim().toUpperCase();
  const type = typeFilter.value;
  filtered = (data?.rows ?? []).filter(row =>
    (!status || row.status === status) &&
    (!type || sources[row.source]?.type === type ||
      (type === 'bapa' && sources[row.source]?.type.startsWith('bapa-'))) &&
    (!officeFilter.value || row.office === officeFilter.value) &&
    [row.accountNumber, row.memberName].some(value => value.toUpperCase().includes(search)));
  page = 0;
  render();
}

const form = $('deposit-analysis-form');
const basis = $('deposit-basis');
const result = $('deposit-result');
for (const input of [endMonth, basis]) input.addEventListener('change', () => {
  data = undefined;
  filterRows();
  result.textContent = 'Generate analysis for the selected settings.';
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  const params = new URLSearchParams({endMonth: endMonth.value, basis: basis.value});
  for (const control of form.elements) control.disabled = true;
  data = undefined;
  filterRows();
  result.textContent = 'Loading billing history…';
  try {
    const response = await fetch(`/api/billing/deposit-analysis?${params}`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    data = payload;
    const office = officeFilter.value;
    officeFilter.replaceChildren(new Option('All offices', ''), ...data.offices.map(label => new Option(label, label)));
    if (data.offices.includes(office)) officeFilter.value = office;
    const label = basis.selectedOptions[0].textContent.trim();
    result.textContent = `${label} · ${data.months[0]} through ${data.months.at(-1)} · ${data.rows.length.toLocaleString()} billing accounts`;
    if (data.depositSetupNeeded) result.textContent += ' · Some billing master tables require the security-deposit column before saving.';
    if (!data.paymentsAvailable) result.textContent += ' · Recorded Membership payments are unavailable.';
    if (data.olderBillsAvailable === false) result.textContent += ' · Some accounts without a bill in the selected period are missing their older bill reference.';
    filterRows();
  } catch (error) {
    result.textContent = error.message;
  } finally {
    for (const control of form.elements) control.disabled = false;
  }
});

officeFilter.addEventListener('change', filterRows);
typeFilter.addEventListener('change', filterRows);
$('deposit-status-filter').addEventListener('change', filterRows);
$('deposit-search').addEventListener('input', filterRows);
$('deposit-prev').addEventListener('click', () => { page--; render(); });
$('deposit-next').addEventListener('click', () => { page++; render(); });
$('deposit-export').addEventListener('click', () => {
  const escapeCsv = value => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[\s]*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  const headers = ['Basis', 'From', 'Through', 'Account', 'Consumer', 'Office', 'Account type', 'Connection', 'Disconnection date', 'Rate',
    'Usable kWh months', 'Average kWh', 'Usable bill months', 'Average bill (PHP)',
    'Recorded deposit payments (PHP)', 'Deposit reference (PHP)', 'Variance vs recorded (%)', 'Review', 'Master deposit (PHP)'];
  const rows = filtered.map(row => [data.basis, data.months[0], data.months.at(-1), ...cells(row, false)]);
  const url = URL.createObjectURL(new Blob(['\uFEFF', [headers, ...rows].map(row =>
    row.map(escapeCsv).join(',')).join('\r\n')], {type: 'text/csv;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = `billing-deposits-${data.basis}-${data.months.at(-1)}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
});

const masterDialog = $('master-deposit-dialog');
const masterAmount = $('master-deposit-amount');
const masterFeedback = $('master-deposit-feedback');
const masterSave = $('master-deposit-save');
const masterCancel = $('master-deposit-cancel');
let selectedAccount;

function openMasterDeposit(row) {
  selectedAccount = row;
  $('master-deposit-account').textContent = [
    row.accountNumber, row.memberName, row.office, sources[row.source]?.label
  ].join(' · ');
  const current = row.masterDeposit === null ? 'Unset' : currency.format(row.masterDeposit);
  $('master-deposit-current').textContent = `Billing master deposit ${current} · Recorded payments ${currency.format(row.recordedDeposit)}`;
  masterAmount.value = (row.masterDeposit ?? row.recordedDeposit).toFixed(2);
  masterFeedback.textContent = '';
  masterDialog.showModal();
}

masterCancel.addEventListener('click', () => masterDialog.close());
masterDialog.addEventListener('cancel', event => {
  if (masterSave.disabled) event.preventDefault();
});
$('master-deposit-form').addEventListener('submit', async event => {
  event.preventDefault();
  const row = selectedAccount;
  if (!row || masterSave.disabled) return;
  const {database, source, accountNumber, code} = row;
  const amount = masterAmount.valueAsNumber.toFixed(2);
  const expected = row.masterDeposit === null ? null : row.masterDeposit.toFixed(2);
  masterSave.disabled = masterCancel.disabled = masterAmount.disabled = true;
  masterFeedback.textContent = 'Saving deposit…';
  try {
    const response = await fetch('/api/billing/security-deposit', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({database, source, accountNumber, code, amount, expected})
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    row.masterDeposit = payload.masterDeposit;
    masterDialog.close();
    render();
    $('master-deposit-result').textContent =
      `Saved ${currency.format(row.masterDeposit)} to the billing master for account ${accountNumber}.`;
  } catch (error) {
    masterFeedback.textContent = error.message;
  } finally {
    masterSave.disabled = masterCancel.disabled = masterAmount.disabled = false;
  }
});

const estimateResult = $('deposit-estimate-result');
$('deposit-estimate-form').addEventListener('input', () => { estimateResult.textContent = ''; });
$('deposit-estimate-form').addEventListener('submit', event => {
  event.preventDefault();
  const estimatedBill = $('estimate-kwh').valueAsNumber * $('estimate-rate').valueAsNumber
    + $('estimate-charges').valueAsNumber;
  if (!Number.isFinite(estimatedBill) || estimatedBill < 0) {
    estimateResult.textContent = 'Enter a valid estimated monthly bill.';
    return;
  }
  if ($('estimate-lifeline').checked) {
    estimateResult.textContent = 'Initial deposit estimate for a qualifying 100% Lifeline applicant is ₱0.00.';
    return;
  }
  const cents = Math.round(estimatedBill * 100);
  const installment = Math.round(cents / 3);
  const first = currency.format(installment / 100);
  const last = currency.format((cents - 2 * installment) / 100);
  estimateResult.textContent = `Maximum estimated deposit is ${currency.format(cents / 100)}. Pay in full or in three installments of ${first}, ${first}, and ${last}.`;
});
