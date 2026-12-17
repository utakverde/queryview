const $ = selector => document.querySelector(selector);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const number = new Intl.NumberFormat('en-PH');
const date = value => value ? new Date(`${String(value).replace(' ', 'T')}Z`).toLocaleString('en-PH') : '—';
const title = table => {
  const suffix = table.endsWith('_latebill') ? ' late bills' : table.endsWith('_adjustment') ? ' adjustments' : '';
  const base = table.replace(/_(latebill|adjustment)$/, '');
  return ({ billhistory: 'Regular', billhistory_bi: 'Individual', billhistory_bm: 'Mother' }[base] || base) + suffix;
};
let state;

async function request(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The replication request failed.');
  return data;
}

function render(data) {
  state = data;
  $('#connection-state').textContent = `Connected · ${data.salesHost}`;
  $('#connection-state').className = 'state-pill success';
  $('#pen-state').textContent = data.penBrain?.connected ? 'PEN Brain connected' : 'PEN Brain unavailable';
  $('#pen-state').className = `state-pill ${data.penBrain?.connected ? 'success' : 'error-pill'}`;
  const select = $('#bill-month'), current = select.value;
  select.innerHTML = data.months.length
    ? data.months.map(month => `<option value="${escapeHtml(month)}">${escapeHtml(month.slice(0, 2))}/${escapeHtml(month.slice(2))}</option>`).join('')
    : '<option value="">No valid bill months found</option>';
  if (data.months.includes(current)) select.value = current;
  select.disabled = !data.months.length;
  $('#run-replication').disabled = !data.months.length;
  $('#generate-latebills').disabled = !data.months.length;
  $('#generate-adjustments').disabled = !data.months.length;
  $('#source-summary').textContent = `${data.sources.length} source databases · ${data.months.length} months`;
  $('#source-rows').innerHTML = data.sources.map(source => `<tr><td>${escapeHtml(source.label)}</td><td>${escapeHtml(source.database)}</td>${['billhistory', 'billhistory_bi', 'billhistory_bm'].map(table => `<td>${source.tables[table]?.length ? escapeHtml(`${source.tables[table].length} months`) : '—'}</td>`).join('')}</tr>`).join('');
  const names = ['billhistory', 'billhistory_bi', 'billhistory_bm', 'billhistory_latebill', 'billhistory_bi_latebill', 'billhistory_bm_latebill', 'billhistory_adjustment', 'billhistory_bi_adjustment', 'billhistory_bm_adjustment'];
  const labels = { billhistory: 'Regular replica', billhistory_bi: 'Individual replica', billhistory_bm: 'Mother replica', billhistory_latebill: 'Regular late bills', billhistory_bi_latebill: 'Individual late bills', billhistory_bm_latebill: 'Mother late bills', billhistory_adjustment: 'Regular adjustments', billhistory_bi_adjustment: 'Individual adjustments', billhistory_bm_adjustment: 'Mother adjustments' };
  $('#table-counts').innerHTML = names.map(name => `<div><span>${labels[name]}</span><strong>${number.format(data.counts[name] || 0)}</strong></div>`).join('');
  $('#run-rows').innerHTML = data.runs.length ? data.runs.map(run => `<tr><td>${escapeHtml(run.sourceDatabase)}</td><td>${escapeHtml(title(run.sourceTable))}</td><td>${escapeHtml(run.billMonth)}</td><td>${number.format(run.records)}</td><td>${escapeHtml(date(run.completedAt))}</td></tr>`).join('') : '<tr><td colspan="5" class="empty">No bill-month replication runs recorded yet.</td></tr>';
}

async function load() {
  $('#replication-error').hidden = true;
  $('#refresh').disabled = true;
  try { render(await request('/api/sales-replication/status')); }
  catch (error) {
    $('#connection-state').textContent = 'Connection needs attention';
    $('#connection-state').className = 'state-pill error-pill';
    $('#pen-state').textContent = 'PEN Brain status unavailable';
    $('#pen-state').className = 'state-pill error-pill';
    $('#source-rows').innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(error.message)}</td></tr>`;
    $('#run-rows').innerHTML = '<tr><td colspan="5" class="empty">Replication history unavailable.</td></tr>';
    $('#bill-month').innerHTML = '<option value="">Configure sales_connection</option>';
    $('#bill-month').disabled = true;
    $('#run-replication').disabled = true;
    $('#generate-latebills').disabled = true;
    $('#generate-adjustments').disabled = true;
    $('#replication-error').innerHTML = `${escapeHtml(error.message)} <a href="/settings">Open Settings</a>`;
    $('#replication-error').hidden = false;
  } finally { $('#refresh').disabled = false; }
}

$('#refresh').addEventListener('click', load);
async function runAction(action) {
  const billMonth = $('#bill-month').value;
  if (!billMonth) return;
  const button = action === 'latebills' ? $('#generate-latebills') : action === 'adjustments' ? $('#generate-adjustments') : $('#run-replication'), result = $('#run-result');
  const prompt = action === 'latebills' ? 'Generate late bills' : action === 'adjustments' ? 'Generate adjustments' : 'Replicate and reconcile';
  if (!confirm(`${prompt} for ${billMonth.slice(0, 2)}/${billMonth.slice(2)} across all four offices and three bill tables?`)) return;
  const buttons = [$('#run-replication'), $('#generate-latebills'), $('#generate-adjustments')];
  buttons.forEach(item => item.disabled = true);
  button.textContent = action === 'all' ? 'Replicating…' : 'Working…';
  result.hidden = false; result.className = 'run-result';
  result.textContent = action === 'latebills' ? 'Checking whether this selected month was missed after a newer month was replicated…' : action === 'adjustments' ? 'Comparing selected-month bills with live billing…' : 'Reading the selected month from sales_connection, comparing live bills, and updating QueryViews…';
  try {
    const data = await request('/api/sales-replication/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ billMonth, action }) });
    const total = data.outcomes.reduce((sum, row) => sum + row.replicated, 0), adjustments = data.outcomes.reduce((sum, row) => sum + row.adjustments, 0), late = data.outcomes.reduce((sum, row) => sum + row.lateBills, 0);
    result.className = 'run-result success';
    const completion = action === 'latebills'
      ? `Late-bill generation finished for ${billMonth}. Added ${number.format(late)} late bills. A month qualifies when it is older than the latest completed regular replication.`
      : action === 'adjustments'
        ? `Adjustment generation finished for ${billMonth}. Recorded ${number.format(adjustments)} bills with field differences.`
        : `Replication finished for ${billMonth}. Replicated ${number.format(total)} bills; recorded ${number.format(adjustments)} adjustments and ${number.format(late)} late bills.`;
    result.textContent = completion + (data.penBrain?.saved ? ' Run summary saved to PEN Brain.' : ` PEN Brain did not save the summary: ${data.penBrain?.error || 'unavailable'}`);
    await load();
  } catch (error) { result.className = 'run-result failure'; result.textContent = error.message; }
  finally { button.textContent = 'Replicate selected month'; buttons.forEach(item => item.disabled = !state?.months?.length); }
}

$('#run-replication').addEventListener('click', () => runAction('all'));
$('#generate-latebills').addEventListener('click', () => runAction('latebills'));
$('#generate-adjustments').addEventListener('click', () => runAction('adjustments'));

load();
