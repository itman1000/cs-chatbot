import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFixture } from './support/fixture-file.ts';
import { extractSections } from '../workers/ingest/ingest.ts';

import { illustratedWord, namespaces, paragraph, picture, drawing, relation, relationships, warehouseGuide, word, wordFile } from './support/word-file.ts';

const filename = '配送先変更手順.docx';
test('同梱Wordは発送前と発送後の見出し・改行・手順を原本どおり抽出する', async () => {
  const bytes = await readFixture(filename);
  const sections = await extractSections(bytes, filename);
  assert.deepEqual(
    sections.map((s) => s.location),
    ['本文', '発送前の変更', '発送後の問い合わせ', 'フッター'],
  );
  assert.equal(
    sections[1].text,
    '「注文履歴」で対象の注文を開きます。\n「配送先を変更」を選び、新しい住所を入力して「保存」を押します。',
  );
  assert.match(sections[2].text, /発送後.*窓口/);
  assert.equal(sections[3].text, '青波便　利用ガイド　／　架空のサポート資料');
});
test('Wordの段落スタイルの継承と直接指定を反映し、文字列を見出しとして誤認しない', async () => {
  const styles =
    '<q:style q:type="paragraph" q:styleId="root"><q:pPr><q:outlineLvl q:val="0"/></q:pPr></q:style><q:style q:type="paragraph" q:styleId="custom"><q:basedOn q:val="root"/></q:style>';
  const body =
    '<q:p><q:pPr><q:pStyle q:val="custom"/></q:pPr><q:r><q:t>配送</q:t></q:r></q:p>' +
    '<q:p><q:pPr><q:outlineLvl q:val="1"/></q:pPr><q:r><q:t>受付</q:t></q:r></q:p>' +
    '<q:p><q:pPr><q:pStyle q:val="custom"/><q:outlineLvl q:val="9"/></q:pPr><q:r><q:t># 原本 &amp; </q:t></q:r><q:hyperlink><q:r><q:t>手順</q:t></q:r></q:hyperlink><q:del><q:r><q:delText>削除済</q:delText></q:r></q:del></q:p>';
  const sections = await extractSections(await wordFile(body, styles), 'test.DOCX');
  assert.deepEqual(sections, [{ location: '配送 › 受付', text: '# 原本 & 手順' }]);
});
test('Wordの表は見出しの下で行・列・空欄を保ち、セル内の段落と前後の説明を順に取り込む', async () => {
  const para = (s: string) => '<q:p><q:r><q:t>' + s + '</q:t></q:r></q:p>';
  const cell = (body: string) => '<q:tc><q:tcPr/>' + body + '</q:tc>';
  const hidden = '<q:r><q:rPr><q:vanish/></q:rPr><q:t>旧料金</q:t></q:r>';
  const header = '<q:tr><q:trPr><q:tblHeader/></q:trPr>' +
    [para('区分'), para('料金'), para('備考')].map(cell).join('') + '</q:tr>';
  const data = '<q:tr>' + cell(para('通常')) + cell('<q:p>' + hidden + '<q:r><q:t>800円</q:t></q:r></q:p>') +
    cell('<q:p/>') + '</q:tr><q:tr>' + cell(para('離島')) + cell(para('1,100円')) +
    cell(para('A|B') + para('翌日')) + '</q:tr>';
  const document = '<q:p><q:pPr><q:outlineLvl q:val="0"/></q:pPr><q:r><q:t>送料</q:t></q:r></q:p>' +
    para('1箱あたり。') + '<q:tbl><q:tblPr/><q:tblGrid/>' + header + data + '</q:tbl>' + para('税込です。');
  assert.deepEqual(await extractSections(await wordFile(document), filename), [{
    location: '送料',
    text: '1箱あたり。\n\n| 区分 | 料金 | 備考 |\n| --- | --- | --- |\n| 通常 | 800円 |  |\n| 離島 | 1,100円 | A\\|B<br>翌日 |\n\n税込です。',
  }]);
});
test('形式違い、破損、展開上限超過、不正な表を失敗として扱い、不完全な節を返さない', async () => {
  const excel = await readFixture('保管料.xlsx');
  await assert.rejects(extractSections(excel, filename), /invalid_docx/);
  await assert.rejects(extractSections(new Uint8Array([1, 2, 3]), filename), /invalid_docx/);
  await assert.rejects(extractSections(await wordFile('<q:p>'), filename), /invalid_docx/);
  await assert.rejects(
    extractSections(await wordFile('<q:p><q:r><q:t>案内</q:t></q:r></q:p><q:tbl/>'), filename),
    /docx_invalid_table/,
  );
  const long = await wordFile('<q:p><q:r><q:t>' + 'a'.repeat(2 * 1024 * 1024) + '</q:t></q:r></q:p>');
  await assert.rejects(extractSections(long, filename), /docx_too_complex/);
});

