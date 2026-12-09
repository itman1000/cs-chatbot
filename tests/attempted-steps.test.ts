import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeAttemptedSteps, attemptedStepsDraft, reportedActions } from '../supabase/functions/_shared/attempted-steps.ts';

test('モデルが選んだ実行報告と訂正は、各利用者の発言にある文全体と照合する', () => {
  const first = '通知音を鳴らしてみたものの、表示は変わりません。';
  const second = '別の端末から入り直しました。';
  const history = [{ question: first, attemptedSteps: [first] }];
  const question = '通知音の件は勘違いでした。' + second;
  const selected = reportedActions({
    attemptedSteps: [second, '別の端末から', '復旧しました。', first],
    correctedSteps: [first, '架空の操作'],
  }, question, activeAttemptedSteps(history));
  assert.deepEqual(selected, { attemptedSteps: [second], correctedSteps: [first] });
  assert.deepEqual(attemptedStepsDraft([{ question: first, attemptedSteps: [first] }, { question, ...selected }]),
    { text: second, limited: false });
});

test('回答待ち・旧会話・デモから明確な実行報告を順に拾い、予定・未実施・ボットの案内を除く', () => {
  const first = '通知設定を確認しても解決しなかった。';
  const second = '再起動しましたが直りません。';
  const draft = attemptedStepsDraft([
    { question: first, answer: 'ケーブルを交換してください。' },
    { question: 'ケーブルはまだ交換していません。交換したほうがいいですか？' },
    { question: '設定をリセットした場合、どの項目が消えますか。' },
    { question: '再起動したいです。まだ試したことはありません。' },
    { question: first + second },
    { question: '担当者に相談したいです。' },
  ]);
  assert.deepEqual(draft, { text: first + '\n' + second, limited: false });
  assert.equal(attemptedStepsDraft([{ question: first, attemptedSteps: [] }]).text, '');
});

test('単一の案内に対する明示的な実施報告だけを対応付ける', () => {
  const instruction = 'ルーターを再起動してください。';
  const report = '試しましたが改善しませんでした。';
  const draft = (answer: string, question: string) =>
    attemptedStepsDraft([{ question: '接続できません。', answer }, { question }]).text;
  assert.equal(draft(instruction, report), '案内「' + instruction + '」への返答「' + report + '」');
  assert.equal(draft(instruction, 'はい。'), '');
  assert.equal(draft(instruction + 'アプリを更新してください。', report), '');
});

test('4,000文字を超えるときは、文の途中で結果や否定を切り落とさない', () => {
  const first = 'あ'.repeat(3999) + '。';
  const second = '再起動しました。';
  const turns = [{ question: first, attemptedSteps: [first] }, { question: second }];
  assert.deepEqual(attemptedStepsDraft(turns), { text: first, limited: true });
  assert.deepEqual(activeAttemptedSteps(turns), [first, second]);
  assert.deepEqual(attemptedStepsDraft([...turns, { question: '先の報告を訂正します。', correctedSteps: [first] }]),
    { text: second, limited: false });
});

test('同じ短い実施報告が複数あっても、撤回された案内だけを外す', () => {
  const reply = '試しました。';
  const turns = [
    { question: '接続できません。', answer: 'ルーターを再起動してください。' },
    { question: reply, answer: 'アプリを更新してください。' },
    { question: reply },
  ];
  const [router, app] = activeAttemptedSteps(turns);
  const question = 'ルーターはまだでした。';
  const selected = reportedActions({ correctedSteps: [router, reply] }, question, [router, app]);
  assert.deepEqual(selected.correctedSteps, [router]);
  assert.deepEqual(activeAttemptedSteps([...turns, { question, ...selected }]), [app]);
  assert.deepEqual(activeAttemptedSteps([...turns, { question, correctedSteps: [reply] }]), [router, app]);
  assert.deepEqual(activeAttemptedSteps([...turns.slice(0, 2), { question, correctedSteps: [reply] }]), []);
});

test('回答待ちでも原文を引用した明示的な撤回を反映し、再度実行した報告を拾う', () => {
  const router = 'ルーターを再起動しました。';
  const app = 'アプリを更新しました。';
  const turns = [{ question: router }, { question: '「' + router + '」という報告を撤回します。' + app }];
  assert.deepEqual(activeAttemptedSteps(turns), [app]);
  assert.deepEqual(activeAttemptedSteps([...turns, { question: router }]), [app, router]);
  assert.deepEqual(activeAttemptedSteps([{ question: router + '「' + router + '」を取り消します。' + app }]), [app]);
  assert.deepEqual(activeAttemptedSteps([{ question: router }, { question: '何を取り消せばいいですか？' }]), [router]);
});
