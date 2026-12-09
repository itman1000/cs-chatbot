import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { anthropic, openai, type AnswerInput } from '../workers/answer/answer.ts';
import { gemini } from '../workers/answer/gemini.ts';
import { workbookInstructions, workbookLocations } from '../workers/answer/workbooks.ts';

const bytes = await readFile(new URL('./fixtures/窓口別配送料.xlsx', import.meta.url));
function input(): AnswerInput {
  return { bot: randomUUID(), history: [], question: '北浜の離島送料は？',
    sources: [{ id: randomUUID(), title: '窓口別配送料', version: 1, text: '', workbook: {
      importId: randomUUID(), size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    } }] };
}

test('原本のサイズ・内容が取り込み時と違うと、欠落した資料で回答を続けない', async t => {
  const noUpload = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network call'); });
  const changed = Buffer.from(bytes);
  changed[0] = 0;
  for (const original of [changed, bytes.subarray(1)]) {
    await assert.rejects(openai('test', '30m', { read: async () => original })('fixed', input(), () => {}), /workbook_original_changed/);
  }
  assert.equal(noUpload.mock.callCount(), 0);
});

test('Excelの引用にはコード実行と実在するシート・有効なセル番地を要求する', () => {
  const { sources } = input();
  const files = new Map([[sources[0].id, { fileId: 'file', sheets: ['窓口案内'], until: Infinity }]]);
  const read = (sheet: string, range: string, ran = true) => workbookLocations(
    { kind: 'answer', cited: ['S1'], excelCells: [{ source: 'S1', sheet, range }] }, sources, files, ran);
  assert.throws(() => read('窓口案内', 'B2', false), /missing_workbook_evidence/);
  assert.throws(() => read('架空シート', 'A1'), /invalid_workbook_evidence/);
  for (const range of ['B0', 'XFE2', 'A1048577', 'D3:A1', 'A2;B3'])
    assert.throws(() => read('窓口案内', range), /invalid_workbook_evidence/);
  assert.deepEqual(read('窓口案内', 'A2:C3'), { [sources[0].id]: '窓口案内 A2:C3' });
  const prior = [{ source: 'S1', sheet: '窓口案内', range: 'C3' }];
  for (const cell of [{ ...prior[0], range: 'C4' }, { ...prior[0], sheet: '地域加算' }]) {
    assert.throws(() => workbookLocations({ kind: 'findings', findings: [{ evidence: [{ source: 'S1' }] }],
      excelCells: [cell] }, sources, files, false, prior), /missing_workbook_evidence/);
  }
});

test('GeminiにはExcel原本を添付し、コード実行後の回答とシート・セルの根拠を記録する', async t => {
  const data = input(), source = data.sources[0];
  let outcome = 'OUTCOME_OK';
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    const file = req.contents[0].parts[1].inlineData;
    const name = source.workbook!.importId + '.xlsx';
    assert.equal(file.mimeType, 'text/plain');
    assert.equal(file.displayName, name + '.txt');
    const [embeddedName, payload] = Buffer.from(file.data, 'base64').toString('ascii').split('\n');
    assert.equal(embeddedName, name);
    assert.deepEqual(Buffer.from(payload, 'base64'), bytes);
    assert.deepEqual(req.tools, [{ codeExecution: {} }]);
    assert.ok(req.systemInstruction.parts[0].text.includes(workbookInstructions));
    if (data.verificationRetry) assert.match(req.systemInstruction.parts[0].text, /この呼び出しで原本をPythonで開き/);
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [
      { text: '先に確認します。' }, { codeExecutionResult: { outcome } }, { thought: true, text: '計算の確認' },
      { text: JSON.stringify({ kind: 'answer', text: '780円です。', cited: ['S1'],
        excelCells: [{ source: 'S1', sheet: '窓口案内', range: 'C3' }] }) },
    ] } }], usageMetadata: { promptTokenCount: 120, toolUsePromptTokenCount: 5, thoughtsTokenCount: 10,
      candidatesTokenCount: 32, cachedContentTokenCount: 60 } });
  });
  const generate = gemini('test', { read: async () => bytes });
  const result = await generate('gemini-4-neon', data, () => ({ usage }) => {
    assert.deepEqual(usage, { input: 125, output: 42, cached: 60, inputPartial: false, outputPartial: false });
  }) as { cited: string[]; workbookLocations: object };
  assert.deepEqual(result.cited, [source.id]);
  assert.deepEqual(result.workbookLocations, { [source.id]: '窓口案内 C3' });
  outcome = 'OUTCOME_FAILED';
  await assert.rejects(generate('gemini-4-neon', data, () => {}), /missing_workbook_evidence/);
  data.verificationRetry = 'workbook';
  data.answerDraft = { text: '780円です。', cited: ['S1'], excelCells: [{ source: 'S1', sheet: '窓口案内', range: 'C3' }] };
  await assert.rejects(generate('gemini-4-neon', data, () => {}), /missing_workbook_evidence/);
});

test('Anthropicにも同じ原本を渡し、取得期限前に消えたファイルは再アップロードする', async t => {
  const data = input(), source = data.sources[0];
  let uploads = 0, requests = 0;
  let returnCode = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/files')) {
      const form = init.body as FormData;
      assert.equal(form.get('expires_in_seconds'), '3600');
      assert.deepEqual(Buffer.from(await (form.get('file') as File).arrayBuffer()), bytes);
      return Response.json({ id: 'file_' + ++uploads });
    }
    const req = JSON.parse(String(init.body));
    assert.equal(req.tools[0].name, 'code_execution');
    assert.ok(req.system.includes(workbookInstructions));
    if (data.verificationRetry) assert.match(req.system, /この呼び出しで原本をPythonで開き/);
    assert.deepEqual(req.messages[0].content[0], { type: 'container_upload', file_id: 'file_' + uploads });
    if (++requests === 1) return Response.json({ error: { message: 'file_1 not found' } }, { status: 404 });
    return Response.json({ stop_reason: 'end_turn', content: [
      { type: 'text', text: '確認します。' },
      { type: 'bash_code_execution_tool_result', content: { type: 'bash_code_execution_result', return_code: returnCode } },
      { type: 'text', text: JSON.stringify({ kind: 'answer', cited: ['S1'], text: '780円です。',
        excelCells: [{ source: 'S1', sheet: '窓口案内', range: 'C3' }] }) },
    ] });
  });
  const generate = anthropic('test', { read: async () => bytes });
  await assert.rejects(generate('fixed', data, () => {}), /workbook_file_expired/);
  const outcome = await generate('fixed', data, () => {}) as { cited: string[]; workbookLocations: object };
  assert.equal(uploads, 2);
  assert.deepEqual(outcome.cited, [source.id]);
  assert.deepEqual(outcome.workbookLocations, { [source.id]: '窓口案内 C3' });
  data.verificationRetry = 'workbook';
  data.answerDraft = { text: '780円です。', cited: ['S1'], excelCells: [{ source: 'S1', sheet: '窓口案内', range: 'C3' }] };
  returnCode = 1;
  await assert.rejects(generate('fixed', data, () => {}), /missing_workbook_evidence/);
});
