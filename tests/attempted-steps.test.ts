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

test('英語の実行報告を下書きに残し、質問・予定・引用・明示された撤回を除く', () => {
  const turns = [
    { question: 'The connection dropped.', answer: 'Please restart the router.' },
    { question: 'I tried it.' },
    { question: 'Did I clear the cache?' },
    { question: 'I plan to clear the cache.' },
    { question: 'The guide says "I checked the logs."' },
    { question: 'I cleared the cache.' },
    { question: 'I withdraw my report "I cleared the cache.".' },
  ];
  assert.deepEqual(activeAttemptedSteps(turns), ['Reply “I tried it.” to “Please restart the router.”']);
});

test('E07: 回答待ちでも英語の否定が一つの案内と一致した場合だけ手順を外す', () => {
  const history = [
    { question: 'It stopped working.', answer: 'Try restarting the router.' },
    { question: 'I tried it.', answer: 'Please restart the app.' },
    { question: 'I tried it.' },
  ];
  const original = activeAttemptedSteps(history);
  assert.equal(original.length, 2);
  for (const question of ['Correction: I did not restart the router after all.', "I didn't restart the router."])
    assert.deepEqual(activeAttemptedSteps([...history, { question }]), [original[1]]);
  for (const question of ['I did not restart it.', 'I did not restart the router?', 'I did not restart the router again.'])
    assert.deepEqual(activeAttemptedSteps([...history, { question }]), original);
});

test('E07: 操作の効果がなかった報告を残し、実行自体の否定を除く', () => {
  const answer = 'Try restarting the router.';
  const steps = (question: string) => activeAttemptedSteps([
    { question: 'It stopped working.', answer }, { question, attemptedSteps: [question] },
  ]);
  for (const report of ["I tried it, but it didn't work.", 'I tried it, but it did not help.', 'I did that, but nothing changed.',
    "I tried it, but it didn't make a difference.", "I tried it, but the router wouldn't start."])
    assert.deepEqual(steps(report), ['Reply “' + report + '” to “' + answer + '”']);
  for (const report of ["I tried it, but actually I didn't.", 'I did that, or did I?', "I tried it, but didn't actually do it.",
    "I tried it, but I didn't restart it."])
    assert.deepEqual(steps(report), []);
});

test('E07: 有効化・無効化・抜線を試したという返答と直後の結果を原文で残す', () => {
  const outcome = "I tried it.  It didn't work.";
  for (const [answer, denial] of [
    ['Please enable cookies.', 'I did not enable cookies after all.'],
    ['Try disabling the VPN.', 'I did not disable the VPN after all.'],
    ['Try unplugging the router.', 'I did not unplug the router after all.'],
    ['Please unplug the router.', 'I did not unplug the router after all.'],
    ['Please turn off Wi-Fi.', 'I did not turn off Wi-Fi after all.'],
  ]) {
    const turns = [{ question: 'I cannot connect.', answer }, { question: outcome + ' How do I sign in?' }];
    const original = 'Reply “' + outcome + '” to “' + answer + '”';
    assert.deepEqual(activeAttemptedSteps(turns), [original], answer);
    assert.deepEqual(activeAttemptedSteps([...turns, { question: denial }]), [], answer);
    const oldDisplay = 'Reply “I tried it.” to “' + answer + '”';
    assert.deepEqual(activeAttemptedSteps([...turns, { question: 'That was wrong.', correctedSteps: [oldDisplay] }]), [], answer);
    assert.deepEqual(activeAttemptedSteps([...turns, { question: 'I withdraw my report “I tried it.”.' }]), [], answer);
  }
  assert.deepEqual(activeAttemptedSteps([{ question: 'I enabled cookies. It still does not work.' }]),
    ['I enabled cookies. It still does not work.']);
  assert.deepEqual(activeAttemptedSteps([{ question: "It didn't work." }]), []);
});

