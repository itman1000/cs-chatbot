import assert from 'node:assert/strict';
import { readFixture } from './support/fixture-file.ts';
import { test } from 'node:test';
import { sourceLocation } from '../app/messages.ts';
import { extractSections } from '../workers/ingest/ingest.ts';
import { imageOcr } from '../workers/ingest/image.ts';

const image = imageOcr({ OPENAI_API_KEY: 'test' });
const fixture = (ext: string) => readFixture('通知設定.' + ext);
function reply(result: unknown, status = 'completed') {
  return Response.json({
    status,
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(result) }],
      },
    ],
  });
}

test('PNG・JPEG・WebPの実バイトを対応する形式で送り、ボタンと位置を節として保持する', async (t) => {
  const sections = [
    { location: '一覧の上部', locationEn: 'Top of the list', label: '配送メール', text: '右に「受け取る」' },
    { location: '画面右下', locationEn: 'Bottom right', label: '変更を保存', text: '「変更を保存」ボタン' },
  ];
  const requests: { type: string; image_url: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    assert.equal(req.store, false);
    assert.equal(req.model, 'gpt-6.2-sol');
    requests.push(req.input[1].content[0]);
    return reply({ sections });
  });
  for (const [ext, mime] of [
    ['png', 'image/png'],
    ['jpg', 'image/jpeg'],
    ['webp', 'image/webp'],
  ]) {
    const bytes = await fixture(ext);
    const parts = await extractSections(bytes, ext === 'jpg' ? '案内.JPEG' : '案内.' + ext, { image });
    assert.deepEqual(parts.map(part => sourceLocation('ja', part)), ['一覧の上部 › 配送メール', '画面右下 › 変更を保存']);
    assert.deepEqual(parts.map(part => sourceLocation('en', part)), ['Top of the list › 配送メール', 'Bottom right › 変更を保存']);
    assert.deepEqual(parts.map(part => part.text), sections.map(section => section.text));
    const request = requests.pop()!;
    assert.equal(request.type, 'input_image');
    assert.equal(request.image_url, 'data:' + mime + ';base64,' + bytes.toString('base64'));
  }
});

test('拡張子不一致やサイズ超過は画像認識を呼ばず、空や不完全な転記を公開候補にしない', async (t) => {
  const png = await fixture('png');
  const mock = t.mock.method(globalThis, 'fetch', async () => reply({ sections: [] }));
  assert.equal(imageOcr({ OPENAI_API_KEY: 'test', IMAGE_OCR_MODEL: 'off' }), undefined);
  await assert.rejects(extractSections(png, '案内.jpg', { image }), /invalid_image/);
  await assert.rejects(
    extractSections(new Uint8Array(2097153), '案内.png', { image }),
    /file_too_large/,
  );
  await assert.rejects(extractSections(png.subarray(0, 40), '案内.png', { image }), /invalid_image/);
  assert.equal(mock.mock.callCount(), 0);
  await assert.rejects(extractSections(png, '案内.png', { image }), /image_unreadable/);
  mock.mock.mockImplementation(async () => reply({ sections: [{ text: '位置なし' }] }));
  await assert.rejects(extractSections(png, '案内.png', { image }), /invalid_image_ocr/);
  mock.mock.mockImplementation(async () => reply({ sections: [] }, 'incomplete'));
  await assert.rejects(extractSections(png, '案内.png', { image }), /image_ocr_incomplete/);
  mock.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(extractSections(png, '案内.png', { image }), /image_ocr_unavailable/);
});