test('縦横の結合と旧形式の横結合で値を複製せず、開始・終了の行列を保持する', async () => {
  const cell = (value: string, properties = '') => '<q:tc><q:tcPr>' + properties + '</q:tcPr>' + paragraph(value) + '</q:tc>';
  const both = '<q:gridSpan q:val="2"/>';
  const rows = [
    cell('共同区分', both + '<q:vMerge q:val="restart"/>') + cell('早朝'),
    cell('', both + '<q:vMerge/>') + cell('休日'),
    cell('小計', '<q:hMerge q:val="restart"/>') + cell('', '<q:hMerge/>') + cell('500円'),
    '<q:trPr><q:gridBefore q:val="2"/></q:trPr>' + cell('対象外'),
  ];
  const actual = await extractSections(await wordFile('<q:tbl>' + rows.map(row => '<q:tr>' + row + '</q:tr>').join('') + '</q:tbl>'), filename);
  assert.equal(actual[0].text, ['1〜2行・1〜2列：共同区分', '1行・3列：早朝', '2行・3列：休日',
    '3行・1〜2列：小計', '3行・3列：500円', '4行・3列：対象外'].join('\n'));
  const bad = '<q:tbl><q:tr>' + rows[0] + '</q:tr><q:tr>' + cell('', '<q:vMerge/>') + '</q:tr></q:tbl>';
  await assert.rejects(extractSections(await wordFile(bad), filename), /docx_invalid_table/);
});
test('入れ子表・埋め込み画像・脚注内の画像を各参照元からたどり、未使用の注と区切りは含めない', async () => {
  const data = await illustratedWord();
  const calls: string[] = [];
  const sections = await extractSections(data, filename, { image: async (_, mime) => {
    calls.push(mime);
    return [{ location: '右上', text: mime === 'image/png' ? '通知ボタン' : '保存ボタン' }];
  } });
  assert.deepEqual(calls, ['image/png', 'image/jpeg']);
  assert.deepEqual(sections, [
    { location: '配送案内', text: '1行・1〜2列：適用地域\n2行・1列：離島\n2行・2列：〔入れ子表1〕\n\n通知を設定〔図1〕〔脚注1〕' },
    { location: '配送案内 › 入れ子表1', locationEn: '配送案内 › Nested table 1', text: '| 追加300円 |' },
    { location: '配送案内 › 図1', locationEn: '配送案内 › Figure 1', text: '右上：通知ボタン' },
    { location: '配送案内 › 脚注1', locationEn: '配送案内 › Footnote 1', text: '法人のみ。〔図2〕' },
    { location: '配送案内 › 脚注1 › 図2', locationEn: '配送案内 › Footnote 1 › Figure 2', text: '右上：保存ボタン' },
  ]);
  await assert.rejects(extractSections(data, filename), /image_ocr_disabled/);
});
test('同じ画像は1回の認識で各位置に引用でき、代替テキストがあれば認識無効でも読める', async () => {
  const png = await readFixture('通知設定.png');
  const p = '<q:p><q:r>' + picture('id', '配送の流れ') + picture('id', '再掲') + '</q:r></q:p>';
  const bytes = await wordFile(p, '', relation('id', 'image', '../photo.png'), { 'photo.png': png });
  const result = await extractSections(bytes, filename);
  assert.deepEqual(result.map(s => s.text), ['〔図1〕〔図2〕', '配送の流れ', '再掲']);
  let calls = 0;
  await extractSections(bytes, filename, { image: async () => { calls++; return [{ location: '図中', text: '引渡し' }]; } });
  assert.equal(calls, 1);
});
test('Word図形のテキストボックスを1回だけ読み、SmartArtはラベル・接続順を取り込む', async () => {
  const shape = '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><mc:Choice Requires="wps"><q:drawing><wps:wsp>' +
    '<a:prstGeom prst="rightArrow"/><wps:txbx><q:txbxContent>' + paragraph('次の手順') +
    '</q:txbxContent></wps:txbx></wps:wsp></q:drawing></mc:Choice><mc:Fallback><q:pict>古い表示</q:pict></mc:Fallback></mc:AlternateContent>';
  const diagram = '<q:drawing><d:relIds xmlns:d="' + drawing + 'diagram" r:dm="diagram"/></q:drawing>';
  const pt = (id: string, text: string) => '<d:pt modelId="' + id + '"><d:t><a:p><a:r><a:t>' + text + '</a:t></a:r></a:p></d:t></d:pt>';
  const diagramXml = '<d:dataModel xmlns:d="' + drawing + 'diagram" xmlns:a="' + drawing + 'main"><d:ptLst>' +
    pt('1','受付') + pt('2','配送') + '</d:ptLst><d:cxnLst><d:cxn srcId="1" destId="2"/></d:cxnLst></d:dataModel>';
  const parts = await extractSections(await wordFile('<q:p><q:r>' + shape + diagram + '</q:r></q:p>',
    '', relation('diagram', 'diagramData', 'data.xml'), { 'docs/data.xml': diagramXml }), filename);
  assert.deepEqual(parts.map(s => s.text), ['〔図1〕〔図2〕', '図形：rightArrow\n次の手順', '項目1：受付\n項目2：配送\n項目1 → 項目2']);
});
test('未解決の注・壊れた参照で部分公開せず、文末脚注の再参照は同じ本文に結びつける', async () => {
  const body = '<q:p><q:r><q:endnoteReference q:id="8"/></q:r></q:p>';
  const data = { 'docs/n.xml': '<q:endnotes xmlns:q="' + word + '"><q:endnote q:id="8">' + paragraph('受付日基準') + '</q:endnote></q:endnotes>' };
  const notes = relation('n', 'endnotes', 'n.xml');
  assert.deepEqual((await extractSections(await wordFile(body + body, '', notes, data), filename)).map(s => s.text),
    ['〔文末脚注1〕\n\n〔文末脚注1〕', '受付日基準']);
  await assert.rejects(extractSections(await wordFile(body.replace('"8"', '"9"'), '', notes, data), filename), /invalid_docx/);
  let calls = 0;
  const linked = relation('outside', 'image', 'https://example.test/image.png').replace('/>', ' TargetMode="External"/>');
  await assert.rejects(extractSections(await wordFile('<q:p><q:r>' + picture('outside') + '</q:r></q:p>', '', linked), filename,
    { image: async () => { calls++; return []; } }), /invalid_docx/);
  assert.equal(calls, 0);
});