test('E07: 説明文があっても単一の操作を短い実行報告と対応付ける', () => {
  const question = "I tried it. It didn't work.";
  for (const [answer, instruction] of [
    ['The connection may have timed out. Please restart the router.', 'Please restart the router.'],
    ['Please note that rebooting can take two minutes. Restart the router.', 'Restart the router.'],
    ['Please refresh the page.', 'Please refresh the page.'],
    ['Open Settings.', 'Open Settings.'],
    ['- Restart the router.', '- Restart the router.'],
    ['- Remove the power cable.', '- Remove the power cable.'],
    ['1) Restart the router.', '1) Restart the router.'],
    ['Reset is available from the menu. Open Settings.', 'Open Settings.'],
  ]) {
    assert.deepEqual(activeAttemptedSteps([{ question: 'The page will not load.', answer }, { question }]),
      ['Reply “' + question + '” to “' + instruction + '”'], answer);
  }
  for (const answer of ['Open Settings. Please refresh the page.', 'Please restart the router, reconnect the cable.',
    'Open Settings; refresh the page.', 'Restart the router.\n- Clear the cache.',
    '- Restart the router.\n- Then reconnect the cable.',
    '- Restart the router.\n- Remove the power cable.',
    '- Restart the router.\n- Reseat the power cable.',
    'Please restart the router or restart the app. Open Settings.', 'Open Settings to change language or theme.']) {
    assert.deepEqual(activeAttemptedSteps([{ question: 'The page will not load.', answer }, { question }]), [], answer);
  }
  assert.deepEqual(activeAttemptedSteps([
    { question: 'The page will not load.', answer: 'Open Settings.' }, { question },
    { question: 'I did not open Settings after all.' },
  ]), []);
});

test('E07: 同じ発言の直後の否定を反映し、以前の別の報告を残す', () => {
  const previous = 'I cleared the cache.';
  const turns = [{ question: previous, answer: 'Restart the router.' }];
  for (const question of [
    "I tried it. Actually, I didn't.",
    "I tried it. Actually, I didn't do it.",
    "I tried it. It didn't work. Actually, I did not restart the router after all.",
  ]) {
    assert.deepEqual(activeAttemptedSteps([...turns, { question }]), [previous], question);
  }
  const question = 'I tried it. It didn’t work.';
  assert.deepEqual(activeAttemptedSteps([...turns, { question }]),
    [previous, 'Reply “' + question + '” to “Restart the router.”']);
});

test('E07: 操作を名指しした実行報告の撤回を反映し、別の操作や失敗の報告は保つ', () => {
  const en = 'I restarted the router.';
  const ja = 'ルーターを再起動しました。';
  for (const [report, correction] of [
    [en, "Actually, I didn't restart the router."],
    [en, "Actually, I haven't restarted the router."],
    [ja, '実は、ルーターを再起動していません。'],
  ]) {
    assert.deepEqual(activeAttemptedSteps([{ question: report + ' ' + correction }]), []);
    assert.deepEqual(activeAttemptedSteps([{ question: report }, { question: correction }]), []);
    assert.deepEqual(activeAttemptedSteps([{ question: report }, { question: report + ' ' + correction }]), [report]);
  }
  assert.deepEqual(activeAttemptedSteps([{ question: ja + '実は再起動していません。' }]), []);
  assert.deepEqual(activeAttemptedSteps([{ question: ja + '実はアプリを再起動していません。' }]), [ja]);
  assert.deepEqual(activeAttemptedSteps([{ question: ja + 'それでも解決しませんでした。' }]),
    [ja + 'それでも解決しませんでした。']);
  const failed = en + " It didn't work.";
  assert.deepEqual(activeAttemptedSteps([{ question: failed + " I didn't restart the app." }]), [failed]);
  for (const question of [
    'I restarted the router, but actually I did not restart the router.',
    'I restarted the router; actually, I did not restart the router.',
    'ルーターを再起動しましたが、実は再起動していません。',
  ]) {
    assert.deepEqual(activeAttemptedSteps([{ question }]), []);
    assert.deepEqual(activeAttemptedSteps([{ question, attemptedSteps: [question] }]), []);
  }
  for (const question of [
    "I restarted the router, but it didn't work.",
    'I restarted the router, but actually I did not restart the app.',
  ]) assert.deepEqual(activeAttemptedSteps([{ question }]), [question]);
});

