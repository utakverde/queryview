import { unzipEntries, xmlRows } from '/worksheet-reader.js';

const decoder = new TextDecoder();
const headerKey = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const monthPattern = /^(0[1-9]|1[0-2])\d{2}$/;

function readXml(entries, name) {
  const bytes = entries.get(name);
  if (!bytes) throw new Error('The workbook is missing a required worksheet or definition.');
  const doc = new DOMParser().parseFromString(decoder.decode(bytes), 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('The workbook XML could not be read.');
  return doc;
}

export async function readLifelineWorkbooks(files, fallbackMonth) {
  const months = new Map();
  let duplicates = 0, skippedSheets = 0, invalidRows = 0, bapaRows = 0;
  for (const file of files) {
    if (!/\.xlsx$/i.test(file.name) || file.size > 20 * 1024 * 1024) {
      throw new Error('Choose .xlsx workbooks up to 20 MB each.');
    }
    const entries = await unzipEntries(await file.arrayBuffer());
    const workbook = readXml(entries, 'xl/workbook.xml');
    const relationships = readXml(entries, 'xl/_rels/workbook.xml.rels');
    const paths = new Map([...relationships.getElementsByTagNameNS('*', 'Relationship')].map(rel => [
      rel.getAttribute('Id'), rel.getAttribute('Target')
    ]));
    const shared = entries.has('xl/sharedStrings.xml')
      ? [...readXml(entries, 'xl/sharedStrings.xml').getElementsByTagNameNS('*', 'si')].map(item =>
        [...item.getElementsByTagNameNS('*', 't')].map(node => node.textContent).join(''))
      : [];

    for (const sheet of workbook.getElementsByTagNameNS('*', 'sheet')) {
      const name = sheet.getAttribute('name') ?? '';
      if (/late[\s_-]*bills?|\bbapa\b|summary|over[\s_-]*all/i.test(name.replaceAll('_', ' '))) {
        skippedSheets++;
        continue;
      }
      const id = [...sheet.attributes].find(attribute => attribute.localName === 'id')?.value;
      const target = paths.get(id);
      const path = target?.startsWith('/') ? target.slice(1) : `xl/${target}`;
      const bytes = entries.get(path);
      if (!bytes) throw new Error(`Could not read worksheet ${name}.`);
      const rows = xmlRows(decoder.decode(bytes), shared);
      const headerIndex = rows.findIndex(row => row.some(cell => ['accountnumber','accountno'].includes(headerKey(cell))));
      if (headerIndex < 0) continue;
      const headers = rows[headerIndex].map(headerKey);
      const accountHeader = headers.findIndex(value => ['accountnumber','accountno'].includes(value));
      const monthColumn = headers.findIndex(value => value === 'billmonth');
      const nameColumn = headers.findIndex(value => ['name','names','consumername'].includes(value));
      const rateColumn = headers.findIndex(value => value === 'ratecode');
      // The beneficiary template merges its account heading over the row number and account cells.
      const accountColumn = accountHeader === 0 && monthColumn >= 0 && nameColumn >= 2 &&
        !headers.slice(1, nameColumn).some(Boolean) ? nameColumn - 1 : accountHeader;
      for (const row of rows.slice(headerIndex + 1)) {
        const account = String(row[accountColumn] ?? '').trim();
        if (!account || /^total\b/i.test(account)) continue;
        const rawMonth = monthColumn < 0 ? fallbackMonth : String(row[monthColumn] ?? '').trim();
        const billMonth = String(rawMonth ?? '').padStart(4, '0');
        if (!/^[0-9][0-9A-Za-z ._/-]{0,39}$/.test(account) || !monthPattern.test(billMonth)) {
          invalidRows++;
          continue;
        }
        if (['B','L','BAPA'].includes(String(row[rateColumn] ?? '').trim().toUpperCase())) {
          bapaRows++;
          continue;
        }
        if (!months.has(billMonth)) months.set(billMonth, new Map());
        const accounts = months.get(billMonth), key = account.toUpperCase();
        if (accounts.has(key)) duplicates++;
        else accounts.set(key, account);
      }
    }
  }
  if (!months.size) throw new Error('No eligible input rows were found. Include an Account Number column and a Bill Month in MMYY, or select a fallback bill month.');
  return { months, duplicates, skippedSheets, invalidRows, bapaRows };
}
