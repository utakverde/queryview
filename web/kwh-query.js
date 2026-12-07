const $=selector=>document.querySelector(selector),num=new Intl.NumberFormat('en-PH',{maximumFractionDigits:2}),integer=new Intl.NumberFormat('en-PH');
const unpaidOnly=location.pathname==='/unpaid-by-kwh';
const amount=new Intl.NumberFormat('en-PH',{style:'currency',currency:'PHP'});
const exportLink=$('#kwh-unpaid-export');
if(unpaidOnly){
  document.title='Unpaid Bills by kWh · SAMELCO II';
  $('#kwh-heading').textContent='Unpaid Bills by kWh';
  $('#kwh-description').textContent='Find positive-amount bills without a paid flag for regular and BAPA individual accounts across the four billing offices. Choose bill months and a billed kWh value or range.';
  $('#kwh-amount-heading').hidden=false;
  $('#kwh-office-wrap').hidden=false;
  $('#kwh-account-type-wrap').hidden=false;
  const loadOffices=async()=>{
    const response=await fetch('/api/catalog');
    if(!response.ok)throw new Error('Unable to load billing offices.');
    const {databases}=await response.json();
    $('#kwh-office').append(...databases.map(({database,label})=>new Option(label,database)));
  };
  loadOffices().catch(error=>{
    $('#kwh-error').textContent=error.message;
    $('#kwh-error').hidden=false;
  });
}
const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const monthLabel=value=>new Date(2000+Number(value.slice(2)),Number(value.slice(0,2))-1).toLocaleDateString('en-PH',{month:'long',year:'numeric'});
$('#kwh-operator').addEventListener('change',()=>{$('#kwh-max-wrap').hidden=$('#kwh-operator').value!=='between'});
function filterLabel(){const op=$('#kwh-operator').value,v=$('#kwh-value').value,max=$('#kwh-max').value;return({eq:`= ${v}`,gte:`>= ${v}`,gt:`> ${v}`,lte:`<= ${v}`,lt:`< ${v}`,ne:`<> ${v}`,between:`${v}–${max}`})[op]}
function render(data){$('#kwh-metrics').innerHTML=[['Matching consumer bills',integer.format(data.totals.consumers)],['Office-month groups',integer.format(data.totals.groups)],['Offices with matches',integer.format(data.totals.offices)],...(unpaidOnly?[['Total unpaid bill amount',amount.format(data.totals.amount)]]:[])].map(([a,b])=>`<article><span>${a}</span><strong>${b}</strong></article>`).join('');$('#kwh-title').textContent=`${filterLabel()} kWh · ${data.billMonths.map(monthLabel).join(', ')}`;$('#kwh-updated').textContent=`Updated ${new Date(data.generatedAt).toLocaleString('en-PH')}`;$('#kwh-groups').innerHTML=data.groups.map(row=>`<tr><th>${esc(row.database)}</th><td>${monthLabel(row.billMonth)}</td><td>${num.format(row.kwh)}</td><td>${integer.format(row.consumers)}</td></tr>`).join('')||'<tr><td colspan="4">No consumers matched.</td></tr>';$('#kwh-rows').innerHTML=data.rows.map(row=>`<tr><td>${esc(row.database)}</td><td>${monthLabel(row.billMonth)}</td><td>${esc(row.source)}</td><td>${esc(row.area)}</td><td>${esc(row.book)}</td><td>${esc(row.accountNumber)}</td><td>${esc(row.name)}</td><td>${esc(row.address)}</td><td>${num.format(row.kwh)}</td>${unpaidOnly?`<td>${amount.format(row.totalBill)}</td>`:''}</tr>`).join('')||'<tr><td colspan="'+(unpaidOnly?10:9)+'">No consumers matched.</td></tr>';$('#kwh-content').hidden=false;
  if(unpaidOnly){
    const preview=$('#kwh-preview');
    preview.hidden=data.rows.length===data.totals.consumers;
    preview.textContent=`Showing ${integer.format(data.rows.length)} of ${integer.format(data.totals.consumers)} matching bills. Excel includes all matches.`;
  }
}
async function run(){const error=$('#kwh-error'),button=$('#run-kwh'),months=[...$('#kwh-months').selectedOptions].map(option=>option.value),value=Number($('#kwh-value').value),max=Number($('#kwh-max').value),op=$('#kwh-operator').value;error.hidden=true;exportLink.hidden=true;if(!months.length){error.textContent='Select at least one bill month.';error.hidden=false;return}if(!$('#kwh-value').value.trim()||!Number.isFinite(value)||value<0||(op==='between'&&(!$('#kwh-max').value.trim()||!Number.isFinite(max)||max<value))){error.textContent='Enter a valid kWh value or range.';error.hidden=false;return}button.disabled=true;button.textContent='Querying...';try{const params=new URLSearchParams({billMonths:months.join(','),kwh:value});if(op==='between')params.set('kwhMax',max);params.set('operator',op);if(unpaidOnly){
  params.set('unpaid','1');
  params.set('office',$('#kwh-office').value);
  params.set('accountType',$('#kwh-account-type').value);
}const response=await fetch(`/api/kwh-consumers?${params}`),data=await response.json();if(!response.ok)throw new Error(data.error||'Unable to query consumers');render(data);if(unpaidOnly&&data.totals.consumers){exportLink.href=`/api/kwh-consumers-export?${params}`;exportLink.hidden=false}}catch(cause){error.textContent=cause.message;error.hidden=false}finally{button.disabled=false;button.textContent='Query consumers'}}
$('#run-kwh').addEventListener('click',run);
try{const response=await fetch('/api/bill-months'),data=await response.json();if(!response.ok)throw new Error(data.error||'Unable to load bill months');$('#kwh-months').innerHTML=data.months.map(value=>`<option value="${esc(value)}">${monthLabel(value)}</option>`).join('');[...$('#kwh-months').options].slice(0,3).forEach(option=>option.selected=true)}catch(error){$('#kwh-error').textContent=error.message;$('#kwh-error').hidden=false}
