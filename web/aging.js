import {buildTableXlsx} from './account-numbers-xlsx.js?v=2';

const $=selector=>document.querySelector(selector),money=new Intl.NumberFormat('en-PH',{style:'currency',currency:'PHP',minimumFractionDigits:2}),number=new Intl.NumberFormat('en-PH',{maximumFractionDigits:0});
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const areaNames={"001":"Catbalogan","002":"Jiabong","003":"Motiong","004":"Paranas","005":"San Sebastian","006":"Hinabangan","007":"Calbiga","008":"Pinabacdao","009":"Villareal","010":"Sta. Rita","011":"Talalora","012":"Basey","013":"Daram","014":"Zumarraga","015":"Marabut","016":"San Jose De Buan","017":"Large Load","018":"Coop Use","019":"CINCORAMA","020":"Mombon","021":"Basiao BAPA","022":"Brgy Boco BAPA"};
const monthLabel=value=>new Date(2000+Number(value.slice(2)),Number(value.slice(0,2))-1).toLocaleDateString('en-PH',{month:'long',year:'numeric'});

const reportNames={bapa:'BAPA aging','bapa-streetlight':'BAPA streetlight aging','bapa-public-building':'BAPA public building aging'};
const isBapaPage=location.pathname==='/bapa-aging-report';
let detailReport;
let detailPage=1;

function detailValues(row){
  const {data,hasOffice}=detailReport;
  return [
    ...(hasOffice?[String(row.office??'')]:[]),
    ...['accountNumber','rateCode','name','area','book'].map(key=>String(row[key]??'')),
    ...data.bucketDefinitions.map(([key])=>Number(row[key]??0)),
    Number(row.total??0)
  ];
}

function detailRows(rows){
  const firstBalance=detailReport.hasOffice?6:5;
  return rows.map(row=>`<tr>${detailValues(row).map((value,index)=>{
    if(index<firstBalance)return `<td>${escapeHtml(value)}</td>`;
    if(index===detailReport.headers.length-1)return `<td class="aging-total">${money.format(value)}</td>`;
    return `<td>${value?money.format(value):'–'}</td>`;
  }).join('')}</tr>`).join('');
}

function renderDetailPage(){
  const {data,headers}=detailReport;
  const count=data.rows.length,size=Number($('#aging-page-size').value);
  const pages=Math.max(1,Math.ceil(count/size));
  const start=(detailPage-1)*size,end=Math.min(start+size,count);
  $('#aging-detail-rows').innerHTML=detailRows(data.rows.slice(start,end))
    ||`<tr><td colspan="${headers.length}">No outstanding balances matched the filters.</td></tr>`;
  $('#aging-page-status').textContent=count
    ?`${number.format(start+1)}–${number.format(end)} of ${number.format(count)} accounts · Page ${detailPage} of ${pages}`
    :'0 accounts';
  $('#aging-prev').disabled=detailPage===1;
  $('#aging-next').disabled=detailPage===pages;
  $('#aging-pdf').disabled=!count;
  $('#aging-excel').disabled=!count;
}