test('E07: ボタンを押す操作と画面を開く操作の否定を、対象の一致で照合する', () => {
  for (const [report, denial] of [
    ['保存ボタンを押しました', '保存ボタンを押していません。'],
    ['設定を開きました', '設定は開いていません。'],
    ['ケーブルを挿し直しました', 'ケーブルを挿し直していません。'],
  ]) {
    assert.deepEqual(activeAttemptedSteps([{ question: report + '。実は' + denial }]), []);
    assert.deepEqual(activeAttemptedSteps([{ question: report + 'が、実は' + denial }]), []);
    assert.deepEqual(activeAttemptedSteps([{ question: report + 'が' + denial }]), []);
    assert.deepEqual(activeAttemptedSteps([{ question: report + '。' }, { question: denial }]), []);
  }
  const report = '保存ボタンを押しました。';
  assert.deepEqual(activeAttemptedSteps([{ question: report + '実は送信ボタンを押していません。' }]), [report]);
  const clause = '保存ボタンを押したが送信ボタンは押していません。';
  assert.deepEqual(activeAttemptedSteps([{ question: clause }]), [clause]);
});

test('E07: 短い実行報告に別の操作の否定が続いても、実行した操作を残す', () => {
  for (const [answer, question, expected] of [
    ['Please restart the router.', 'I tried it, but I did not clear the cache.',
      'Reply “I tried it, but I did not clear the cache.” to “Please restart the router.”'],
    ['設定を開いてください。', '試しましたが、保存ボタンは押していません。',
      '案内「設定を開いてください。」への返答「試しましたが、保存ボタンは押していません。」'],
  ]) {
    assert.deepEqual(activeAttemptedSteps([{ question: 'Help', answer }, { question }]), [expected]);
    assert.deepEqual(activeAttemptedSteps([{ question: 'Help', answer }, { question, attemptedSteps: [question] }]), [expected]);
  }
  assert.deepEqual(activeAttemptedSteps([
    { question: '設定を確認する方法は？', answer: '設定を開いてください。' },
    { question: '試しましたが、実はその手順はしていません。' },
  ]), []);
});

test('E07: 結果を添えた報告も後の発言の操作と対象の訂正を反映する', () => {
  for (const [question, sameAction, otherTarget] of [
    ['設定を開きましたが、同じエラーが表示されました。', '実は設定は開いていません。', '実はログは開いていません。'],
    ['I restarted the router, but the error persisted.', 'Actually, I did not restart the router.', 'Actually, I did not restart the app.'],
    ['I restarted the router and nothing changed.', 'Actually, I did not restart the router.', 'Actually, I did not restart the app.'],
    ['設定を開きました。', '実は設定を開いていない。', '実はログを開いていない。'],
  ]) {
    assert.deepEqual(activeAttemptedSteps([{ question }, { question: sameAction }]), []);
    assert.deepEqual(activeAttemptedSteps([{ question }, { question: otherTarget }]), [question]);
  }
});

test('E07: モデルが撤回の一部だけを拾っても、同じ発言の別の撤回を反映する', () => {
  const restart = 'I restarted the router.';
  const clear = 'I cleared the cache.';
  assert.deepEqual(activeAttemptedSteps([
    { question: restart + ' ' + clear },
    { question: 'I did not restart the router. I did not clear the cache.', correctedSteps: [restart] },
  ]), []);
  const failed = restart + " It didn't work.";
  assert.deepEqual(activeAttemptedSteps([
    { question: restart }, { question: failed },
    { question: 'Actually, I did not restart the router.', correctedSteps: [failed] },
  ]), [restart]);
});

test('E07: 同じ行の番号付き手順に知らない操作があれば短い報告を結び付けない', () => {
  for (const answer of ['1. Restart the router. 2. Enter the verification code.',
    '1) Restart the router. 2) Enter the verification code.',
    '1. Restart the router 2. Enter the verification code.',
    'Please open Settings. Enter the verification code.',
    'Open Settings. Then tap Edit.',
    '1. Restart the router.\n2. Enter the verification code.']) {
    assert.deepEqual(activeAttemptedSteps([{ question: 'How can I reconnect?', answer }, { question: 'I tried it.' }]), []);
  }
  const answer = '1. Restart the router. 2. Please note that the power light may blink.';
  assert.deepEqual(activeAttemptedSteps([{ question: 'Help', answer }, { question: 'I tried it.' }]),
    ['Reply “I tried it.” to “1. Restart the router.”']);
  assert.deepEqual(activeAttemptedSteps([
    { question: '接続できません。', answer: '１．ルーターを再起動してください。 ２．認証コードを入れてください。' },
    { question: '試しました。' },
  ]), []);
  const single = '１．ルーターを再起動してください。';
  assert.deepEqual(activeAttemptedSteps([{ question: '接続できません。', answer: single }, { question: '試しました。' }]),
    [`案内「${single}」への返答「試しました。」`]);
});

