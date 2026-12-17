const $=selector=>document.querySelector(selector),checkerMode=location.pathname==='/lifeline-checker',postingMode=location.pathname==='/lifeline-paid-posting',number=new Intl.NumberFormat('en-PH'),decimal=new Intl.NumberFormat('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2}),money=new Intl.NumberFormat('en-PH',{style:'currency',currency:'PHP',minimumFractionDigits:2}),escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const monthLabel=value=>new Date(2000+Number(value.slice(2)),Number(value.slice(0,2))-1).toLocaleDateString('en-PH',{month:'long',year:'numeric'});
let lifelinePreview=null,lifelinePostingBusy=false,lifelinePreviewSignature='',lifelineHistoryBusy=false;
let lifelinePreviewTimer;
let loadedRows=[],activeSheetKey='all',currentPage=1,sheetGroups=null,renderVersion=0,searchTimer,visiblePageRows=[];const selectedPaidRows=new Map;
const pageSize=100;
let importedWorkbooks, importMatches=[], importPage=0;
const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(()=>resolve()));
const runWhenIdle=callback=>'requestIdleCallback' in window?requestIdleCallback(callback,{timeout:500}):setTimeout(callback,0);
const reportCells=['office','source','area','book','sequence','code','accountNumber','name','address','rateCode','billMonth','kilowattHour','lifelineDiscSubs','seniorCitizenDisc','seniorCitizenSubsidy','totalBill','grid','lifelineFlag','flag4ps','gen','other','sysloss','trans','dist','oc1','oc2','oc3'],baseCells=postingMode?[...reportCells.slice(0,19),'flagPaid','datePaid',...reportCells.slice(19)]:reportCells,cells=checkerMode?[...baseCells.slice(0,13),'computedLifeline','lifelineVariance','varianceStatus',...baseCells.slice(13)]:baseCells;
const summaryFields=[['kilowattHour','kWh'],['lifelineDiscSubs','Lifeline subsidy'],['seniorCitizenDisc','Senior discount'],['seniorCitizenSubsidy','Senior subsidy'],['totalBill','Total bill'],['grid','Grid total'],['flag4ps','Master 4Ps'],['gen','VAT Gen'],['other','VAT Other'],['sysloss','VAT Sys Loss'],['trans','VAT Trans'],['dist','VAT Dist'],['oc1','OC 1'],['oc2','OC 2'],['oc3','OC 3']];
const reportExportHeadings=['Office','Type','Area','Book','Sequence','Code','Account Number','Name','Address','Rate Code','Bill Month','kWh','Lifeline Subsidy','Senior Citizen Discount','Senior Citizen Subsidy','Total Bill','Grid','Lifeline Class','Master 4Ps Flag','VAT Gen','VAT Other','VAT System Loss','VAT Transmission','VAT Distribution','OC 1','OC 2','OC 3'],baseExportHeadings=postingMode?[...reportExportHeadings.slice(0,19),'Paid Flag','Paid Date',...reportExportHeadings.slice(19)]:reportExportHeadings,exportHeadings=checkerMode?[...baseExportHeadings.slice(0,13),'Computed Lifeline','Variance','Status',...baseExportHeadings.slice(13)]:baseExportHeadings;
const xmlValue=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]));
const exportCell=(value,header=false)=>{const numeric=typeof value==='number'&&Number.isFinite(value);return `<Cell${header?' ss:StyleID="Header"':numeric?' ss:StyleID="Number"':''}><Data ss:Type="${numeric?'Number':'String'}">${xmlValue(value)}</Data></Cell>`};
const exportRow=(values,header=false)=>`<Row>${values.map(value=>exportCell(value,header)).join('')}</Row>`;
const sheetName=(value,used)=>{const base=value.replace(/[\\/?*:[\]]/g,' ').slice(0,31)||'Sheet';let name=base,index=2;while(used.has(name))name=`${base.slice(0,27)} ${index++}`;used.add(name);return name};
function availableGridValues(){return [...$('#lf-grid').options].filter(option=>option.value!=='all').map(option=>Number(option.value))}
function buildSheetGroups(rows=loadedRows){const groups=new Map();for(const row of rows){const grid=Number(row.grid);if(!grid)continue;const type=row.source==='individual'?'BAPA':'NON BAPA',key=`${grid}|${row.office}|${type}`,group=groups.get(key)??{key,grid,office:row.office,type,label:`G${grid} ${row.office} ${type}`,rows:[]};group.rows.push(row);groups.set(key,group)}return groups}
function getSheetGroups(){return sheetGroups??(sheetGroups=buildSheetGroups())}
function lifelineExport(){
  const groups=buildSheetGroups();
  const ordered=[...groups.values()].sort((a,b)=>a.grid-b.grid||a.office.localeCompare(b.office)||a.type.localeCompare(b.type)),used=new Set(),worksheets=[];
  const summaryHeader=['Grid','Branch','Type','Records',...summaryFields.map(([,label])=>label)],summaryRows=ordered.map(group=>{const aggregate={};for(const [field] of summaryFields)aggregate[field]=group.rows.reduce((sum,row)=>sum+Number(row[field]??0),0);return[group.grid,group.office,group.type,group.rows.length,...summaryFields.map(([field])=>aggregate[field])]});
  const summaryBody=[exportRow(['Lifeline Report Summary'],true),exportRow([`Bill month: ${$('#lf-month').selectedOptions[0]?.textContent??''}`]),exportRow([]),exportRow(summaryHeader,true),...summaryRows.map(row=>exportRow(row))].join('');
  worksheets.push(`<Worksheet ss:Name="${sheetName('Summary',used)}"><Table>${summaryBody}</Table><WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel"><FreezePanes/><FrozenNoSplit/><SplitHorizontal>4</SplitHorizontal><TopRowBottomPane>4</TopRowBottomPane></WorksheetOptions></Worksheet>`);
  for(const group of ordered){const rows=group.rows.map(row=>cells.map(key=>key==='lifelineFlag'?(row[key]===1?'4Ps':row[key]===2?'Non-4Ps':row[key]):key==='flag4ps'?(row[key]===1?'Yes':'No'):row[key])),body=[exportRow([`Grid ${group.grid} · ${group.office} · ${group.type}`],true),exportRow([`Records: ${group.rows.length}`]),exportRow([]),exportRow(exportHeadings,true),...rows.map(row=>exportRow(row))].join(''),name=sheetName(`G${group.grid} ${group.office} ${group.type}`,used);worksheets.push(`<Worksheet ss:Name="${xmlValue(name)}"><Table>${body}</Table><AutoFilter x:Range="R4C1:R${rows.length+4}C${exportHeadings.length}" xmlns="urn:schemas-microsoft-com:office:excel"/><WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel"><FreezePanes/><FrozenNoSplit/><SplitHorizontal>4</SplitHorizontal><TopRowBottomPane>4</TopRowBottomPane></WorksheetOptions></Worksheet>`)}
  const workbook=`<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Styles><Style ss:ID="Default" ss:Name="Normal"><Font ss:FontName="Aptos" ss:Size="10"/></Style><Style ss:ID="Header"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#0E7167" ss:Pattern="Solid"/><Alignment ss:WrapText="1"/></Style><Style ss:ID="Number"><NumberFormat ss:Format="#,##0.00"/></Style></Styles>${worksheets.join('')}</Workbook>`,link=document.createElement('a'),button=$('#export-lifeline');link.href=URL.createObjectURL(new Blob([workbook],{type:'application/vnd.ms-excel;charset=utf-8'}));link.download=`samelco-lifeline-grid-branch-${$('#lf-month').value}.xls`;link.hidden=true;document.body.append(link);link.click();link.remove();button.textContent=`Exported ${worksheets.length} sheets`;setTimeout(()=>{URL.revokeObjectURL(link.href);button.textContent='Export to Excel'},3000)
}
window.customExcelExport=lifelineExport;
function summarize(rows){const groups=new Map();for(const row of rows){const key=`${row.office}|${row.source}`,item=groups.get(key)??{label:`${row.office} · ${row.source==='individual'?'BAPA individual':'Regular'}`,records:0};item.records++;for(const [field] of summaryFields)item[field]=(item[field]??0)+Number(row[field]??0);groups.set(key,item)}return [...groups.values()].sort((a,b)=>a.label.localeCompare(b.label))}
function summaryTable(rows,flag,label){const selected=rows.filter(row=>row.lifelineFlag===flag),groups=summarize(selected),total={label:'Grand total',records:selected.length};for(const [field] of summaryFields)total[field]=selected.reduce((sum,row)=>sum+Number(row[field]??0),0);const body=[...groups,total].map((row,index)=>`<tr class="${index===groups.length?'grand-total':''}"><th>${escapeHtml(row.label)}</th><td>${number.format(row.records)}</td>${summaryFields.map(([field])=>`<td>${decimal.format(row[field]??0)}</td>`).join('')}</tr>`).join('');return `<article class="lifeline-summary-card"><div class="lifeline-summary-title"><h4>${label}</h4><span>${number.format(selected.length)} qualified records</span></div><div class="lifeline-summary-table"><table><thead><tr><th>Office / source</th><th>Records</th>${summaryFields.map(([,heading])=>`<th>${heading}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div></article>`}
function gridSummaryTable(rows){const groups=new Map();for(const row of rows){const grid=Number(row.grid),flag=Number(row.lifelineFlag);if(!grid||![1,2].includes(flag))continue;const key=`${flag}|${grid}`,item=groups.get(key)??{label:`${flag===1?'4Ps':'Non-4Ps'} · Grid ${grid}`,grid,flag,records:0};item.records++;for(const [field] of summaryFields)item[field]=(item[field]??0)+Number(row[field]??0);groups.set(key,item)}const grouped=[...groups.values()].sort((a,b)=>a.flag-b.flag||a.grid-b.grid),total={label:'Grand total',records:rows.length};for(const [field] of summaryFields)total[field]=rows.reduce((sum,row)=>sum+Number(row[field]??0),0);const body=[...grouped,total].map((row,index)=>`<tr class="${index===grouped.length?'grand-total':''}"><th>${escapeHtml(row.label)}</th><td>${number.format(row.records)}</td>${summaryFields.map(([field])=>`<td>${decimal.format(row[field]??0)}</td>`).join('')}</tr>`).join('');return `<article class="lifeline-summary-card"><div class="lifeline-summary-title"><h4>Summary per grid</h4><span>Available combinations only</span></div><div class="lifeline-summary-table"><table><thead><tr><th>Lifeline class / grid</th><th>Records</th>${summaryFields.map(([,heading])=>`<th>${heading}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div></article>`}
function renderSummary(rows){const sections=[];if(rows.some(row=>Number(row.lifelineFlag)===1))sections.push(summaryTable(rows,1,'4Ps summary · flagLifeline 1'));if(rows.some(row=>Number(row.lifelineFlag)===2))sections.push(summaryTable(rows,2,'Non-4Ps summary · flagLifeline 2'));sections.push(gridSummaryTable(rows));$('#lifeline-summary').innerHTML=sections.join('')}
function renderSheetTabs(){const groups=buildSheetGroups(),tabs=[{key:'all',label:'All records',rows:loadedRows},...groups.values()];if(activeSheetKey!=='all'&&!groups.has(activeSheetKey))activeSheetKey='all';$('#lifeline-sheet-tabs').innerHTML=tabs.map(tab=>{const varianceCount=tab.rows.filter(row=>Math.abs(Number(row.lifelineVariance||0))>=.01).length,varianceBadge=checkerMode&&varianceCount?`<strong class="tab-variance-count">${number.format(varianceCount)} with variance</strong>`:'';return `<button type="button" role="tab" class="${tab.key===activeSheetKey?'active ':''}${tab.rows.length?'':'empty'}${varianceCount?' has-variance':''}" data-sheet="${escapeHtml(tab.key)}" aria-selected="${tab.key===activeSheetKey}">${escapeHtml(tab.label)} <span>${number.format(tab.rows.length)}</span>${varianceBadge}</button>`}).join('');document.querySelectorAll('#lifeline-sheet-tabs button').forEach(button=>button.addEventListener('click',()=>{activeSheetKey=button.dataset.sheet;currentPage=1;renderSheetTabs();renderRows()}))}
function paidRowKey(row){return `${row.officeDatabase}|${row.source}|${row.entry}`}
function postingFields(imported){
  return imported
    ? {date:$('#lifeline-import-date'),reference:$('#lifeline-import-or'),button:$('#lifeline-import-stage')}
    : {date:$('#lifeline-paid-date'),reference:$('#lifeline-paid-reference'),button:$('#flag-selected-paid')};
}
function paidSelectionSignature(){
  const selected=[...selectedPaidRows], fields=postingFields(selected.some(([,row])=>row.importedAccount));
  return JSON.stringify({items:selected.map(([key,row])=>[key,row.importedAccount??'']).sort(),date:fields.date.value,or:fields.reference.value.trim(),tellers:[...document.querySelectorAll('.lifeline-teller-account')].map(select=>[select.dataset.database,select.value])});
}
function syncPostingButtons(){
  const ready=Boolean(lifelinePreview?.readyCount)&&!lifelinePostingBusy;
  const imported=Boolean(lifelinePreview?.rows.some(row=>row.importedAccount));
  $('#lifeline-confirm-post').hidden=imported;
  $('#lifeline-confirm-post').disabled=!ready||imported;
  $('#lifeline-import-post').disabled=!ready||!imported;
}
function invalidatePaidPreview(){
  clearTimeout(lifelinePreviewTimer);
  lifelinePreview=null;
  lifelinePreviewSignature='';
  $('#lifeline-post-preview').hidden=true;
  syncPostingButtons();
}
function updatePaidSelection(){
  const count=selectedPaidRows.size;
  const imported=[...selectedPaidRows.values()].some(row=>row.importedAccount);
  $('#lifeline-teller-accounts').hidden=imported;
  $('#lifeline-selected-count').textContent=imported?'0 selected':`${number.format(count)} selected${count>5000?' · maximum 5,000 per batch':''}`;
  $('#flag-selected-paid').disabled=imported||lifelinePostingBusy||!count||count>5000;
  if(lifelinePreview&&lifelinePreviewSignature!==paidSelectionSignature())invalidatePaidPreview();
  syncPostingButtons();
}
function renderRows(){const groups=buildSheetGroups(),sheetRows=activeSheetKey==='all'?loadedRows:(groups.get(activeSheetKey)?.rows??[]),query=$('#lifeline-search').value.trim().toLowerCase(),rows=query?sheetRows.filter(row=>cells.some(key=>String(row[key]??'').toLowerCase().includes(query))):sheetRows,totalPages=Math.max(1,Math.ceil(rows.length/pageSize));currentPage=Math.min(currentPage,totalPages);const start=(currentPage-1)*pageSize,pageRows=rows.slice(start,start+pageSize),activeLabel=activeSheetKey==='all'?'All loaded records':groups.get(activeSheetKey)?.label??'Selected worksheet';visiblePageRows=pageRows;$('#lifeline-sheet-label').textContent=`${activeLabel} · ${number.format(sheetRows.length)} records`;$('#lifeline-rows').innerHTML=pageRows.map(row=>{const varianceLevel=Math.abs(Number(row.lifelineVariance||0))>=1?'discrepancy':Math.abs(Number(row.lifelineVariance||0))>=.01?'review':'balanced',keyValue=paidRowKey(row),paid=String(row.flagPaid).trim().toUpperCase()==='Y',selector=postingMode?`<td><input class="lifeline-paid-check" type="checkbox" data-key="${escapeHtml(keyValue)}" ${selectedPaidRows.has(keyValue)?'checked':''} ${paid?'disabled title="Already paid"':''}></td>`:'';return `<tr class="${checkerMode?`lifeline-variance-row ${varianceLevel}`:''}">${selector}${cells.map(key=>{const value=row[key],formatted=['kilowattHour','lifelineDiscSubs','computedLifeline','lifelineVariance','seniorCitizenDisc','seniorCitizenSubsidy','totalBill','gen','other','sysloss','trans','dist','oc1','oc2','oc3'].includes(key)?decimal.format(value):key==='lifelineFlag'?(Number(value)===1?'4Ps':Number(value)===2?'Non-4Ps':value):key==='flag4ps'?(Number(value)===1?'Yes':'No'):key==='flagPaid'?(String(value).toUpperCase()==='Y'?'Paid':'Not paid'):value;const emphasis=key==='lifelineVariance'||key==='varianceStatus',state=Math.abs(Number(row.lifelineVariance||0))<.01?'balanced':Math.abs(Number(row.lifelineVariance||0))<1?'review':'discrepancy';return `<td${emphasis?` class="lifeline-variance-cell ${state}"`:''}>${key==='varianceStatus'?`<strong class="lifeline-status ${state}">${escapeHtml(formatted)}</strong>`:escapeHtml(formatted)}</td>`}).join('')}</tr>`}).join('')||`<tr><td colspan="${cells.length+(postingMode?1:0)}">No qualified records matched this worksheet and search.</td></tr>`;document.querySelectorAll('.lifeline-paid-check').forEach(input=>input.addEventListener('change',()=>{const row=loadedRows.find(item=>paidRowKey(item)===input.dataset.key);if(input.checked&&row)selectedPaidRows.set(input.dataset.key,row);else selectedPaidRows.delete(input.dataset.key);updatePaidSelection()}));$('#lifeline-count').textContent=rows.length?`Page ${number.format(currentPage)} of ${number.format(totalPages)} · showing ${number.format(start+1)}–${number.format(Math.min(start+pageSize,rows.length))} of ${number.format(rows.length)} matching records · ${number.format(loadedRows.length)} total loaded`:`No matching records · ${number.format(loadedRows.length)} total loaded`;$('#lifeline-prev').disabled=currentPage<=1;$('#lifeline-next').disabled=currentPage>=totalPages;updatePaidSelection()}
function render(data){selectedPaidRows.clear();loadedRows=data.rows.map(row=>{const computedLifeline=-Math.abs(Number(row.totalBill||0)-Number(row.lifelineDiscSubs||0)),lifelineVariance=Number(row.lifelineDiscSubs||0)-computedLifeline;return{...row,computedLifeline,lifelineVariance,varianceStatus:Math.abs(lifelineVariance)<.01?'Balanced':Math.abs(lifelineVariance)<1?'Review':'Discrepancy'}});sheetGroups=null;activeSheetKey='all';currentPage=1;const version=++renderVersion;$('#export-lifeline').disabled=false;const totals=data.totals,totalVariance=loadedRows.reduce((sum,row)=>sum+row.lifelineVariance,0),metrics=[['Qualified records',number.format(totals.records)],['Total consumption',`${decimal.format(totals.kwh)} kWh`],['Lifeline subsidy',money.format(totals.lifelineDiscount)],...(checkerMode?[['Net variance',money.format(totalVariance)]]:[]),['4Ps consumers',number.format(totals.fourPs)],['Non-4Ps consumers',number.format(totals.nonFourPs)]];$('#lifeline-metrics').innerHTML=metrics.map(([label,value])=>`<article><span>${label}</span><strong>${value}</strong></article>`).join('');$('#lifeline-title').textContent=`${data.filters.database==='all'?'All four offices':$('#lf-database').selectedOptions[0].textContent} · ${monthLabel(data.filters.billMonth)}`;$('#lifeline-updated').textContent=`Updated ${new Date(data.generatedAt).toLocaleString('en-PH')}${data.cached?' · SQLite snapshot':' · live database'}${checkerMode?' · '+connection.selectedOptions[0].textContent:''}`;$('#lifeline-summary').innerHTML='<p class="lifeline-summary-loading">Calculating summaries…</p>';renderSheetTabs();renderRows();runWhenIdle(()=>{if(version===renderVersion)renderSummary(loadedRows)})}
const connection = $('#lf-connection');
const connectionParams = () => checkerMode ? {connection: connection.value} : {};
async function loadBillMonths() {
  const select = $('#lf-month');
  const previous = select.value;
  select.replaceChildren();
  const response = await fetch('/api/bill-months?' + new URLSearchParams(connectionParams()));
  const data = await response.json();
  if (!response.ok || !data.months.length) throw new Error(data.error || 'No bill months are available from this connection.');
  for (const month of data.months) select.add(new Option(monthLabel(month), month));
  if (data.months.includes(previous)) select.value = previous;
}
async function run(refresh=false){const button=$('#run-lifeline'),error=$('#lifeline-error'),params=new URLSearchParams({database:$('#lf-database').value,billMonth:$('#lf-month').value,source:$('#lf-source').value,paidStatus:$('#lf-paid-status').value,area:$('#lf-area').value.trim(),book:$('#lf-book').value.trim(),grid:$('#lf-grid').value,rateCode:$('#lf-rate').value.trim().toUpperCase()||'R',kwhMin:$('#lf-kwh-min').value,kwhMax:$('#lf-kwh-max').value,fourPs:$('#lf-4ps').value,...connectionParams(),...(refresh?{refresh:'1'}:{})});error.hidden=true;connection.disabled=true;button.disabled=true;button.textContent='Generating...';await nextFrame();try{const response=await fetch(`/api/lifeline-report?${params}`);if(!response.ok){const failed=await response.json();throw new Error(failed.error??'Unable to build lifeline report')}await nextFrame();const data=await response.json();await nextFrame();render(data)}catch(cause){error.textContent=cause.message;error.hidden=false}finally{connection.disabled=false;button.disabled=false;button.textContent='Generate report'}}
async function lifelinePostingApi(url,input){
  const response=await fetch(url,input?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)}:{cache:'no-store'}),data=await response.json();
  if(!response.ok)throw new Error(data.error||'Unable to load Lifeline posting data.');
  return data;
}
function postingStatus(status){return `<span class="lifeline-post-status ${escapeHtml(status)}">${escapeHtml(status)}</span>`}
function postingTeller(row){return row.teller?`${row.teller.fullname||row.teller.username||row.teller.userid} (${row.teller.userid})`:''}
function paidLabel(flag){return flag===undefined?'':String(flag).trim().toUpperCase()==='Y'?'Paid':'Unpaid'}
function postingRowsTable(rows){return `<div class="lifeline-post-table"><table><thead><tr>${['Office','Source','Account','Name','Bill month','Posting date','OR','Teller','Result','Detail'].map(value=>`<th>${value}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${[row.office,row.source,row.accountNumber,row.name,row.billMonth,row.newDate,row.newOr,postingTeller(row)].map(value=>`<td>${escapeHtml(value)}</td>`).join('')}<td>${postingStatus(row.status)}</td><td>${escapeHtml(row.reason)}</td></tr>`).join('')}</tbody></table></div>`}
function postingError(error){$('#lifeline-error').textContent=error.message;$('#lifeline-error').hidden=false;$('#lifeline-error').scrollIntoView({behavior:'smooth',block:'nearest'})}
function setPostingBusy(busy){
  lifelinePostingBusy=busy;
  if(busy){
    for(const element of document.querySelectorAll(':is(.lifeline-controls,.lifeline-import-fields,.lifeline-import-pagination) :is(input,select,button),.lifeline-paid-check,#lifeline-confirm-post')){element.dataset.postingWasDisabled=String(element.disabled);element.disabled=true}
  }else{
    for(const element of document.querySelectorAll('[data-posting-was-disabled]')){element.disabled=element.dataset.postingWasDisabled==='true';delete element.dataset.postingWasDisabled}
    updatePaidSelection();
  }
}
async function flagSelectedPaid(){
  if(lifelinePostingBusy||!selectedPaidRows.size)return;
  invalidatePaidPreview();$('#lifeline-error').hidden=true;
  const rows=[...selectedPaidRows.values()],billMonths=[...new Set(rows.map(row=>row.billMonth))];
  if(billMonths.length!==1){postingError(new Error('Select accounts from one bill month per batch.'));return}
  if(rows.some(row=>row.importedAccount)&&rows.some(row=>!row.importedAccount)){postingError(new Error('Use Preview imported payments to review only imported accounts.'));return}
  const imported=Boolean(rows[0].importedAccount), fields=postingFields(imported);
  if(!fields.date.reportValidity()||!fields.reference.reportValidity())return;
  const review=$('#lifeline-post-preview'), results=$('#lifeline-post-results');
  if(imported)$('#lifeline-import-review').append(review,results);
  else $('#lifeline-paid-actions').after(review,results);
  const included=[...new Set(rows.map(row=>row.officeDatabase))];
  const input={billMonth:billMonths[0],paidDate:fields.date.value,reference:fields.reference.value.trim(),tellerAccounts:imported?{}:Object.fromEntries(included.map(database=>[database,document.querySelector(`.lifeline-teller-account[data-database="${CSS.escape(database)}"]`)?.value||''])),items:rows.map(row=>({database:row.officeDatabase,source:row.source,entry:row.entry,importedAccount:row.importedAccount}))};
  const label=fields.button.textContent, signature=paidSelectionSignature();
  setPostingBusy(true);
  fields.button.textContent='Checking live records…';
  try{
    const data=await lifelinePostingApi('/api/lifeline-posting/preview',input);
    if(signature!==paidSelectionSignature())throw new Error('The selection changed while checking. Preview the selection again.');
    lifelinePreview=data;lifelinePreviewSignature=signature;
    lifelinePreviewTimer=setTimeout(()=>{
      invalidatePaidPreview();
      if(imported)$('#lifeline-import-status').textContent='The preview expired. Verify and preview again.';
    },Math.max(0,Date.parse(data.expiresAt)-Date.now()));
    const existing=data.rows.filter(row=>row.status==='ready'&&((row.datePaid&&row.datePaid!=='0000-00-00')||row.orCollection.trim())).length;
    const overwrite=existing?` Posting will replace the current paid date or OR on ${number.format(existing)} ready bills.`:'';
    const scope=imported?`${$('#lifeline-import-files').files[0].name} · ${monthLabel(data.billMonth)}. `:'';
    $('#lifeline-preview-summary').textContent=`${scope}${number.format(data.requestedCount)} selected · ${number.format(data.readyCount)} ready · ${number.format(data.skippedCount)} already paid · ${number.format(data.blockedCount)} blocked. Posting date: ${data.paidDate}. OR: ${data.reference}.${overwrite} Review expires in 10 minutes.`;
    $('#lifeline-preview-rows').innerHTML=data.rows.map(row=>`<tr>${[row.office,row.source,row.accountNumber,row.name,row.billMonth,paidLabel(row.flagPaid),row.datePaid,row.orCollection,row.collectorCode,row.status==='ready'?'Y':'',row.newDate,row.newOr,postingTeller(row)].map(value=>`<td>${escapeHtml(value)}</td>`).join('')}<td>${postingStatus(row.status)}</td><td>${escapeHtml(row.reason)}</td></tr>`).join('');
    $('#lifeline-post-preview').hidden=false;$('#lifeline-post-results').hidden=true;
    $('#lifeline-post-preview').scrollIntoView({behavior:'smooth',block:'start'});
  }catch(error){if(imported)$('#lifeline-import-status').textContent=error.message;else postingError(error)}
  finally{setPostingBusy(false);fields.button.textContent=label}
}
async function executeSelectedPaid(){
  if(lifelinePostingBusy||!lifelinePreview?.readyCount)return;
  if(lifelinePreviewSignature!==paidSelectionSignature()){invalidatePaidPreview();postingError(new Error('The selection changed. Preview it again.'));return}
  const preview=lifelinePreview;
  const imported=preview.rows.some(row=>row.importedAccount);
  const button=$(imported?'#lifeline-import-post':'#lifeline-confirm-post'), label=button.textContent;
  if(!confirm(`Post ${number.format(preview.readyCount)} reviewed Lifeline bills as paid on ${preview.paidDate} with OR ${preview.reference}?`))return;
  setPostingBusy(true);button.textContent='Posting…';$('#lifeline-error').hidden=true;
  try{
    const data=await lifelinePostingApi('/api/lifeline-flag-paid',{token:preview.token});
    invalidatePaidPreview();
    $('#lifeline-result-summary').textContent=`Batch ${data.batchId}: ${number.format(data.affectedCount)} posted · ${number.format(data.skippedCount)} skipped · ${number.format(data.failedCount)} failed out of ${number.format(data.requestedCount)} selected.${data.auditSaved?'':' Posting finished, but the audit could not be finalized.'}${data.cacheCleared?'':' Refresh reports to check current balances.'}`;
    $('#lifeline-result-rows').innerHTML=data.results.map(row=>`<tr>${[row.office,row.source,row.accountNumber,row.name,row.billMonth,row.newDate,row.newOr,postingTeller(row)].map(value=>`<td>${escapeHtml(value)}</td>`).join('')}<td>${postingStatus(row.status)}</td><td>${escapeHtml(row.reason)}</td></tr>`).join('');
    $('#lifeline-post-results').hidden=false;
    const posted=new Set(data.results.filter(row=>row.status==='success').map(row=>`${row.database}|${row.source}|${row.entry}`));
    for(const row of loadedRows)if(posted.has(paidRowKey(row))){row.flagPaid='Y';row.datePaid=data.paidDate}
    if(data.results.some(row=>row.importedAccount)){
      const postedDetails=new Map(data.results.filter(row=>row.status==='success').map(row=>[`${row.database}|${row.source}|${row.entry}`,row]));
      for(const row of importMatches){
        const result=postedDetails.get(paidRowKey(row));
        if(result)Object.assign(row,{status:'Already paid',flagPaid:'Y',datePaid:result.newDate,orCollection:result.newOr,collectorCode:result.teller.userid});
      }
      renderImportMatches();
    }
    selectedPaidRows.clear();renderRows();await loadLifelineHistory();
    $('#lifeline-post-results').scrollIntoView({behavior:'smooth',block:'start'});
  }catch(error){invalidatePaidPreview();if(imported)$('#lifeline-import-status').textContent=error.message;else postingError(error)}
  finally{setPostingBusy(false);button.textContent=label}
}
let lifelineHistoryBatches=new Map();
async function loadLifelineHistory(){
  if(!postingMode||lifelineHistoryBusy)return;
  lifelineHistoryBusy=true;$('#lifeline-history-refresh').disabled=true;
  try{
    const data=await lifelinePostingApi('/api/lifeline-posting/history');
    lifelineHistoryBatches=new Map(data.batches.map(batch=>[batch.batchId,batch]));
    $('#lifeline-history-rows').innerHTML=data.batches.map((batch,index)=>`<tr>${[new Date(batch.createdAt).toLocaleString('en-PH'),batch.batchId,batch.billMonth,batch.paidDate,batch.reference,number.format(batch.requestedCount),number.format(batch.affectedCount),batch.skippedCount===null?'—':number.format(batch.skippedCount),batch.failedCount===null?'—':number.format(batch.failedCount)].map(value=>`<td>${escapeHtml(value)}</td>`).join('')}<td><button type="button" data-lifeline-detail="${index}">View details</button>${batch.legacy?'':`<button type="button" data-lifeline-export="${escapeHtml(batch.batchId)}">Export Excel</button>`}</td></tr><tr id="lifeline-history-detail-${index}" class="lifeline-post-detail" data-batch-id="${escapeHtml(batch.batchId)}" hidden><td colspan="10"></td></tr>`).join('')||'<tr><td colspan="10">No posting transactions yet.</td></tr>';
    $('#lifeline-history-status').textContent=`Showing ${data.batches.length} recent batches.`;
  }catch(error){$('#lifeline-history-status').textContent=error.message}
  finally{lifelineHistoryBusy=false;$('#lifeline-history-refresh').disabled=false}
}
function exportLifelineBatch(batchId){
  const batch=lifelineHistoryBatches.get(batchId);if(!batch||batch.legacy)return;
  const headers=['Office','Source','Entry','Account','Name','Bill month','Previous date','Previous OR','Posting date','New OR','Teller','Result','Detail'];
  const sheets=[['Results',batch.results.filter(row=>row.status!=='skipped')],['Skipped',batch.results.filter(row=>row.status==='skipped')]].map(([name,rows])=>`<Worksheet ss:Name="${name}"><Table>${exportRow([batch.batchId])}${exportRow(headers,true)}${rows.map(row=>exportRow([row.office,row.source,row.entry,String(row.accountNumber??''),row.name,row.billMonth,row.datePaid,row.orCollection,row.newDate,row.newOr,postingTeller(row),row.status,row.reason])).join('')}</Table></Worksheet>`);
  const workbook=`<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Styles><Style ss:ID="Header"><Font ss:Bold="1"/></Style><Style ss:ID="Number"><NumberFormat ss:Format="0"/></Style></Styles>${sheets.join('')}</Workbook>`,link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob([workbook],{type:'application/vnd.ms-excel;charset=utf-8'}));link.download=`Lifeline_${batchId}.xls`;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}