test('トリミングされた図は代替テキストを読み、非表示領域を含む画像を認識に送らない', async () => {
  const trimmed = (alt: string) => '<q:p><q:r>' + picture('photo', alt)
    .replace('</pic:blipFill>', '<a:srcRect l="20000"/></pic:blipFill>') + '</q:r></q:p>';
  const readers = { image: async () => assert.fail('cropped bitmap must stay private') };
  const result = await extractSections(await wordFile(trimmed('確認ボタン')), filename, readers);
  assert.equal(result[1].text, '確認ボタン');
  await assert.rejects(extractSections(await wordFile(trimmed('')), filename, readers), /docx_unreadable_figure/);
});

test('非表示の図は本文・出典・画像認識に含めない', async () => {
  const hidden = picture('private').replace('<wp:docPr ', '<wp:docPr hidden="1" ');
  const bytes = await wordFile(paragraph('公開手順') + '<q:p><q:r>' + hidden + '</q:r></q:p>');
  const sections = await extractSections(bytes, filename, { image: async () => assert.fail('hidden figure') });
  assert.deepEqual(sections, [{ location: '本文', locationEn: 'Body', text: '公開手順' }]);
});

test('Wordのヘッダー・フッターはセクションごとに適用し、前節からの継承・差し替え・先頭偶数の設定に従う', async () => {
  for (const evenPages of [false, true]) {
    const sections = await extractSections(await warehouseGuide(evenPages), filename);
    assert.equal(sections.find(s => s.text === '東倉庫の表紙用注記')?.locationEn, 'Section 1 › 東倉庫 › Footer (first page)');
    assert.equal(sections.find(s => s.text === '偶数ページ用注記')?.locationEn,
      evenPages ? 'Section 1 › 東倉庫 › Footer (even pages, excluding first page)' : undefined);
    for (const [index, name, cutoff] of [[1, '東倉庫', 12], [2, '西倉庫', 14]] as const) {
      const standard = evenPages ? (index === 1 ? '（奇数ページ・先頭を除く）' : '（奇数ページ）') :
        (index === 1 ? '（先頭ページ以外）' : '');
      const prefix = 'セクション' + index + ' › ' + name + ' › ';
      const get = (label: string) => sections.find(section => section.location === prefix + label)?.text;
      assert.equal(get('ヘッダー' + standard), '受付時間は日本時間です。');
      assert.equal(get('フッター' + standard), '土曜は' + cutoff + '時まで。');
      assert.equal(get('フッター（先頭ページ）'), index === 1 ? '東倉庫の表紙用注記' : undefined);
      assert.equal(get(index === 1 ? 'フッター（偶数ページ・先頭を除く）' : 'フッター（偶数ページ）'), evenPages ? '偶数ページ用注記' : undefined);
    }
    assert.ok(!sections.some(section => section.text.includes('未使用')));
  }
});