test('E07: 結果と同じ文の否定も操作に照合し、別の操作の結果は原文で残す', () => {
  assert.deepEqual(activeAttemptedSteps([
    { question: "I restarted the router. It didn't work; actually, I never restarted the router." },
  ]), []);
  const report = "I restarted the router. It didn't fix the issue, and I didn't clear the cache after all.";
  assert.deepEqual(activeAttemptedSteps([{ question: 'I cleared the cache.' }, { question: report }]), [report]);
  assert.deepEqual(activeAttemptedSteps([
    { question: '設定を開きました。改善しませんでしたが、実は設定は開いていません。' },
  ]), []);
});

test('E07: 同じ文にある複数の報告・否定を操作ごとに反映する', () => {
  const cache = 'I cleared the cache.';
  const browser = 'I restarted the browser.';
  const replacement = "I didn't clear the cache, and I restarted the browser instead.";
  for (const report of [{ question: replacement }, { question: replacement, attemptedSteps: [replacement] }]) {
    assert.deepEqual(activeAttemptedSteps([{ question: cache }, report]), ['I restarted the browser instead.']);
  }
  assert.deepEqual(activeAttemptedSteps([
    { question: `${cache} ${browser}` },
    { question: 'Actually I did not clear the cache, and I did not restart the browser.' },
  ]), []);
  assert.deepEqual(activeAttemptedSteps([
    { question: cache },
    { question: "I restarted the browser, but I didn't restart the browser, and I didn't clear the cache." },
  ]), []);
  const outcome = "I reloaded the page. It didn't work, so I cleared the cache.";
  assert.deepEqual(activeAttemptedSteps([
    { question: outcome }, { question: "I didn't clear the cache after all." },
  ]), ["I reloaded the page. It didn't work"]);
  assert.deepEqual(activeAttemptedSteps([{ question: outcome }]), ["I reloaded the page. It didn't work", cache]);
  const japaneseCorrection = 'キャッシュは削除していませんが、ブラウザーを再起動しました。';
  for (const turn of [{ question: japaneseCorrection }, { question: japaneseCorrection, attemptedSteps: [japaneseCorrection] }]) {
    assert.deepEqual(activeAttemptedSteps([{ question: 'キャッシュを削除しました。' }, turn]), ['ブラウザーを再起動しました。']);
  }
  const sharedSubject = 'I opened Settings and restarted the router.';
  for (const turn of [{ question: sharedSubject }, { question: sharedSubject, attemptedSteps: [sharedSubject] }]) {
    assert.deepEqual(activeAttemptedSteps([turn, { question: 'I did not restart the router.' }]), ['I opened Settings']);
    assert.deepEqual(activeAttemptedSteps([turn, { question: 'I did not open Settings.' }]), ['restarted the router.']);
  }
  const initial = { question: sharedSubject };
  assert.deepEqual(activeAttemptedSteps([initial, { question: `I withdraw my statement “${sharedSubject}”.` }]), []);
  assert.deepEqual(activeAttemptedSteps([initial, { question: 'That report was wrong.', correctedSteps: [sharedSubject] }]), []);
  assert.deepEqual(activeAttemptedSteps([initial,
    { question: 'I did not restart the router.', correctedSteps: [sharedSubject] }]), ['I opened Settings']);
});