$('#lifeline-confirm-post').addEventListener('click',executeSelectedPaid);
$('#lifeline-import-post').addEventListener('click',executeSelectedPaid);
$('#lifeline-paid-actions').addEventListener('input',()=>{if(!lifelinePostingBusy)invalidatePaidPreview()});
$('#lifeline-paid-actions').addEventListener('change',()=>{if(!lifelinePostingBusy)invalidatePaidPreview()});
$('#lifeline-history-refresh').addEventListener('click',loadLifelineHistory);
$('#lifeline-history-rows').addEventListener('click',event=>{
  const details=event.target.closest('[data-lifeline-detail]'),exportButton=event.target.closest('[data-lifeline-export]');
  if(details){
    const row=$(`#lifeline-history-detail-${details.dataset.lifelineDetail}`),batch=lifelineHistoryBatches.get(row.dataset.batchId);
    if(!row.dataset.loaded&&batch){row.firstElementChild.innerHTML=batch.legacy?`Legacy batch: ${batch.results.map(item=>`${escapeHtml(item.database)} / ${escapeHtml(item.table)}: ${number.format(item.affected)} posted`).join(' · ')}`:`${batch.status==='posting'?'<p>Batch did not finish recording results. Check the live bills before retrying.</p>':''}${postingRowsTable(batch.results)}`;row.dataset.loaded='1'}
    row.hidden=!row.hidden;details.textContent=row.hidden?'View details':'Hide details';
  }
  if(exportButton)exportLifelineBatch(exportButton.dataset.lifelineExport);
});
$('#select-matching-lifeline').addEventListener('click',()=>{
  const groups=buildSheetGroups(),rows=activeSheetKey==='all'?loadedRows:(groups.get(activeSheetKey)?.rows??[]),query=$('#lifeline-search').value.trim().toLowerCase();
  const matches=rows.filter(row=>String(row.flagPaid).trim().toUpperCase()!=='Y'&&(!query||cells.some(key=>String(row[key]??'').toLowerCase().includes(query))));
  const count=new Set([...selectedPaidRows.keys(),...matches.map(paidRowKey)]).size;
  if(count>5000){postingError(new Error('This selection exceeds 5,000 records. Narrow the worksheet or search, or select individual pages.'));return}
  for(const row of matches)selectedPaidRows.set(paidRowKey(row),row);
  renderRows();
});
function setExcelDefaults(){$('#lf-database').value='all';$('#lf-source').value='all';$('#lf-paid-status').value=postingMode?'unpaid':'all';$('#lf-area').value='';$('#lf-book').value='';$('#lf-grid').value='1';$('#lf-rate').value='R';$('#lf-kwh-min').value='0';$('#lf-kwh-max').value='50';$('#lf-4ps').value='yes';if([...$('#lf-month').options].some(option=>option.value==='0726'))$('#lf-month').value='0726'}
function clearOptionalFilters(){$('#lf-database').value='all';$('#lf-source').value='all';$('#lf-paid-status').value=postingMode?'unpaid':'all';$('#lf-area').value='';$('#lf-book').value='';$('#lf-grid').value='all';$('#lf-rate').value='all';$('#lf-kwh-min').value='';$('#lf-kwh-max').value='';$('#lf-4ps').value='all'}
function queueSearch(){clearTimeout(searchTimer);searchTimer=setTimeout(()=>{currentPage=1;renderRows()},180)}

