import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { simplePdf } from './support/pdf-file.ts';
import { readPdfSections } from '../workers/ingest/pdf.ts';
import { pdfOcr } from '../workers/ingest/pdf-ocr.ts';
import { ingest } from '../workers/ingest/ingest.ts';
import { localDatabase } from './support/local-db.ts';

test('画像ページは全文だけを転記し、脚注ルールの事前登録なしで表と一緒に保持する', async (t) => {
  const bytes = await readFile(new URL('./fixtures/送料表_v1.pdf', import.meta.url));
  const note = '注1 北海道・法人：離島に限り荷物1個につき300円を加算。翌月からは別表を適用。';
  const mock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.store, false);
    assert.equal(body.model, 'gpt-6.2-sol');
    const [label, image] = body.input[1].content;
    assert.equal(body.input[1].content.length, 2);
    assert.match(label.text, /：2$/);
    assert.equal(image.type, 'input_image');
    assert.match(image.image_url, /^data:image\/png;base64,iVBORw0KGgo/);
    return Response.json({
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: JSON.stringify({ pages: [{ page: 2, text: note }] }) }],
        },
      ],
    });
  });
  const sections = await readPdfSections(bytes, pdfOcr({ OPENAI_API_KEY: 'test' }));
  assert.equal(mock.mock.callCount(), 1);
  assert.deepEqual(
    sections.map((s) => s.location),
    ['p.1', 'p.2'],
  );
  assert.match(sections[0].text, /北海道.*法人.*800.*注1/);
  assert.equal(sections[1].text, note);
  assert.ok(sections.every((s) => !('sheetRow' in s)));
});

test('OCR障害、転記の欠落、対象外ページの返信で不完全なPDFを公開候補にしない', async (t) => {
  const bytes = await readFile(new URL('./fixtures/送料表_v1.pdf', import.meta.url));
  const ocr = pdfOcr({ OPENAI_API_KEY: 'test' })!;
  assert.equal(pdfOcr({ OPENAI_API_KEY: 'test', PDF_OCR_MODEL: 'off' }), undefined);
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await assert.rejects(readPdfSections(bytes, ocr), /pdf_ocr_unavailable/);
  for (const [pages, error] of [
    [[], /pdf_ocr_incomplete/],
    [[{ page: 2, text: '【判読不能】' }], /pdf_ocr_incomplete/],
    [[{ page: 1, text: '別のページ' }], /invalid_pdf_ocr/],
  ] as const) {
    mock.mock.mockImplementation(async () =>
      Response.json({
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: JSON.stringify({ pages }) }],
          },
        ],
      }),
    );
    await assert.rejects(readPdfSections(bytes, ocr), error);
  }
});

test('拡張子だけがPDFの原本を拒否する', async () => {
  await assert.rejects(readPdfSections(new TextEncoder().encode('plain')), /invalid_pdf/);
});

const bodyImage = 'q 270 0 0 160 15 20 cm /Scan Do Q';

test('B13: PDFのテキスト量が上限を超えた場合と、ページ数が超過した場合は失敗理由が異なる', async t => {
  const ocr = t.mock.fn(async () => new Map<number, string>());
  const densePage = { text: 'A'.repeat(100001), graphics: '', fontSize: 0.001 };
  await assert.rejects(readPdfSections(simplePdf(Array(3).fill(densePage)), ocr), /pdf_too_complex/);
  const scans = Array(33).fill({ text: '', graphics: bodyImage });
  await assert.rejects(readPdfSections(simplePdf(scans), ocr), /pdf_too_many_pages/);
  assert.equal(ocr.mock.callCount(), 0);
});