test('E07: 回数や時刻を含む実行報告は操作の撤回だけを反映する', () => {
  for (const [report, denied, qualified] of [
    ['I restarted the router twice.', "I didn't restart the router.", "I didn't restart the router twice."],
    ['I restarted the router twice yesterday.', "I didn't restart the router.", "I didn't restart the router twice yesterday."],
    ['I restarted the router at 10 AM.', "I didn't restart the router.", "I didn't restart the router at 10 AM."],
    ['ルーターを2回再起動しました。', 'ルーターを再起動していません。', 'ルーターを2回再起動していません。'],
    ['午前10時にルーターを再起動しました。', 'ルーターを再起動していません。', '午前10時にルーターを再起動していません。'],
    ['今朝10時にルーターを再起動しました。', 'ルーターを再起動していません。', '今朝10時にルーターを再起動していません。'],
  ]) {
    assert.deepEqual(activeAttemptedSteps([{ question: report }, { question: qualified }]), [report]);
    assert.deepEqual(activeAttemptedSteps([{ question: report }, { question: denied }]), []);
  }
  const model = 'I restarted router 2.';
  assert.deepEqual(activeAttemptedSteps([{ question: model }, { question: "I didn't restart router." }]), [model]);
  const oldSettings = '昨日の設定を開きました。';
  assert.deepEqual(activeAttemptedSteps([{ question: oldSettings }, { question: '設定を開いていません。' }]), [oldSettings]);
});

test('E07: 時刻や機種番号の略記を含む実行報告と結果を一文のまま照合する', () => {
  for (const report of ['I restarted the router at 10 a.m. yesterday, but it still failed.',
    'I restarted the router at 10 AM yesterday, but it still failed.',
    'I checked the No. 2 router, but it still failed.']) {
    const question = report + ' What else can I try?';
    const selected = reportedActions({ attemptedSteps: [report] }, question, []);
    assert.deepEqual(selected, { attemptedSteps: [report] });
    assert.deepEqual(activeAttemptedSteps([{ question }]), [report]);
    assert.deepEqual(activeAttemptedSteps([{ question, ...selected }]), [report]);
  }
});

test('E07: 複数操作の報告を続く結果まで引用して撤回できる', () => {
  const sentence = 'I opened Settings and restarted the router.';
  const report = sentence + ' It did not work.';
  const initial = { question: report, attemptedSteps: [sentence] };
  for (const quote of [report, sentence]) {
    assert.deepEqual(activeAttemptedSteps([initial, { question: `I withdraw my report “${quote}”.` }]), []);
    assert.deepEqual(activeAttemptedSteps([initial, { question: 'That report was wrong.', correctedSteps: [quote] }]), []);
  }
  assert.deepEqual(activeAttemptedSteps([initial,
    { question: 'I did not restart the router.', correctedSteps: [report] }]), ['I opened Settings']);
});

test('E07: 複合報告の reset を操作として認識し、対象物の名前に含まれる reset も保持する', () => {
  const report = 'I opened Settings and reset the router.';
  for (const initial of [{ question: report }, { question: report, attemptedSteps: [report] }]) {
    assert.deepEqual(activeAttemptedSteps([initial, { question: 'I did not reset the router.' }]), ['I opened Settings']);
    assert.deepEqual(activeAttemptedSteps([initial, { question: 'I did not open Settings.' }]), ['reset the router.']);
  }
  const checked = 'I checked power and reset buttons.';
  assert.deepEqual(activeAttemptedSteps([{ question: checked }, { question: 'I did not reset buttons.' }]), [checked]);
});

test('E07: ran と set で続く操作を分け、撤回された操作だけを除く', () => {
  for (const [report, denial, remaining] of [
    ['I restarted the router and ran the diagnostic.', 'I did not restart the router.', 'ran the diagnostic.'],
    ['I restarted the router and ran the diagnostic.', 'I did not run the diagnostic.', 'I restarted the router'],
    ['I checked the cable and set the DNS server.', 'I did not check the cable.', 'set the DNS server.'],
  ]) {
    for (const initial of [{ question: report }, { question: report, attemptedSteps: [report] }]) {
      assert.deepEqual(activeAttemptedSteps([initial, { question: denial }]), [remaining]);
    }
  }
});

