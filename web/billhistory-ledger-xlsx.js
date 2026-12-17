const encoder=new TextEncoder();
const xml=value=>String(value??'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]));
const u16=value=>new Uint8Array([value&255,value>>>8&255]);
const u32=value=>new Uint8Array([value&255,value>>>8&255,value>>>16&255,value>>>24&255]);
function join(parts){const result=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let offset=0;for(const part of parts){result.set(part,offset);offset+=part.length}return result}
function crc32(bytes){let crc=0xffffffff;for(const byte of bytes){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)}return(crc^0xffffffff)>>>0}
function zip(files){const local=[],central=[];let offset=0;for(const [name,content] of Object.entries(files)){const nameBytes=encoder.encode(name),data=encoder.encode(content),crc=crc32(data),head=join([u32(0x04034b50),u16(20),u16(0x800),u16(0),u16(0),u16(0),u32(crc),u32(data.length),u32(data.length),u16(nameBytes.length),u16(0),nameBytes]),entry=join([head,data]);local.push(entry);central.push(join([u32(0x02014b50),u16(20),u16(20),u16(0x800),u16(0),u16(0),u16(0),u32(crc),u32(data.length),u32(data.length),u16(nameBytes.length),u16(0),u16(0),u16(0),u16(0),u32(0),u32(offset),nameBytes]));offset+=entry.length}const directory=join(central);return join([...local,directory,u32(0x06054b50),u16(0),u16(0),u16(central.length),u16(central.length),u32(directory.length),u32(offset),u16(0)])}
function column(index){let name='';for(let n=index+1;n;n=Math.floor((n-1)/26))name=String.fromCharCode(65+(n-1)%26)+name;return name}
export function buildBillhistoryLedgerXlsx(rows,area){
  const headers=['Office','Account number','Name','Rate code','Address','Area','Book','Bill month','Total bill','Multiplier','kWh','Serial','Collector'];
  const keys=['office','accountNumber','name','rateCode','address','area','book','billMonth','totalBill','multiplier','kwh','serial','collector'];
  return buildLedgerWorkbook(`Area ${area} ledger`,headers,rows.map(row=>keys.map(key=>String(row[key]??''))));
}