test('有効なWordヘッダーの参照切れ、種別違い、外部参照は部分的な取り込みを防ぐ', async () => {
  const body = paragraph('本文') + '<q:sectPr><q:headerReference q:type="default" r:id="head"/></q:sectPr>';
  for (const link of ['', relation('head', 'footer', 'absent.xml'), relation('head', 'header', 'absent.xml'),
    relation('head', 'header', 'https://example.test/header.xml').replace('/>', ' TargetMode="External"/>')]) {
    await assert.rejects(extractSections(await wordFile(body, '', link), filename), /invalid_docx/);
  }
});

test('フッター内の表と図をその位置に取り込み、図はフッター自身の画像参照を使う', async () => {
  const footer = '<q:ftr' + namespaces + '><q:tbl><q:tr><q:tc>' + paragraph('離島は翌日受付') +
    '</q:tc></q:tr></q:tbl><q:p><q:r>' + picture('photo') + '</q:r></q:p></q:ftr>';
  const document = paragraph('配送') + '<q:sectPr><q:footerReference q:type="default" r:id="f"/></q:sectPr>';
  const png = await readFixture('通知設定.png');
  const bytes = await wordFile(document, '', relation('f', 'footer', '../parts/footer.xml'), {
    'parts/footer.xml': footer, 'parts/_rels/footer.xml.rels': relationships(relation('photo', 'image', '../media/f.png')),
    'media/f.png': png,
  });
  const sections = await extractSections(bytes, filename, {
    image: async () => [{ location: '図中', text: '通知を設定する' }],
  });
  assert.match(sections.find(s => s.location === 'フッター')!.text, /離島は翌日受付[\s\S]*〔図1〕/);
  assert.match(sections.find(s => s.location === 'フッター › 図1')!.text, /通知を設定する/);
  assert.equal(sections.find(s => s.location === 'フッター › 図1')!.locationEn, 'Footer › Figure 1');
});