test('E07: 現在完了とカンマで続く操作を照合し、目的語の修飾を操作にしない', () => {
  const examples = [
    { report: 'I ran the diagnostic.', denial: 'Actually, I haven’t run the diagnostic.', steps: [] },
    { report: 'I’ve restarted the router and run the diagnostic.', denial: 'I didn’t restart the router.', steps: ['run the diagnostic.'] },
    { report: 'I restarted the router, checked the cable, and ran the diagnostic.', denial: 'I did not restart the router.',
      steps: ['checked the cable', 'ran the diagnostic.'] },
    { report: 'I checked downloaded and uploaded files.', denial: 'I did not upload files.',
      steps: ['I checked downloaded and uploaded files.'] },
  ];
  for (const { report, denial, steps } of examples) {
    for (const initial of [{ question: report }, { question: report, attemptedSteps: [report] }]) {
      assert.deepEqual(activeAttemptedSteps([initial, { question: denial }]), steps, report);
    }
  }
});

test('E07: 保存済みの一括記録で時刻・回数まで一致する操作だけを撤回する', () => {
  const group = 'I restarted the router at 10 AM, restarted the router at 11 AM, checked the cable twice yesterday';
  const question = group + ', and ran the diagnostic.';
  const first = { question, attemptedSteps: [question] };
  const all = ['I restarted the router at 10 AM', 'restarted the router at 11 AM',
    'checked the cable twice yesterday', 'ran the diagnostic.'];
  for (const [denial, index] of [
    ['I did not restart the router at 10 AM.', 0],
    ['I did not restart the router at 10:00 AM.', 0],
    ['I did not restart the router at 10 a.m.', 0],
    ['I did not restart the router at 10 AM, but I did check the cable twice yesterday.', 0],
    ['I did not restart the other router.', -1],
    ['I did not restart the other router. What should I try next?', -1],
    ['I did not restart the router at 11 AM.', 1],
    ['I did not restart the router at 9 AM.', -1],
    ['I did not check the cable twice yesterday.', 2],
  ] as const) {
    assert.deepEqual(activeAttemptedSteps([first, { question: denial, correctedSteps: [group] }]),
      all.filter((_, i) => i !== index), denial);
    assert.deepEqual(activeAttemptedSteps([first, { question: denial }]), all, denial);
  }
});

test('E07: 否定を共有する二つの操作を撤回し、対象物の並列表現と時刻違いの報告を保つ', () => {
  const group = 'I restarted the router at 10 AM, checked the cable';
  const first = { question: group + ', and ran the diagnostic.' };
  for (const join of ['or check', 'and did not check', 'and didn’t check']) {
    const question = 'I did not restart the router at 9 AM ' + join + ' the cable.';
    assert.deepEqual(activeAttemptedSteps([first, { question, correctedSteps: [group] }]),
      ['I restarted the router at 10 AM', 'ran the diagnostic.']);
  }
  const report = 'I checked power and reset buttons.';
  assert.deepEqual(activeAttemptedSteps([{ question: report }, { question: 'I did not check power and reset buttons.' }]), []);
  assert.deepEqual(activeAttemptedSteps([{ question: 'I restarted the router and checked the cable.' },
    { question: 'I did not restart the router or check the cable.' }]), []);
});

test('E07: 旧版で一括撤回した操作が、操作単位に分割された後も戻らない', () => {
  const legacyStep = 'I restarted the router, checked the cable';
  const remaining = 'ran the diagnostic.';
  const question = legacyStep + ', and ' + remaining;
  const first = { question, attemptedSteps: [question] };
  assert.deepEqual(activeAttemptedSteps([first]), ['I restarted the router', 'checked the cable', remaining]);
  assert.deepEqual(activeAttemptedSteps([first, { question: 'Actually, the first two actions did not happen.',
    correctedSteps: [legacyStep] }]), [remaining]);
  const correction = 'The first two actions were incorrectly reported. Actually, I did not run the diagnostic.';
  for (const correctedSteps of [[legacyStep, remaining], [remaining, legacyStep]]) {
    assert.deepEqual(activeAttemptedSteps([first, { question: correction, correctedSteps }]), []);
  }
  assert.deepEqual(activeAttemptedSteps([first, {
    question: 'I did not check the cable. I did not run the diagnostic.', correctedSteps: [legacyStep, remaining],
  }]), ['I restarted the router']);
});
