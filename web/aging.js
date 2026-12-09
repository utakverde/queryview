const $=selector=>document.querySelector(selector),money=new Intl.NumberFormat('en-PH',{style:'currency',currency:'PHP',minimumFractionDigits:2}),number=new Intl.NumberFormat('en-PH',{maximumFractionDigits:0});
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const areaNames={"001":"Catbalogan","002":"Jiabong","003":"Motiong","004":"Paranas","005":"San Sebastian","006":"Hinabangan","007":"Calbiga","008":"Pinabacdao","009":"Villareal","010":"Sta. Rita","011":"Talalora","012":"Basey","013":"Daram","014":"Zumarraga","015":"Marabut","016":"San Jose De Buan","017":"Large Load","018":"Coop Use","019":"CINCORAMA","020":"Mombon","021":"Basiao BAPA","022":"Brgy Boco BAPA"};
const monthLabel=value=>new Date(2000+Number(value.slice(2)),Number(value.slice(0,2))-1).toLocaleDateString('en-PH',{month:'long',year:'numeric'});

const reportNames={bapa:'BAPA aging','bapa-streetlight':'BAPA streetlight aging','bapa-public-building':'BAPA public building aging'};
const allOffices=new Option('All offices','all');
let consumerOffice;

function updateReportType(){
  const bapa=$('#aging-type').value!=='consumer',office=$('#aging-database');
  $('#aging-bracket').closest('label').hidden=bapa;
  $('#aging-rate').closest('label').hidden=bapa;
  if(bapa&&!allOffices.isConnected){
    consumerOffice=office.value;
    office.prepend(allOffices);
    office.value='all';
  }else if(!bapa&&allOffices.isConnected){
    allOffices.remove();
    if(consumerOffice)office.value=consumerOffice;
  }
  $('#aging-content').hidden=true;
  $('#aging-metrics').replaceChildren();
  $('#aging-title h3').textContent='Select filters and run the report';
  $('#aging-updated').textContent='';
}