function exportDetailExcel(){
  const {data,headers}=detailReport;
  const workbook=buildTableXlsx('Account detail',headers,data.rows.map(detailValues));
  const url=URL.createObjectURL(new Blob([workbook],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  const link=document.createElement('a');
  link.href=url;
  link.download=`aging-account-detail-${data.reportType}-${data.referenceMonth}.xlsx`;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function printDetail(){
  const {data,headers,title}=detailReport;
  const print=$('#aging-print');
  print.innerHTML=`<h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml($('#aging-title h3').textContent)} · ${number.format(data.rows.length)} accounts</p>
    <table><thead><tr>${headers.map(label=>`<th scope="col">${escapeHtml(label)}</th>`).join('')}</tr></thead>
    <tbody>${detailRows(data.rows)}</tbody></table>`;
  document.body.classList.add('aging-printing');
  try{window.print()}finally{
    document.body.classList.remove('aging-printing');
    print.replaceChildren();
  }
}


function clearReport(){
  detailReport=undefined;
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
  const balanceCells=row=>bucketLabels.map(([key])=>`<td>${money.format(row[key])}</td>`).join('')+`<td class="aging-total">${money.format(row.total)}</td>`;
  const summaryRow=(label,row)=>`<tr><th>${escapeHtml(label)}</th><td>${number.format(row.accounts)}</td>${showConsumers?`<td>${number.format(row.consumers)}</td>`:''}<td>${number.format(row.bills)}</td>${balanceCells(row)}</tr>`;
  $('#aging-summary-head').innerHTML=`<th>Area</th><th>${accountLabel}</th>${showConsumers?'<th>Linked consumers</th>':''}<th>Bills</th>${bucketHeaders}<th>Total</th>`;
  const title=reportName?'Detailed aging by BAPA account':'Detailed aging by consumer';
  const headers=[...(reportName?['Office']:[]),'Account','Type','Name','Area','Book',...bucketLabels.map(([,label])=>label),'Total'];
  detailReport={data,headers,title,hasOffice:Boolean(reportName)};
  detailPage=1;
  $('#aging-detail-title').textContent=title;
  $('#aging-detail-head').innerHTML=headers.map(label=>`<th scope="col">${escapeHtml(label)}</th>`).join('');
  $('#aging-summary-rows').innerHTML=data.byArea.length
    ?data.byArea.map(row=>summaryRow(`${row.area} · ${row.areaName}`,row)).join('')+(reportName?summaryRow('Grand total',t):'')
    :`<tr><td colspan="${bucketLabels.length+(showConsumers?5:4)}">No outstanding balances matched the filters.</td></tr>`;
  renderDetailPage();
  $('#aging-content').hidden=false;
}

async function run(){
  const button=$('#run-aging'),type=$('#aging-type'),error=$('#aging-error'),params=new URLSearchParams({reportType:isBapaPage?type.value:'consumer',bracketType:$('#aging-bracket').value,referenceMonth:$('#aging-month').value,database:$('#aging-database').value,area:$('#aging-area').value,rateCode:$('#aging-rate').value});
  error.hidden=true;button.disabled=true;type.disabled=true;button.textContent='Running...';
  try{const response=await fetch(`/api/aging-report?${params}`),data=await response.json();if(!response.ok)throw new Error(data.error??'Unable to build aging report');render(data)}catch(cause){error.textContent=cause.message;error.hidden=false}finally{button.disabled=false;type.disabled=false;button.textContent='Run report'}
}

if(isBapaPage){
  document.title='SAMELCO II BAPA Aging Analysis';
  $('#aging-intro-name').textContent='BAPA Aging';
  $('#aging-intro-description').textContent='Review outstanding BAPA mother-meter balances by aging band, service area, and account as of the selected bill month.';
  $('#aging-detail-title').textContent='Detailed aging by BAPA account';
  $('#aging-source').textContent='Source: BAPA mother-meter billing history';
  $('#aging-type').closest('label').hidden=false;
  $('#aging-bracket').closest('label').hidden=true;
  $('#aging-rate').closest('label').hidden=true;
  $('#aging-bracket').value='old';
  const requestedType=new URLSearchParams(location.search).get('reportType');
  if(Object.hasOwn(reportNames,requestedType))$('#aging-type').value=requestedType;
}

try{
  const [catalogResponse,monthsResponse]=await Promise.all([fetch('/api/catalog'),fetch('/api/bill-months')]),catalog=await catalogResponse.json(),monthCatalog=await monthsResponse.json();
  $('#aging-database').innerHTML=catalog.databases.map(item=>`<option value="${escapeHtml(item.database)}">${escapeHtml(item.label)}</option>`).join('');
  if(isBapaPage){
    const office=$('#aging-database');
    office.prepend(new Option('All offices','all'));
    office.value='all';
    $('#aging-type').addEventListener('change',clearReport);
  }
  $('#aging-month').innerHTML=monthCatalog.months.map(value=>`<option value="${value}">${monthLabel(value)}</option>`).join('');
  $('#aging-area').innerHTML='<option value="all">All areas</option>'+Object.entries(areaNames).map(([code,name])=>`<option value="${code}">${code} · ${escapeHtml(name)}</option>`).join('');
  $('#run-aging').addEventListener('click',run);
  $('#aging-prev').addEventListener('click',()=>{detailPage--;renderDetailPage()});
  $('#aging-next').addEventListener('click',()=>{detailPage++;renderDetailPage()});
  $('#aging-page-size').addEventListener('change',()=>{detailPage=1;renderDetailPage()});
  $('#aging-pdf').addEventListener('click',printDetail);
  $('#aging-excel').addEventListener('click',exportDetailExcel);
}catch(error){$('#aging-error').textContent=error.message;$('#aging-error').hidden=false}
