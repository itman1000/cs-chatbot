// Keep the user's wording, including qualifications and the outcome of the action.
function sentences(question: string): string[] {
  return question.split(/(?<=[。！？!?])\s*|(?<=\.)\s+|[\r\n]+/u).map(s => s.trim()).filter(Boolean);
}

function key(text: string) {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').replace(/[。.！!]+$/u, '').trim();
}

function verifiedQuotes(proposed: unknown[], candidates: string[]) {
  const requested = new Set(proposed.filter((s): s is string => typeof s === 'string').map(key));
  return candidates.filter(sentence => requested.has(key(sentence)));
}

export function reportedActions(output: unknown, question: string, priorSteps: string[]) {
  if (!output || typeof output !== 'object') return {};
  const { attemptedSteps, correctedSteps } = output as Record<string, unknown>;
  return {
    ...(Array.isArray(attemptedSteps) && { attemptedSteps: verifiedQuotes(attemptedSteps, sentences(question)) }),
    ...(Array.isArray(correctedSteps) && {
      correctedSteps: verifiedQuotes(correctedSteps, priorSteps),
    }),
  };
}

// Older answers, pending turns and the offline demo may not have model annotations.
// Only select explicit reports. A proposed action or an ambiguous "yes" is insufficient.
function explicitReport(sentence: string) {
  if (/[？?]|(?:ました|した|です)か[。！!]?$/u.test(sentence) ||
      /(?:と言われ|と書[かい]|と表示|という例|する予定|と伝えて|と記載)/u.test(sentence)) return false;
  const action = /(?:試し|やってみ|してみ|(?:確認|再起動|再接続|再設定|再送|インストール|更新|変更|削除|保存|ログイン|ログアウト|リセット|実行|入力|選択|操作|交換|解除|接続|設定)(?:を)?し|押し|開き|切り替え|入れ直し|消し|外し|挿し直し)(?:ました|た)(?=$|[。！、,\s]|が|けど|けれど|のに|ところ|ものの)/u;
  const outcome = /(?:確認|再起動|再接続|変更|リセット|更新|設定)(?:を)?(?:済み(?:です)?[。！、,\s]*$|して(?:みて)?も[^。！？]*(?:変わら|直ら|解決し|改善し|でき|出来)(?:ない|ず|ません|なかった))/u;
  return action.test(sentence) || outcome.test(sentence) ||
    /\bI (?:have (?:already )?|already )?(?:tried|restarted|rebooted|reinstalled|checked|cleared|reset|updated)\b/iu.test(sentence);
}

export interface ActionReport {
  question: string;
  answer?: string | null;
  attemptedSteps?: string[];
  correctedSteps?: string[];
}

// Resolve a short confirmation only when the preceding reply names a single action.
function confirmedInstruction(report: string, answer?: string | null) {
  if (!/^(?:はい[、,]\s*)?(?:(?:言われた|案内された)(?:とおり|通り)(?:に)?|その(?:操作|手順)を)?(?:やってみました|試しました|実行しました)(?=[。！、,\s]|が|けど|$)/u.test(report))
    return undefined;
  if (/[?？]|していません|してません|実際は|実は|という|と書/u.test(report)) return null;
  const commands = sentences(answer ?? '');
  if (commands.length !== 1 || !/(?:してください|してみてください|をお試しください)[。！!]?$/u.test(commands[0]) ||
      /または|あるいは|もしくは|それぞれ|次に|その後|場合|なら|[①②]|して[、，]/u.test(commands[0]))
    return null;
  return commands[0];
}

// Recognize an explicitly withdrawn verbatim quote while an answer is pending.
const quotedWithdrawal = /(?:^|(?<=[。！？\n]))\s*「([^「」\n]+)」(?:という(?:報告|発言))?(?:を(?:撤回します|取り消します)|(?:は|というのは)(?:間違い|勘違い|誤り)でした)(?:[。！]|\s*$)/gu;

export function activeAttemptedSteps(turns: readonly ActionReport[]) {
  const unique = new Map<string, { report: string; display: string }>();

  function withdraw(quote: string) {
    const id = key(quote);
    if (unique.delete(id)) return;
    // Old corrections can contain just the short reply. It must identify a single instruction.
    const matches = Array.from(unique.entries()).filter(([, item]) => key(item.report) === id);
    if (matches.length === 1) unique.delete(matches[0][0]);
  }

  for (const [i, turn] of turns.entries()) {
    for (const quote of turn.correctedSteps ?? []) withdraw(quote);
    function addReports(text: string) {
      for (const report of sentences(text)) {
        const instruction = confirmedInstruction(report, turns[i - 1]?.answer);
        if (instruction === null) continue;
        if (!instruction && !(turn.attemptedSteps?.includes(report) ?? explicitReport(report))) continue;
        const display = instruction ? `案内「${instruction}」への返答「${report}」` : report;
        unique.set(key(display), { report, display });
      }
    }
    let start = 0;
    for (const match of turn.question.matchAll(quotedWithdrawal)) {
      addReports(turn.question.slice(start, match.index));
      unique.delete(key(match[1]));
      start = match.index + match[0].length;
    }
    addReports(turn.question.slice(start));
  }
  return Array.from(unique.values(), item => item.display);
}

export function attemptedStepsDraft(turns: readonly ActionReport[]) {
  let text = '';
  for (const display of activeAttemptedSteps(turns)) {
    const next = text ? text + '\n' + display : display;
    if (next.length > 4000) return { text, limited: true };
    text = next;
  }
  return { text, limited: false };
}