function renderImportMatches(){
  const filter=$('#lifeline-import-filter').value;
  const filtered=filter?importMatches.filter(row=>row.status===filter):importMatches;
  const pages=Math.max(1,Math.ceil(filtered.length/pageSize));
  importPage=Math.min(importPage,pages-1);
  const visible=filtered.slice(importPage*pageSize,(importPage+1)*pageSize);
  $('#lifeline-import-rows').innerHTML=visible.map(row=>`<tr>${[row.accountNumber,row.office,row.name,row.billMonth,paidLabel(row.flagPaid),row.datePaid,row.orCollection,row.collectorCode,
    row.reason??(row.status==='Eligible'&&row.existingPayment?'Eligible · existing date or OR':row.status)]
    .map(value=>`<td>${escapeHtml(value)}</td>`).join('')}</tr>`).join('')||
    `<tr><td colspan="9" class="lifeline-import-empty">${importMatches.length?'No accounts match this filter.':'Choose one Excel workbook to verify its bills.'}</td></tr>`;
  $('#lifeline-import-pagination').hidden=!importMatches.length;
  $('#lifeline-import-page').textContent=`Page ${importPage+1} of ${pages}`;
  $('#lifeline-import-prev').disabled=importPage===0;
  $('#lifeline-import-next').disabled=importPage+1>=pages;
  $('#lifeline-import-stage').disabled=!importedWorkbooks;
  if(importMatches.length){
    const counts=new Map();
    for(const row of importMatches)counts.set(row.status,(counts.get(row.status)??0)+1);
    $('#lifeline-import-status').textContent=[...counts].map(([status,count])=>`${number.format(count)} ${status.toLowerCase()}`).join(' · ');
  }
}