test('対象外の本文・添付・転記済みのページが変わってもOCRの送信内容は同一になる', async t => {
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const content = body.input[1].content;
    assert.deepEqual(content.map((part: {type: string}) => part.type),
      ['input_text', 'input_image', 'input_text', 'input_image']);
    for (const [index, number, firstPixel] of [[0, 2, [255, 0, 0, 255]], [2, 4, [0, 255, 0, 255]]] as const) {
      assert.match(content[index].text, new RegExp('：' + number + '$'));
      const url = content[index + 1].image_url;
      assert.match(url, /^data:image\/png;base64,/);
      const png = Buffer.from(url.split(',')[1], 'base64');
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const pixels: Buffer[] = [];
      const chunks: string[] = [];
      for (let offset = 8; offset < png.length;) {
        const length = png.readUInt32BE(offset);
        const chunk = png.toString('ascii', offset + 4, offset + 8);
        chunks.push(chunk);
        if (chunk === 'IDAT') pixels.push(png.subarray(offset + 8, offset + 8 + length));
        offset += 12 + length;
        if (chunk === 'IEND') assert.equal(offset, png.length);
      }
      assert.deepEqual([...new Set(chunks)], ['IHDR', 'IDAT', 'IEND']);
      assert.deepEqual([...inflateSync(Buffer.concat(pixels)).subarray(1, 5)], firstPixel);
    }
    const pages = [{ page: 4, text: '緑の規約' }, { page: 2, text: '赤の規約' }];
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify({ pages }) }] }] });
  });
  for (const secret of ['Confidential A', 'Confidential B']) {
    const bytes = simplePdf([secret, { text: '', graphics: '1 0 0 rg 0 0 300 200 re f' },
      { text: secret, graphics: bodyImage }, { text: '', graphics: '0 1 0 rg 0 0 300 200 re f' }], 8, secret);
    const sections = await readPdfSections(bytes, pdfOcr({ OPENAI_API_KEY: 'test' }), {
      pages: { '3': secret + ' (saved)' },
      async save(batch) { assert.deepEqual(batch, { '2': '赤の規約', '4': '緑の規約' }); },
    });
    assert.deepEqual(sections.map(s => [s.location, s.text]),
      [['p.1', secret], ['p.2', '赤の規約'], ['p.3', secret + ' (saved)'], ['p.4', '緑の規約']]);
  }
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
});

test('文字抽出と保存済みの転記で全ページを読めた場合はOCR事業者を呼ばない', async t => {
  const request = t.mock.method(globalThis, 'fetch', () => assert.fail('OCRの呼び出し'));
  const bytes = simplePdf(['Support hours', { text: '2', graphics: bodyImage }]);
  const sections = await readPdfSections(bytes, pdfOcr({ OPENAI_API_KEY: 'test' }), {
    pages: { '2': '窓口は17時まで。\n2' }, save: async () => assert.fail('転記の再保存'),
  });
  assert.deepEqual(sections, [{ location: 'p.1', text: 'Support hours' }, { location: 'p.2', text: '窓口は17時まで。\n2' }]);
  assert.equal(request.mock.callCount(), 0);
});

test('本文が画像のページは番号・見出しが電子文字でもOCRし、文字ページと小さなロゴはそのまま読む', async () => {
  const logo = 'q 20 0 0 16 10 170 cm /Scan Do Q';
  const fullText = Array(4).fill('Searchable support text in the original PDF.').join('\n');
  const stamp = 'ARCHIVE-'.repeat(14);
  const bytes = simplePdf([
    { text: '1', textY: 7, graphics: bodyImage },
    { text: 'Terms', graphics: bodyImage },
    '2',
    { text: 'Help', graphics: Array(12).fill(logo).join('\n') },
    { text: fullText, graphics: bodyImage },
    { text: 'Page 6', graphics: 'q 120 0 0 100 15 50 cm /Scan Do Q q 120 0 0 100 140 50 cm /Scan Do Q' },
    { text: '7', textY: 7, graphics: 'q 220 0 0 18 30 25 cm /Scan Do Q' },
    { text: stamp, graphics: bodyImage, fontSize: 3 },
  ]);
  await assert.rejects(readPdfSections(bytes), /pdf_page_unreadable/);
  const calls: number[][] = [];
  const sections = await readPdfSections(bytes, async images => {
    const pages = images.map(image => image.number);
    calls.push(pages);
    return new Map([[1, '平日の受付は17時まで。\n1'], [2, '返品には事前の連絡が必要です。'],
      [6, 'Page 6\n離島には追加料金がかかります。'], [7, '受付は17時まで。'], [8, stamp + '\n窓口で本人確認を行います。']]);
  });
  assert.deepEqual(calls, [[1, 2, 6, 7, 8]]);
  assert.deepEqual(sections.map(s => s.text), ['平日の受付は17時まで。\n1', 'Terms\n返品には事前の連絡が必要です。',
    '2', 'Help', fullText, 'Page 6\n離島には追加料金がかかります。', '受付は17時まで。\n7', stamp + '\n窓口で本人確認を行います。']);
  assert.deepEqual(sections.map(s => s.location), ['p.1','p.2','p.3','p.4','p.5','p.6','p.7','p.8']);
});

test('画素数の上限を超えるスキャンも、ページ番号のみで取り込みを完了しない', async () => {
  const bytes = simplePdf([{ text: '1', graphics: bodyImage }], 2400);
  assert.deepEqual(await readPdfSections(bytes, async () => new Map([[1, '画像の本文\n1']])),
    [{ location: 'p.1', text: '画像の本文\n1' }]);
});