function render(data){
  const t=data.totals,bucketLabels=data.bucketDefinitions,oldest=bucketLabels.at(-1);
  const reportName=reportNames[data.reportType],showConsumers=data.reportType==='bapa';
  const accountLabel=reportName?'Accounts with balances':'Accounts';
  const dateLabel=reportName?new Date(data.referenceDate+'T00:00:00').toLocaleDateString('en-PH',{month:'long',day:'numeric',year:'numeric'}):monthLabel(data.referenceMonth);
  const description=reportName??(data.bracketType==='old'?'Old aging':'Standard aging');
  const rate=reportName?'':data.rateCode==='all'?' · All rates':` · Rate ${data.rateCode}`;
  $('#aging-metrics').innerHTML=[['Outstanding total',money.format(t.total)],[accountLabel,number.format(t.accounts)],['Unpaid bills',number.format(t.bills)],[oldest[1],money.format(t[oldest[0]])],['Areas',number.format(data.byArea.length)]].map(([label,value])=>`<article><span>${label}</span><strong>${value}</strong></article>`).join('');
  $('#aging-title h3').textContent=`${data.label} · ${description} · ${dateLabel} · ${data.area==='all'?'All areas':`${data.area} ${areaNames[data.area]??''}`}${rate}`;
  $('#aging-updated').textContent=`Updated ${new Date(data.generatedAt).toLocaleString('en-PH')}${data.cached?' · SQLite snapshot':' · saved to SQLite'}`;
  const max=Math.max(1,...bucketLabels.map(([key])=>Math.abs(t[key])));
  $('#aging-bars').style.gridTemplateColumns='repeat(auto-fit,minmax(170px,1fr))';
  $('#aging-bars').innerHTML=bucketLabels.map(([key,label])=>`<div class="aging-bar"><div><strong>${label}</strong><span>${money.format(t[key])}</span></div><div class="aging-track"><i style="width:${Math.abs(t[key])/max*100}%"></i></div></div>`).join('');
  const bucketHeaders=bucketLabels.map(([,label])=>`<th>${escapeHtml(label)}</th>`).join('');
  const balanceCells=(row,detail=false)=>bucketLabels.map(([key])=>`<td>${detail&&!row[key]?'–':money.format(row[key])}</td>`).join('')+`<td class="aging-total">${money.format(row.total)}</td>`;
  const summaryRow=(label,row)=>`<tr><th>${escapeHtml(label)}</th><td>${number.format(row.accounts)}</td>${showConsumers?`<td>${number.format(row.consumers)}</td>`:''}<td>${number.format(row.bills)}</td>${balanceCells(row)}</tr>`;
  $('#aging-summary-head').innerHTML=`<th>Area</th><th>${accountLabel}</th>${showConsumers?'<th>Linked consumers</th>':''}<th>Bills</th>${bucketHeaders}<th>Total</th>`;
  $('#aging-detail-title').textContent=reportName?'Detailed aging by BAPA account':'Detailed aging by consumer';
  $('#aging-detail-head').innerHTML=`${reportName?'<th>Office</th>':''}<th>Account</th><th>Type</th><th>Name</th><th>Area</th><th>Book</th>${bucketHeaders}<th>Total</th>`;
  $('#aging-summary-rows').innerHTML=data.byArea.length
    ?data.byArea.map(row=>summaryRow(`${row.area} · ${row.areaName}`,row)).join('')+(reportName?summaryRow('Grand total',t):'')
    :`<tr><td colspan="${bucketLabels.length+(showConsumers?5:4)}">No outstanding balances matched the filters.</td></tr>`;
  $('#aging-detail-rows').innerHTML=data.rows.map(row=>`<tr>${reportName?`<td>${escapeHtml(row.office)}</td>`:''}<td>${escapeHtml(row.accountNumber)}</td><td>${escapeHtml(row.rateCode)}</td><th>${escapeHtml(row.name)}</th><td>${escapeHtml(row.area)}</td><td>${escapeHtml(row.book)}</td>${balanceCells(row,true)}</tr>`).join('')||`<tr><td colspan="${bucketLabels.length+(reportName?7:6)}">No outstanding balances matched the filters.</td></tr>`;
  $('#aging-content').hidden=false;
}

async function run(){
  const button=$('#run-aging'),type=$('#aging-type'),error=$('#aging-error'),params=new URLSearchParams({reportType:type.value,bracketType:$('#aging-bracket').value,referenceMonth:$('#aging-month').value,database:$('#aging-database').value,area:$('#aging-area').value,rateCode:$('#aging-rate').value});
  error.hidden=true;button.disabled=true;type.disabled=true;button.textContent='Running...';
  try{const response=await fetch(`/api/aging-report?${params}`),data=await response.json();if(!response.ok)throw new Error(data.error??'Unable to build aging report');render(data)}catch(cause){error.textContent=cause.message;error.hidden=false}finally{button.disabled=false;type.disabled=false;button.textContent='Run report'}
}

try{
  const [catalogResponse,monthsResponse]=await Promise.all([fetch('/api/catalog'),fetch('/api/bill-months')]),catalog=await catalogResponse.json(),monthCatalog=await monthsResponse.json();
  $('#aging-database').innerHTML=catalog.databases.map(item=>`<option value="${escapeHtml(item.database)}">${escapeHtml(item.label)}</option>`).join('');
  $('#aging-month').innerHTML=monthCatalog.months.map(value=>`<option value="${value}">${monthLabel(value)}</option>`).join('');
  $('#aging-area').innerHTML='<option value="all">All areas</option>'+Object.entries(areaNames).map(([code,name])=>`<option value="${code}">${code} · ${escapeHtml(name)}</option>`).join('');
  const requestedType=new URLSearchParams(location.search).get('reportType');
  if(Object.hasOwn(reportNames,requestedType))$('#aging-type').value=requestedType;
  $('#aging-type').addEventListener('change',updateReportType);
  updateReportType();
  $('#run-aging').addEventListener('click',run);
}catch(error){$('#aging-error').textContent=error.message;$('#aging-error').hidden=false}