function buildLedgerWorkbook(sheetName,headers,records,consumption=[]){
  const values=[headers,...records];
  const chartRows=consumption.length?[['Consumption month','Monthly kWh'],...consumption]:[];
  const body=Array.from({length:Math.max(values.length,chartRows.length)},(_,index)=>{
    const row=index+1;
    const cells=(values[index]??[]).map((value,col)=>workbookCell(value,column(col)+row,index===0));
    cells.push(...(chartRows[index]??[]).map((value,col)=>workbookCell(value,column(headers.length+1+col)+row,index===0)));
    return `<row r="${row}">${cells.join('')}</row>`;
  }).join('');
  const last=column(headers.length-1);
  const files={
    '[Content_Types].xml':'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels':'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml':`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'xl/styles.xml':'<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="10"/><name val="Aptos"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="10"/><name val="Aptos"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF155F46"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0" fillId="0" borderId="0" xfId="0"/><xf fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml':`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>${body}</sheetData><autoFilter ref="A1:${last}${values.length}"/></worksheet>`
  };
  if(consumption.length)addConsumptionChart(files,sheetName,headers.length,consumption.length);
  return zip(files);
}

function workbookCell(value,ref,header){
  if(typeof value==='number')return `<c r="${ref}"><v>${value}</v></c>`;
  return `<c r="${ref}" t="inlineStr"${header?' s="1"':''}><is><t>${xml(value)}</t></is></c>`;
}

function numericBillValue(value){
  const text=String(value??'').trim();
  const parsed=Number(text);
  return text&&Number.isFinite(parsed)?parsed:'';
}

export function buildAccountLedgerXlsx(rows){
  const headers=['Bill month','kWh','Total bill (PHP)','Status','Date paid','OR collection','Source','Office','Account number','Consumer name','Address'];
  const monthlyKwh=new Map();
  const records=rows.map(row=>{
    const kwh=numericBillValue(row.kwh);
    const month=/^(0[1-9]|1[0-2])(\d{2})$/.exec(String(row.billMonth??'').trim());
    if(month&&kwh!==''){
      const period=`20${month[2]}-${month[1]}`;
      monthlyKwh.set(period,(monthlyKwh.get(period)??0)+kwh);
    }
    return [row.billMonth,kwh,numericBillValue(row.totalBill),String(row.flagPaid).toUpperCase()==='Y'?'Paid':'Unpaid',
      row.datePaid,row.orCollection,row.source,row.office,row.masterAccountNumber||row.accountNumber,
      row.masterName||row.name,row.masterAddress||row.address];
  });
  const consumption=[...monthlyKwh].sort(([a],[b])=>a.localeCompare(b));
  return buildLedgerWorkbook('Bill ledger',headers,records,consumption);
}

function addConsumptionChart(files,sheetName,ledgerColumns,monthCount){
  const office='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const chartNs='http://schemas.openxmlformats.org/drawingml/2006/chart';
  const drawingNs='http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
  const artNs='http://schemas.openxmlformats.org/drawingml/2006/main';
  const relationships=(type,target)=>`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${office}/${type}" Target="${target}"/></Relationships>`;
  const firstChartCol=ledgerColumns+4;
  const monthRange=`${xml(sheetName)}'!$${column(ledgerColumns+1)}$2:$${column(ledgerColumns+1)}$${monthCount+1}`;
  const kwhRange=`${xml(sheetName)}'!$${column(ledgerColumns+2)}$2:$${column(ledgerColumns+2)}$${monthCount+1}`;
  files['[Content_Types].xml']=files['[Content_Types].xml'].replace('</Types>',`
    <Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>
    <Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>
    </Types>`);
  files['xl/worksheets/sheet1.xml']=files['xl/worksheets/sheet1.xml'].replace('</worksheet>',`<drawing xmlns:r="${office}" r:id="rId1"/></worksheet>`);
  files['xl/worksheets/_rels/sheet1.xml.rels']=relationships('drawing','../drawings/drawing1.xml');
  files['xl/drawings/_rels/drawing1.xml.rels']=relationships('chart','../charts/chart1.xml');
  files['xl/drawings/drawing1.xml']=`<xdr:wsDr xmlns:xdr="${drawingNs}" xmlns:a="${artNs}">
    <xdr:twoCellAnchor>
      <xdr:from><xdr:col>${firstChartCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
      <xdr:to><xdr:col>${firstChartCol+13}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>23</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>
      <xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr id="1" name="Monthly consumption"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>
        <xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
        <a:graphic><a:graphicData uri="${chartNs}"><c:chart xmlns:c="${chartNs}" xmlns:r="${office}" r:id="rId1"/></a:graphicData></a:graphic>
      </xdr:graphicFrame><xdr:clientData/>
    </xdr:twoCellAnchor>
  </xdr:wsDr>`;
  files['xl/charts/chart1.xml']=`<c:chartSpace xmlns:c="${chartNs}" xmlns:a="${artNs}">
    <c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Monthly consumption (kWh)</a:t></a:r></a:p></c:rich></c:tx></c:title>
      <c:plotArea><c:layout/><c:lineChart><c:grouping val="standard"/>
        <c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>kWh</c:v></c:tx>
          <c:marker><c:symbol val="${monthCount===1?'circle':'none'}"/></c:marker>
          <c:cat><c:strRef><c:f>'${monthRange}</c:f></c:strRef></c:cat>
          <c:val><c:numRef><c:f>'${kwhRange}</c:f></c:numRef></c:val>
        </c:ser><c:axId val="1"/><c:axId val="2"/></c:lineChart>
        <c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/><c:crossAx val="2"/><c:crosses val="autoZero"/><c:tickLblSkip val="${Math.ceil(monthCount/12)}"/></c:catAx>
        <c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="1"/><c:crosses val="autoZero"/></c:valAx>
      </c:plotArea><c:plotVisOnly val="1"/>
    </c:chart>
  </c:chartSpace>`;
}