function clearImportMatches(){
  importMatches=[];
  importPage=0;
  if([...selectedPaidRows.values()].some(row=>row.importedAccount)){
    selectedPaidRows.clear();
    renderRows();
  }
  renderImportMatches();
}

if(postingMode){
  $('#lifeline-import-panel').hidden=false;
  $('#lifeline-import-date').value=new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);
  const files=$('#lifeline-import-files'), month=$('#lifeline-import-month'), status=$('#lifeline-import-status');
  const verify=$('#lifeline-import-stage');
  const resetWorkbooks=()=>{
    clearImportMatches();
    importedWorkbooks=undefined;
    month.replaceChildren(new Option('Choose Excel files first',''));
    month.disabled=true;
    verify.disabled=true;
    status.textContent='';
  };
  async function readSelectedWorkbooks(){
    resetWorkbooks();
    const file=files.files[0];
    $('#lifeline-import-file-label').textContent=file?.name??'';
    if(!files.files.length)return;
    setPostingBusy(true);
    status.textContent='Reading workbook…';
    try{
      const {readLifelineWorkbooks}=await import('/lifeline-import.js');
      importedWorkbooks=await readLifelineWorkbooks([file],$('#lifeline-import-default-month').value);
      const {months,duplicates,skippedSheets,invalidRows,bapaRows}=importedWorkbooks;
      month.replaceChildren();
      for(const [value,accounts] of months)month.add(new Option(`${monthLabel(value)} · ${number.format(accounts.size)} accounts`,value));
      status.textContent=`Read ${months.size} bill month(s) · ${duplicates} duplicate rows · ${skippedSheets} excluded sheets · ${bapaRows} BAPA rows · ${invalidRows} invalid rows`;
    }catch(error){status.textContent=error.message}
    finally{setPostingBusy(false);month.disabled=verify.disabled=!importedWorkbooks}
  }
  files.addEventListener('change',readSelectedWorkbooks);
  $('#lifeline-import-default-month').addEventListener('change',readSelectedWorkbooks);
  for(const field of [$('#lifeline-import-date'),$('#lifeline-import-or')]){
    field.addEventListener('input',()=>{if(lifelinePreview?.rows.some(row=>row.importedAccount))invalidatePaidPreview()});
  }
  month.addEventListener('change',()=>{
    clearImportMatches();
    status.textContent='Verify and preview bills for the selected month.';
  });
  verify.addEventListener('click',async()=>{
    const fields=postingFields(true);
    if(!fields.date.reportValidity()||!fields.reference.reportValidity())return;
    clearImportMatches();
    setPostingBusy(true);
    status.textContent='Checking all four billing databases…';
    let matched=false;
    try{
      const accounts=[...importedWorkbooks.months.get(month.value).values()];
      const data=await lifelinePostingApi('/api/lifeline-posting/match',{billMonth:month.value,accounts});
      importMatches=data.rows;
      $('#lifeline-import-filter').value='';
      matched=true;
    }catch(error){status.textContent=error.message}
    finally{setPostingBusy(false);renderImportMatches()}
    if(!matched)return;
    const eligible=importMatches.filter(row=>row.status==='Eligible');
    if(!eligible.length)return;
    selectedPaidRows.clear();
    for(const row of eligible)selectedPaidRows.set(paidRowKey(row),{...row,importedAccount:row.accountNumber});
    renderRows();
    await flagSelectedPaid();
  });
  $('#lifeline-import-filter').addEventListener('change',()=>{importPage=0;renderImportMatches()});
  $('#lifeline-import-prev').addEventListener('click',()=>{importPage--;renderImportMatches()});
  $('#lifeline-import-next').addEventListener('click',()=>{importPage++;renderImportMatches()});
  renderImportMatches();
}
if(postingMode){$('#lifeline-post-history').hidden=false;loadLifelineHistory();document.title='SAMELCO II Lifeline Paid Posting';$('.lifeline-intro h2').innerHTML='Lifeline paid<br><em>batch posting.</em>';$('.lifeline-intro>p').textContent='Load eligible zero-bill lifeliners for a selected bill month, review them, and flag approved records as paid.';$('.lifeline-results .eyebrow').textContent='Posting candidates';$('.lifeline-detail-heading h3').textContent='Selectable lifeline accounts'}else{$('#lifeline-paid-actions').hidden=true;$('#lf-paid-status').closest('label').hidden=true;const titles=['Office','Source','Area','Book','Sequence','Code','Account','Name','Address','Rate','Bill month','kWh','Lifeline subsidy','Senior discount','Senior subsidy','Total bill','Grid','Lifeline class','Master 4Ps flag','VAT Gen','VAT Other','VAT Sys Loss','VAT Trans','VAT Dist','OC 1','OC 2','OC 3'];$('.lifeline-table thead tr').innerHTML=titles.map(title=>`<th>${title}</th>`).join('')}
if(checkerMode){$('#lf-connection-field').style.display='';document.title='SAMELCO II Lifeline Variance Checker';$('.lifeline-intro h2').innerHTML='Lifeline variance<br><em>checker.</em>';$('.lifeline-intro>p').textContent='Compare the stored lifeline amount with the recomputed zero-bill lifeline amount for every qualified consumer.';$('.lifeline-results .eyebrow').textContent='Variance results';$('.lifeline-detail-heading h3').textContent='Bill-level variance listing';const heading=$('.lifeline-table thead tr'),titles=['Office','Source','Area','Book','Sequence','Code','Account','Name','Address','Rate','Bill month','kWh','Stored lifeline','Computed lifeline','Variance','Status','Senior discount','Senior subsidy','Total bill','Grid','Lifeline class','Master 4Ps flag','VAT Gen','VAT Other','VAT Sys Loss','VAT Trans','VAT Dist','OC 1','OC 2','OC 3'];heading.innerHTML=titles.map(title=>`<th>${title}</th>`).join('')}
async function refreshAvailableGrids(){const select=$('#lf-grid'),current=select.value||'all',params=new URLSearchParams({database:$('#lf-database').value,billMonth:$('#lf-month').value,source:$('#lf-source').value,...connectionParams()}),response=await fetch(`/api/lifeline-grids?${params}`),data=await response.json();if(!response.ok)throw new Error(data.error||'Unable to load available grids');select.innerHTML='<option value="all">All available grids</option>'+data.grids.map(grid=>`<option value="${grid}">Grid ${grid}</option>`).join('');select.value=[...select.options].some(option=>option.value===current)?current:'all'}
async function loadTellerAccounts(){const response=await fetch('/api/lifeline-teller-accounts'),data=await response.json();if(!response.ok)throw new Error(data.error||'Unable to load teller accounts.');$('#lifeline-teller-accounts').innerHTML=data.databases.map(office=>`<label>${escapeHtml(office.label)} teller<select class="lifeline-teller-account" data-database="${escapeHtml(office.database)}" data-label="${escapeHtml(office.label)}"><option value="">Select teller account</option>${office.accounts.map(item=>`<option value="${escapeHtml(item.userid)}">${escapeHtml(item.fullname||item.username||`User ${item.userid}`)} · ${escapeHtml(item.username||item.userid)}</option>`).join('')}</select></label>`).join('')}
if(postingMode)loadTellerAccounts().catch(error=>{$('#lifeline-error').textContent=error.message;$('#lifeline-error').hidden=false});
try{const [catalogResponse,monthsResponse]=await Promise.all([fetch('/api/catalog'),fetch('/api/bill-months?' + new URLSearchParams(connectionParams()))]),catalog=await catalogResponse.json(),monthCatalog=await monthsResponse.json();$('#lf-database').innerHTML='<option value="all">All four offices</option>'+catalog.databases.map(item=>`<option value="${escapeHtml(item.database)}">${escapeHtml(item.label)}</option>`).join('');$('#lf-month').innerHTML=monthCatalog.months.map(value=>`<option value="${value}">${monthLabel(value)}</option>`).join('');if(postingMode)for(const value of monthCatalog.months)$('#lifeline-import-default-month').add(new Option(monthLabel(value),value));$('#lifeline-paid-date').value=new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);setExcelDefaults();await refreshAvailableGrids();connection.addEventListener('change',async()=>{
  const button=$('#run-lifeline'),error=$('#lifeline-error');
  connection.disabled=button.disabled=true;
  error.hidden=true;
  try{
    await loadBillMonths();
    await refreshAvailableGrids();
    button.disabled=false;
  }catch(cause){
    error.textContent=cause.message;
    error.hidden=false;
  }finally{
    connection.disabled=false;
  }
});for(const selector of ['#lf-database','#lf-month','#lf-source'])$(selector).addEventListener('change',()=>refreshAvailableGrids().catch(error=>{$('#lifeline-error').textContent=error.message;$('#lifeline-error').hidden=false}));$('#run-lifeline').addEventListener('click',()=>run());$('#excel-defaults').addEventListener('click',async()=>{setExcelDefaults();await refreshAvailableGrids()});$('#clear-lifeline').addEventListener('click',async()=>{clearOptionalFilters();await refreshAvailableGrids()});$('#export-lifeline').addEventListener('click',lifelineExport);$('#lifeline-search').addEventListener('input',queueSearch);$('#lifeline-prev').addEventListener('click',()=>{if(currentPage>1){currentPage--;renderRows()}});$('#lifeline-next').addEventListener('click',()=>{currentPage++;renderRows()});$('#select-visible-lifeline').addEventListener('click',()=>{for(const row of visiblePageRows)if(String(row.flagPaid).trim().toUpperCase()!=='Y')selectedPaidRows.set(paidRowKey(row),row);renderRows()});$('#clear-selected-lifeline').addEventListener('click',()=>{selectedPaidRows.clear();renderRows()});$('#flag-selected-paid').addEventListener('click',flagSelectedPaid)}catch(error){$('#lifeline-error').textContent=error.message;$('#lifeline-error').hidden=false}
