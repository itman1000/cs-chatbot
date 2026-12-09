import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js/index-native.js';
import { readFixtureRateRows } from '../examples/fixture-rate-rows.ts';
import { extractSections } from '../workers/ingest/ingest.ts';

const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  rels = 'http://schemas.openxmlformats.org/package/2006/relationships',
  office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rel = (id: string, type: string, target: string) =>
  '<Relationship Id="' + id + '" Type="' + office + '/' + type + '" Target="' + target + '"/>';
const header =
  '<row r="2"><c r="B2" t="s"><v>0</v></c><c r="C2" t="inlineStr"><is><t>適用日</t></is></c><c r="D2" t="s"><v>1</v></c></row>';
const data =
  '<row r="8"><c r="B8" t="inlineStr"><is><r><t>東</t></r><r><t>倉庫</t></r></is></c><c r="C8" s="1"><v>1</v></c><c r="D8"><v>640</v></c></row>';
async function workbook(content: string, extras = '', epoch = true) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  const sheet = (inner: string) =>
    '<worksheet xmlns="' + ns + '"><sheetData>' + inner + '</sheetData>' + extras + '</worksheet>';
  const files: Record<string, string> = {
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
    '_rels/.rels':
      '<Relationships xmlns="' +
      rels +
      '">' +
      rel('b', 'officeDocument', 'xl/workbook.xml') +
      '</Relationships>',
    'xl/workbook.xml':
      '<workbook xmlns="' +
      ns +
      '" xmlns:r="' +
      office +
      '"><workbookPr date1904="' +
      (epoch ? '1' : '0') +
      '"/><sheets><sheet name="日別" r:id="one"/><sheet name="参考" state="hidden" r:id="two"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<Relationships xmlns="' +
      rels +
      '">' +
      rel('one', 'worksheet', 'worksheets/one.xml') +
      rel('two', 'worksheet', 'worksheets/two.xml') +
      rel('str', 'sharedStrings', 'strings.xml') +
      rel('fmt', 'styles', 'styles.xml') +
      '</Relationships>',
    'xl/worksheets/one.xml': sheet(content),
    'xl/worksheets/two.xml': sheet(data),
    'xl/strings.xml':
      '<sst xmlns="' +
      ns +
      '"><si><t>倉庫</t></si><si><r><t>料金</t></r><r><t>（円／個）</t></r></si></sst>',
    'xl/styles.xml':
      '<styleSheet xmlns="' +
      ns +
      '"><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
  };
  files['xl/worksheets/_rels/one.xml.rels'] =
    '<Relationships xmlns="' +
    rels +
    '">' +
    rel('tbl', 'table', '../tables/rates.xml') +
    '</Relationships>';
  files['xl/tables/rates.xml'] =
    '<table xmlns="' +
    ns +
    '" ref="B2:D8"><tableColumns count="3"><tableColumn id="1" name="倉庫"/><tableColumn id="2" name="適用日"/><tableColumn id="3" name="料金（円／個）"/></tableColumns></table>';
  for (const [name, xml] of Object.entries(files)) await writer.add(name, new TextReader(xml));
  return writer.close();
}
test('XLSX取り込みでは定型の料金表でもセルを保存せず、非表示シートを含むシート名を保持する', async () => {
  assert.deepEqual(await extractSections(await workbook(header + data), '料金表.xlsx'), [
    { location: '日別', text: '回答時にExcel原本を参照します。' },
    { location: '参考', text: '回答時にExcel原本を参照します。' },
  ]);
  await assert.rejects(extractSections(await readFile(new URL('./fixtures/配送先変更手順.docx', import.meta.url)), '料金表.xlsx'), /invalid_xlsx/);
});

test('無料デモの料金照合は共有文字列・インライン文字・表示シートの実セル位置と日付方式を保つ', async () => {
  for (const [epoch, date] of [
    [true, '1904-01-02'],
    [false, '1900-01-01'],
  ] as const) {
    const result = await readFixtureRateRows(
      await workbook(
        header + data,
        '<tableParts xmlns:r="' + office + '"><tablePart r:id="tbl"/></tableParts>',
        epoch,
      ),
    );
    assert.equal(result.length, 1);
    assert.deepEqual(result[0].sheetRow.values, { B: '東倉庫', C: date, D: 640 });
    assert.equal(result[0].location, '日別 8行目（B8:D8）');
    assert.equal(result[0].sheetRow.columns[1].type, 'date');
    assert.equal(result[0].sheetRow.columns[2].unit, '円／個');
  }
});
test('Excelの金額を確定できない数式・結合・空欄や別形式の原本は無料デモの定型照合から除く', async () => {
  await assert.rejects(
    readFixtureRateRows(await workbook(header + data.replace('<v>640', '<f>1+1</f><v>640'))),
    /xlsx_unsupported/,
  );
  await assert.rejects(
    readFixtureRateRows(
      await workbook(header + data, '<mergeCells><mergeCell ref="B8:C8"/></mergeCells>'),
    ),
    /xlsx_unsupported/,
  );
  await assert.rejects(
    readFixtureRateRows(await workbook(header + data.replace('<v>640</v>', ''))),
    /xlsx_layout/,
  );
  await assert.rejects(
    readFixtureRateRows(await readFile(new URL('./fixtures/配送先変更手順.docx', import.meta.url))),
    /invalid_xlsx/,
  );
});
