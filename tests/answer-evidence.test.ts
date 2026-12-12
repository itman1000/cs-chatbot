import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerStatements } from '../supabase/functions/_shared/handoff-reason.ts';
import { collectFindings, findingsAnswer, type Finding } from '../workers/answer/research-findings.ts';

function verify(text: string, location: string, body: string, quote: string) {
  const known = new Map<number, Finding>();
  collectFindings({ findings: [{ item: 1, text, evidence: [{ source: 'S1', quote }] }] },
    [{ item: 1, label: 'Details', terms: [] }],
    [{ id: 'section', title: 'Guide', version: 1, location, text: body }], [], known);
  return known.get(1);
}

test('転記した期間を同じ項目の引用と照合し、単位を換算した回答を残す', () => {
  for (const [body, wrong, correct] of [
    ['申請から18時間以内に受領します。', '申請から48時間以内に受領します。', '申請から18時間以内に受領します。'],
    ['Backups are kept for 24 days.', 'Files are kept for 42 days.', 'Files are kept for 24 days.'],
  ]) {
    assert.equal(verify(wrong, 'Policy', body, body), undefined);
    assert.equal(verify(correct, 'Policy', body, body)?.text, correct);
  }
  const body = 'Files are kept for 48 hours.';
  const converted = 'Files are kept for 2 days.';
  assert.equal(verify(converted, 'Policy', body, body)?.text, converted);
  const numbered = 'For form X-12, files are kept for 1 day.';
  assert.equal(verify('Files are kept for 12 days.', 'Policy', numbered, numbered), undefined);
  const contrast = 'Files are kept for 1 day, not 12 days.';
  assert.equal(verify(contrast, 'Policy', numbered, numbered)?.text, contrast);
});

test('全項目が未確認でも項目名を残し、検索障害の理由と確認質問を優先する', () => {
  const items = [{ item: 1, label: 'collection date', terms: [] }, { item: 2, label: 'pickup point', terms: [] }];
  const reply = findingsAnswer(items, new Map(), [], 'en');
  assert.equal(reply.kind, 'insufficient');
  assert.match(reply.text!, /collection date[\s\S]*pickup point/);
  const failure = 'The lookup failed.';
  assert.equal(findingsAnswer(items, new Map(), [], 'en', { failure }).text, failure);
  const follow = { kind: 'clarify' as const, text: 'Which office?' };
  assert.deepEqual(findingsAnswer([{ ...items[0], ifUnresolved: follow }], new Map(), [], 'en'), follow);
  assert.deepEqual(findingsAnswer([{ ...items[0], label: 'x'.repeat(6000) }], new Map(), [], 'en'), { kind: 'insufficient' });
});

test('単独の応答語に根拠がなくても、続く説明一文だけを原文で検証する', () => {
  const quote = 'Weekend service is unavailable.';
  const explanation = 'The desk is closed on weekends.';
  const check = (text: string, excerpt = quote) => verify(text, 'Hours', quote, excerpt);
  assert.equal(check('No. ' + explanation)?.text, explanation);
  assert.deepEqual(check('Yes. ' + explanation)?.cited, ['section']);
  assert.equal(check('いいえ。週末は休業です。')?.text, '週末は休業です。');
  assert.equal(check('No. ' + explanation, 'Weekday service is unavailable.'), undefined);
  assert.equal(check('No. ' + explanation + ' Call on Sunday.'), undefined);
  assert.equal(check('No charge. ' + explanation), undefined);
  assert.equal(verify('No. ' + explanation, 'Hours', 'No.', 'No.'), undefined);
  assert.equal(verify('Yes. We have forwarded your request.', 'Hours', quote, quote), undefined);
});

test('E09: 時刻の略記とタイムゾーンを含む一文に資料の根拠を対応させる', () => {
  for (const zone of ['Japan Standard Time (JST)', '(JST)', 'Pacific Daylight Time', 'UTC+9', '(GMT+01:00)', 'Japan time', 'New York time']) {
    const text = 'Register by 8:30 a.m. ' + zone + ' on the day of the event.';
    assert.equal(verify(text, 'Registration', 'Cutoff: 8:30 a.m.', '8:30 a.m.')?.text, text);
    assert.equal(answerStatements(text + ' The desk opens later.').length, 2);
  }
  for (const second of ['Japan opens a new office.', 'Please check the time.', '(See details.)', 'The time on your ticket is wrong.', 'London time differs today.']) {
    const text = 'Registration closes at 8 p.m. ' + second;
    assert.equal(answerStatements(text).length, 2);
    assert.equal(verify(text, 'Schedule', '8 p.m.', '8 p.m.'), undefined);
  }
});

test('E09: 同じ節の末尾のラベルと本文先頭にまたがる連続引用を照合する', () => {
  const location = 'Upper left › Remaining seats', body = '27\nAvailable to book';
  const check = (quote: string) => verify('There are 27 seats left.', location, body, quote);
  for (const quote of ['27', 'Remaining seats\n27', location + '\n27 Available to book']) {
    assert.deepEqual(check(quote)?.cited, ['section']);
  }
  for (const quote of ['Remaining seats', location, 'seats 27', 'Upper left 27',
    'Remaining seats 28', 'Remaining seats Available to book', 'Other heading 27']) {
    assert.equal(check(quote), undefined, quote);
  }
  assert.equal(verify('残席は27です。', '上段左 › 残席', '27 席', '残席\n27 席')?.text, '残席は27です。');
});

test('E09: 日本語の組版による空白は照合でき、数値や英単語の区切りは残す', () => {
  const body = '変更は、\n受 付 終了まで。\n室番号 1 23\nPlan A';
  const check = (quote: string) => verify('受付終了まで変更できます。', 'p.1', body, quote);
  assert.ok(check('変更は、受付終了まで。'));
  for (const quote of ['変更は受付終了まで。', '受付開始まで', '室番号 123', 'PlanA']) {
    assert.equal(check(quote), undefined);
  }
});

test('E09: ひとつの文だけを持つ調査項目の番号でExcelの範囲を対応させる', () => {
  const book = { id: 'book', title: 'Guide', version: 1, text: '', workbook: { importId: 'a', size: 1, sha256: 'x' } };
  const row = (item: number, text: string) => ({ item, text, evidence: [{ source: 'S1' }] });
  const cell = (item: number, range: string) => ({ source: 'S1', sheet: 'Data', range, item });
  function check(rows: ReturnType<typeof row>[], cells: unknown[]) {
    const known = new Map<number, Finding>();
    collectFindings({ findings: rows, excelCells: cells, workbookLocations: { book: 'Data B1、Data B2' } },
      [3, 6].map(item => ({ item, label: 'Value', terms: [] })), [book], [], known);
    return known;
  }
  const rows = [row(3, 'East has ten.'), row(6, 'West has five.')];
  const cells = [cell(6, 'B2'), cell(3, 'B1')];
  const result = check(rows, cells);
  assert.deepEqual(result.get(3)?.workbookLocations.book, ['Data B1']);
  assert.deepEqual(result.get(6)?.workbookLocations.book, ['Data B2']);
  assert.equal(check(rows, [cell(4, 'B1')]).size, 0);
  assert.equal(check(rows, [{ ...cells[1], claim: rows[1].text }]).size, 0);
  assert.equal(check([row(3, 'East has ten. West has five.')], cells).size, 0);
  assert.equal(check([...rows, row(3, 'North has one.')], cells).has(3), false);
});