test('判読不能・ページ番号のみの転記は保存せず、旧形式の進捗に含まれていても未読ページを再試行する', async () => {
  const bytes = simplePdf([{ text: '1', graphics: bodyImage }, { text: '2', graphics: bodyImage }]);
  const progress = { pages: { '1': '1\n窓口は17時まで。', '2': '判読不能' }, save: async () => assert.fail('不完全な転記の保存') };
  for (const text of ['判読不能', '【判読不能】\n2', '2', 'Page 2']) {
    await assert.rejects(readPdfSections(bytes, async images => {
      const pages = images.map(image => image.number);
      assert.deepEqual(pages, [2]);
      return new Map([[2, text]]);
    }, progress), /pdf_ocr_incomplete/);
  }
  const body = '2\n返品は30日以内。一部判読不能。';
  const sections = await readPdfSections(bytes, async images => {
    const pages = images.map(image => image.number);
    assert.deepEqual(pages, [2]);
    return new Map([[2, body]]);
  }, { ...progress, save: async pages => { assert.deepEqual(pages, { '2': body }); } });
  assert.deepEqual(sections.map(s => s.text), [progress.pages['1'], body]);
});

test('一般のPDFは各ページの本文と位置を保ち、画像ページの転記欠落は公開用本文にしない', async () => {
  const contents = ['Support hours: 9 to 17', 'Returns are accepted within 30 days'];
  assert.deepEqual(
    await readPdfSections(simplePdf(contents)),
    contents.map((text, i) => ({ location: 'p.' + (i + 1), text })),
  );
  const scanned = simplePdf([contents[0], '']);
  await assert.rejects(readPdfSections(scanned), /pdf_page_unreadable/);
  const sections = await readPdfSections(scanned, async images => {
    const pages = images.map(image => image.number);
    assert.deepEqual(pages, [2]);
    return new Map([[2, '受付には予約が必要です。']]);
  });
  assert.deepEqual(sections[1], { location: 'p.2', text: '受付には予約が必要です。' });
});

test('PDFのOCRが途中で失敗した場合は、同じ原本の検証済みページだけを再利用する', async t => {
  const { db, rpc } = await localDatabase();
  t.after(() => db.close());
  const actor = crypto.randomUUID();
  await db.query('insert into auth.users values ($1)', [actor]);
  const bot = await rpc<string>('cs_create_bot', { actor, bot_name: '資料の取り込み' });
  for (const replaceOriginal of [false, true]) {
    const job = crypto.randomUUID();
    const scans = Array.from({ length: 9 }, (_, i) => replaceOriginal ? { text: String(i + 2), textY: 7, graphics: bodyImage } : '');
    let bytes = simplePdf(['alpha', ...scans]);
    const storage = { read: async () => bytes };
    await rpc('cs_reserve_import', { actor, bot, job, document: null, expected_version: 0,
      was_published: false, filename: 'scan.pdf', title: '規約', bytes: bytes.length });
    await rpc('cs_queue_import', { actor, bot, job });

    const completed = [2, 3, 4, 5, 6, 7, 8, 9];
    const calls: number[][] = [];
    const results = (numbers: number[], prefix: string) => new Map(numbers.map(n => [n, prefix + n]));
    await assert.rejects(ingest(job, rpc, storage, { pdf: async images => {
      const numbers = images.map(image => image.number);
      calls.push(numbers);
      return numbers.includes(10) ? new Map() : results(numbers, '初回');
    } }), /pdf_ocr_incomplete/);
    const read = () => db.query<{ state: string; sections: unknown; pdf_ocr_progress: unknown }>(
      'select state, sections, pdf_ocr_progress from cs_private.file_imports where id=$1', [job]);
    const [partial] = (await read()).rows;
    assert.equal(partial.state, 'queued');
    assert.equal(partial.sections, null);
    assert.deepEqual(await rpc('cs_save_pdf_ocr_batch', { job, token: crypto.randomUUID(),
      fingerprint: '0'.repeat(64), chunks: { '2': '期限切れの結果' } }), false);
    if (replaceOriginal) bytes = simplePdf(['bravo', ...scans]);
    await ingest(job, rpc, storage, { pdf: async images => {
      const numbers = images.map(image => image.number);
      calls.push(numbers);
      return results(numbers, '再試行');
    } });
    assert.deepEqual(calls, replaceOriginal ? [completed, [10], completed, [10]] : [completed, [10], [10]]);
    const [ready] = (await read()).rows;
    assert.equal(ready.state, 'review');
    assert.equal(ready.pdf_ocr_progress, null);
    assert.deepEqual(ready.sections, [replaceOriginal ? 'bravo' : 'alpha',
      ...completed.map(n => (replaceOriginal ? '再試行' : '初回') + n), '再試行10']
      .map((text, i) => ({ location: 'p.' + (i + 1), text: i && replaceOriginal ? text + '\n' + (i + 1) : text })));
  }
});
