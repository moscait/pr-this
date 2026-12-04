// Builds small Excel workbooks for tests: a zip (stored, no compression) of the XML parts LogicDistillery reads.

import { crc32 } from 'zlib';

export type Cell = string | number | { f: string };

export interface Sheet {
  name: string;
  /** Rows by 1-based row number, cells in column order from A. */
  rows: Record<number, Cell[]>;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const col = (i: number) => String.fromCharCode(65 + i);

function cellXml(ref: string, c: Cell): string {
  if (typeof c === 'number') return `<c r="${ref}"><v>${c}</v></c>`;
  if (typeof c === 'string') return `<c r="${ref}" t="inlineStr"><is><t>${esc(c)}</t></is></c>`;
  return `<c r="${ref}"><f>${esc(c.f)}</f><v>0</v></c>`;
}

function sheetXml(s: Sheet): string {
  const rows = Object.entries(s.rows)
    .map(([r, cells]) => `<row r="${r}">${cells.map((c, i) => cellXml(`${col(i)}${r}`, c)).join('')}</row>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
}

/** A stored zip of `parts`, with fixed timestamps so the same parts give the same bytes. */
function zip(parts: [string, string][]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of parts) {
    const data = Buffer.from(text, 'utf8');
    const file = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0, 8); // stored
    head.writeUInt16LE(0x0021, 12); // 1980-01-01
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(file.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0021, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(file.length, 28);
    dir.writeUInt32LE(offset, 42);
    locals.push(head, file, data);
    central.push(dir, file);
    offset += head.length + file.length + data.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

/** An .xlsx with `sheets` and defined `names` (`{ VipRate: 'Rates!$B$2' }`). */
export function workbook(sheets: Sheet[], names: Record<string, string> = {}): Buffer {
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const parts: [string, string][] = [
    [
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
    ],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    [
      'xl/workbook.xml',
      `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets>` +
        sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
        '</sheets><definedNames>' +
        Object.entries(names).map(([k, v]) => `<definedName name="${esc(k)}">${esc(v)}</definedName>`).join('') +
        '</definedNames></workbook>',
    ],
    [
      'xl/_rels/workbook.xml.rels',
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
        '</Relationships>',
    ],
    ...sheets.map((s, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)]),
  ];
  return zip(parts);
}

/** A pricing workbook: a named VIP rate, line totals filled down (`lineTotal` with `{r}` for the row), and a net total. */
export function pricing(opts: { rate?: number; lineTotal?: string; net?: string; qty?: [number, number] } = {}): Buffer {
  const [q1, q2] = opts.qty ?? [10, 20];
  // `{r}` in a line total formula is its row, as when a formula is filled down.
  const line = (r: number) => (opts.lineTotal ?? 'B{r}*C{r}').replace(/\{r\}/g, String(r));
  return workbook(
    [
      { name: 'Rates', rows: { 1: ['Parameter', 'Value'], 2: ['VIP Discount Rate', opts.rate ?? 0.05] } },
      {
        name: 'Invoice',
        rows: {
          1: ['Item', 'UnitPrice', 'Qty', 'LineTotal'],
          2: ['Widget', 100, q1, { f: line(2) }],
          3: ['Gadget', 50, q2, { f: line(3) }],
          6: ['Subtotal', { f: 'SUM(D2:D3)' }],
          7: ['Discount', { f: 'B6*VipDiscountRate' }],
          8: ['NetTotal', { f: opts.net ?? 'B6-B7' }],
        },
      },
    ],
    { VipDiscountRate: 'Rates!$B$2' },
  );
}
