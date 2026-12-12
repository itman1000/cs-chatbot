import { maskAbbreviationPeriods } from './sentence-boundaries.ts';

// Keep the user's wording, including qualifications and the outcome of the action.
function sentences(question: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const gap of maskAbbreviationPeriods(question).matchAll(/(?<=[。！？!?])\s*|(?<=\.)\s+|[\r\n]+/gu)) {
    parts.push(question.slice(start, gap.index).trim());
    start = gap.index + gap[0].length;
  }
  parts.push(question.slice(start).trim());
  return parts.filter(Boolean);
}

function key(text: string) {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').replace(/[。.！!]+$/u, '').trim();
}

function verifiedQuotes(proposed: unknown[], candidates: string[]) {
  const requested = new Set(proposed.filter((s): s is string => typeof s === 'string').map(key));
  return candidates.filter(sentence => requested.has(key(sentence)));
}

const englishVerbs = [
  ['restart', 'restarting', 'restarted'],
  ['start', 'starting', 'started'],
  ['reboot', 'rebooting', 'rebooted'],
  ['install', 'installing', 'installed'],
  ['reinstall', 'reinstalling', 'reinstalled'],
  ['check', 'checking', 'checked'],
  ['clear', 'clearing', 'cleared'],
  ['reset', 'resetting', 'reset'],
  ['run', 'running', 'ran'],
  ['set', 'setting', 'set'],
  ['update', 'updating', 'updated'],
  ['open', 'opening', 'opened'],
  ['close', 'closing', 'closed'],
  ['click', 'clicking', 'clicked'],
  ['connect', 'connecting', 'connected'],
  ['reconnect', 'reconnecting', 'reconnected'],
  ['sign', 'signing', 'signed'],
  ['log', 'logging', 'logged'],
  ['enable', 'enabling', 'enabled'],
  ['disable', 'disabling', 'disabled'],
  ['unplug', 'unplugging', 'unplugged'],
  ['plug', 'plugging', 'plugged'],
  ['remove', 'removing', 'removed'],
  ['turn', 'turning', 'turned'],
  ['switch', 'switching', 'switched'],
  ['press', 'pressing', 'pressed'],
  ['select', 'selecting', 'selected'],
  ['choose', 'choosing', 'chose'],
  ['enter', 'entering', 'entered'],
  ['type', 'typing', 'typed'],
  ['tap', 'tapping', 'tapped'],
  ['submit', 'submitting', 'submitted'],
  ['download', 'downloading', 'downloaded'],
  ['upload', 'uploading', 'uploaded'],
  ['reload', 'reloading', 'reloaded'],
  ['refresh', 'refreshing', 'refreshed'],
  ['save', 'saving', 'saved'],
] as const;
const actionForms = new Map<string, string>(englishVerbs.flatMap(([verb, gerund]) => [[verb, verb], [gerund, verb]]));
const completedForms = new Map<string, string>(englishVerbs.map(([verb, , past]) => [past, verb]));
const participleForms = new Map(completedForms);
participleForms.delete('ran');
participleForms.delete('chose');
participleForms.set('run', 'run');
participleForms.set('chosen', 'choose');
const englishPrefix = /^(?:please\s+(?:try\s+(?:to\s+)?)?|try\s+(?:to\s+)?)/iu;
const englishActor = /^(?:yes[,.]?\s+)?i(?:(?<perfect>['’]ve\s+|\s+have\s+)|\s+)(?:already\s+)?/iu;

interface StepAction {
  verb: string;
  target: string;
  qualifiedTarget?: string;
}

function englishAction(text: string, forms = actionForms): StepAction | undefined {
  const normalized = key(text).toLowerCase();
  const firstWord = /^[a-z]+\b/u.exec(normalized)?.[0];
  const verb = firstWord && forms.get(firstWord);
  if (firstWord && verb) return { verb, target: normalized.slice(firstWord.length).trim() };
}

function completedEnglishAction(report: string) {
  const actor = englishActor.exec(report);
  if (!actor) return;
  const phrase = report.slice(actor[0].length);
  if (!actor.groups?.perfect && /^did\s+/iu.test(phrase)) return englishAction(phrase.replace(/^did\s+/iu, ''));
  return englishAction(phrase, actor.groups?.perfect ? participleForms : completedForms);
}

const japaneseOperations = '確認|再起動|再接続|再設定|再送|インストール|更新|変更|削除|保存|ログイン|ログアウト|リセット|実行|入力|選択|操作|交換|解除|接続|設定';
const japaneseVerbs = [
  ['押す', '押し', '押した', '押して', '押さ'],
  ['開く', '開き', '開いた', '開いて', '開か'],
  ['切り替える', '切り替え', '切り替えた', '切り替えて', '切り替え'],
  ['入れ直す', '入れ直し', '入れ直した', '入れ直して', '入れ直さ'],
  ['消す', '消し', '消した', '消して', '消さ'],
  ['外す', '外し', '外した', '外して', '外さ'],
  ['挿し直す', '挿し直し', '挿し直した', '挿し直して', '挿し直さ'],
] as const;
const japanesePast = japaneseVerbs.map(([, stem, past]) => `${stem}ました|${past}`).join('|');
const japaneseVerbForms = new Map<string, string>(japaneseVerbs.flatMap(([verb, stem, past, te, negative]) =>
  [[`${stem}ました`, verb], [past, verb], [te, verb], [`${stem}ませんでした`, verb], [`${negative}なかった`, verb]]));
const suruOperation = `(?<operation>${japaneseOperations})(?:を)?`;
const teForm = japaneseVerbs.map(([, , , te]) => te).join('|');
const japaneseDay = String.raw`(?:昨日|今日|本日|今朝|昨夜|今夜|今晩|先ほど)`;
const japaneseTime = String.raw`(?:(?:${japaneseDay}(?:の)?[、,\s]*)?(?:午前|午後)?\s*\d{1,2}時(?:\d{1,2}分)?(?:ごろ|頃)?に[、,\s]*|${japaneseDay}(?!の)[、,\s]*)`;
const japaneseCount = String.raw`(?:(?:\d+|[一二三四五六七八九十百]+)回\s*)`;
const completedJapanese = new RegExp(String.raw`^${japaneseTime}?(?:(?<target>.+?)[をにで]\s*)?${japaneseTime}?${japaneseCount}?(?:${suruOperation}し(?:ました|た)|(?<form>${japanesePast}))$`, 'u');
const instructedJapanese = new RegExp(String.raw`^(?:(?<target>.+?)[をにで]\s*)?(?:${suruOperation}して|(?<form>${teForm}))(?:みて)?ください$`, 'u');
const negativeSuffix = '(?:いません(?:でした)?|ません|いなかった|い?ない(?:です)?)';
const negativePast = japaneseVerbs.map(([, stem, , , negative]) => `${stem}ませんでした|${negative}なかった`).join('|');
const japaneseContrast = '(?:が|けれど(?:も)?|けど)';
const japaneseReportContrast = `(?<=ました|${japanesePast})${japaneseContrast}`;
const deniedJapanese = new RegExp(String.raw`^(?!.*${japaneseReportContrast})(?:(?:実は|実際は|訂正)[:：、,]?)?\s*(?:(?<target>[^、,;；。！？!?\r\n]+?)[をにでは]\s*)?(?:${suruOperation}し(?:て${negativeSuffix}|ませんでした|なかった)|(?<form>${teForm})${negativeSuffix}|(?<negativePast>${negativePast}))$`, 'u');

function japaneseAction(text: string, pattern: RegExp): StepAction | undefined {
  const groups = pattern.exec(key(text))?.groups;
  if (!groups) return;
  const verb = groups.operation ?? japaneseVerbForms.get(groups.form ?? groups.negativePast);
  if (verb) return { verb, target: groups.target?.trim() ?? '' };
}

function sameAction(action: StepAction | undefined, denial: StepAction | undefined, adjacent = false) {
  return !!action && !!denial && action.verb === denial.verb &&
    (denial.target ? action.target === denial.target : adjacent);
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
  const outcome = /(?:確認|再起動|再接続|変更|リセット|更新|設定)(?:を)?(?:済み(?:です)?[。！、,\s]*$|して(?:みて)?も[^。！？]*(?:変わら|直ら|解決し|改善し|でき|出来)(?:ない|ず|ません|なかった))/u;
  return japaneseReport.test(sentence) || outcome.test(sentence) ||
    (!!completedEnglishAction(sentence) || /^tried\b/iu.test(sentence.replace(englishActor, '')) && englishActor.test(sentence)) &&
    !/\b(?:for example|as an example|you told me to say|i (?:will|plan to|would))\b/iu.test(sentence);
}

const japaneseReport = new RegExp(String.raw`(?:(?:試し|やってみ|してみ|(?:${japaneseOperations})(?:を)?し)(?:ました|た)|${japanesePast})(?=$|[。！、,\s]|が|けど|けれど|のに|ところ|ものの)`, 'u');

export interface ActionReport {
  question: string;
  answer?: string | null;
  attemptedSteps?: string[];
  correctedSteps?: string[];
}

function bareInstruction(text: string) {
  const verb = /^[a-z]+\b/iu.exec(text)?.[0].toLowerCase();
  return !!verb && actionForms.get(verb) === verb &&
    !/^[a-z]+\s+(?:is|are|was|were|has|have|can|could|will|would|should|does|did|may|might)\b/iu.test(text);
}

const instructionPreface = /^(?:please\s+)?(?:note(?:\s+that)?|be aware(?:\s+that)?|keep in mind(?:\s+that)?|remember that)\b/iu;
const numberedDigits = '[0-9０-９]{1,3}';
const markerEnding = String.raw`(?:[.)．）][ \t]+|[．）](?=\p{L})|[.)](?=[ぁ-ゖァ-ヺ一-龯々]))`;
const listItem = new RegExp(String.raw`^(?:[-*+•]\s+|(${numberedDigits})${markerEnding})`, 'u');
const instructionBreak = new RegExp(String.raw`\r?\n|(?<=[.!?。！？:：])[ \t]+(?=${numberedDigits}${markerEnding})`, 'u');
const inlineNumber = new RegExp(String.raw`[ \t]+(${numberedDigits})${markerEnding}`, 'gu');

function inlineInstructions(line: string) {
  const first = listItem.exec(line)?.[1];
  if (!first) return [line];
  const items: string[] = [];
  let last = Number(first.normalize('NFKC'));
  let start = 0;
  for (const match of line.matchAll(inlineNumber)) {
    const number = Number(match[1].normalize('NFKC'));
    if (number !== last + 1) continue;
    items.push(line.slice(start, match.index));
    start = match.index + match[0].indexOf(match[1]);
    last = number;
  }
  items.push(line.slice(start));
  return items;
}

function englishInstruction(text: string) {
  return !instructionPreface.test(text) && (englishPrefix.test(text) || bareInstruction(text));
}

function instructionText(text: string) {
  return text.replace(listItem, '')
    .replace(/^(?:then|next|finally)[,\s]+/iu, '')
    .replace(/^\*\*([^*]+)\*\*/u, '$1');
}

// The previous reply can explain the issue and still give only one instruction.
function singleInstruction(answer?: string | null) {
  const japaneseInstruction = /(?:してください|してみてください|をお試しください)[。！!]?$/u;
  const lines = (answer ?? '').split(instructionBreak).flatMap(line => inlineInstructions(line.trim()));
  const isInstruction = (command: string) => englishInstruction(command) || japaneseInstruction.test(command) ||
    !!japaneseAction(command, instructedJapanese);
  const commands = lines.flatMap(line => {
    const marker = listItem.exec(line)?.[0] ?? '';
    const [first, ...rest] = sentences(line.slice(marker.length));
    return first ? [marker + first, ...rest] : [];
  }).map(original => ({ original, command: instructionText(original) }))
    .filter(({ command }) => isInstruction(command));
  if (commands.length !== 1) return null;
  // An unfamiliar item in a list might be another step. Never choose which
  // one the visitor meant from a short reply to that list.
  const items = lines.filter(line => listItem.test(line)).map(instructionText);
  if (items.some(item => !isInstruction(item) && !instructionPreface.test(item))) return null;
  const [{ original, command }] = commands;
  if (englishInstruction(command)) {
    const moreCommands = command.split(/[,;]\s+/u).slice(1).some(text => englishInstruction(instructionText(text)));
    return englishAction(command.replace(englishPrefix, '')) &&
      !moreCommands && !/\b(?:or|and|then|if|unless)\b|[①②?？]/iu.test(command) ? original : null;
  }
  return !/または|あるいは|もしくは|それぞれ|次に|その後|場合|なら|[①②]|して[、，]/u.test(command) ? original : null;
}

function confirmedInstruction(report: string, answer?: string | null) {
  const english = /^(?:yes[,.]?\s+)?i(?:['’]ve\s+|\s+(?:have\s+)?)(?:already\s+)?(?:tried|did|completed) (?:it|that|the (?:step|instruction))(?=$|[.! ,])/iu.test(report);
  const japanese = /^(?:はい[、,]\s*)?(?:(?:言われた|案内された)(?:とおり|通り)(?:に)?|その(?:操作|手順)を)?(?:やってみました|試しました|実行しました)(?=[。！、,\s]|が|けど|$)/u.test(report);
  if (!english && !japanese) return undefined;
  if (/[?？]|という|と書|\b(?:i (?:will|would)|not really|just kidding)\b/iu.test(report)) return null;
  return singleInstruction(answer);
}

// Recognize an explicitly withdrawn verbatim quote while an answer is pending.
const quotedWithdrawal = /(?:^|(?<=[。！？.!?\n]))\s*(?:「([^「」\n]+)」(?:という(?:報告|発言))?(?:を(?:撤回します|取り消します)|(?:は|というのは)(?:間違い|勘違い|誤り)でした)|I (?:retract|withdraw|take back) (?:my (?:report|statement) )?["“]([^"”\n]+)["”])(?:[。！.!]|\s*$)/giu;

// Before the model responds, accept an explicit denial only when both the
// action and the full object match one recorded report.
const englishDenial = /^(?:(?:correction|actually|sorry|no)[,:]?\s+)*i\s+(?:(?:actually|really)\s+)?(?<aux>did not|didn['’]t|have not|haven['’]t|never)\s+(?:(?:actually|really)\s+)?(?<action>[^?？]+?)(?:\s+after all)?[.!]?$/iu;
function deniedAction(sentence: string) {
  const match = englishDenial.exec(sentence)?.groups;
  if (!match) return japaneseAction(sentence, deniedJapanese);
  // A following assertion ("but I did check ...") is not part of the denied object.
  const action = match.action.split(reportJoin, 1)[0];
  return englishAction(action, /^did/iu.test(match.aux) ? actionForms : /^hav/iu.test(match.aux) ? participleForms : completedForms);
}

const shortDenial = /^(?:(?:actually|correction|sorry|no)[,.:]?\s+)*i\s+(?:(?:actually|really)\s+)?(?:did not|didn['’]t|have not|haven['’]t|never)(?:\s+(?:actually|really))?(?:\s+(?:do|done|try|tried|perform(?:ed)?|complet(?:e|ed)|attempt(?:ed)?|follow(?:ed)?|run)\s+(?:it|that|the (?:step|instruction)))?(?:[,\s]+after all)?[.!]*$/iu;
const shortJapaneseDenial = new RegExp(String.raw`^(?:(?:実は|実際は|訂正)[、,:：]?)?\s*(?:(?:その|案内された)(?:操作|手順)[はを])?(?:やって|試して|(?:実行)?して)${negativeSuffix}[。！!]*$`, 'u');

function splitQualifiers(action: StepAction): StepAction {
  const qualifiers = /(?:\s+(?:once|twice|(?:\d+|three|four|five|several) times|at (?:\d{1,2}:[0-5]\d(?:\s*[ap]\.?m\.?)?|\d{1,2}\s*[ap]\.?m\.?)|today|yesterday|last night|this (?:morning|afternoon|evening)|instead|again))+$/iu;
  const target = action.target.replace(qualifiers, '');
  if (target === action.target) return action;
  const qualifiedTarget = action.target.replace(/\bat (\d{1,2})(?::00)?\s*([ap])\.?m\.?(?=\s|$)/giu, 'at $1 $2m');
  return { ...action, target, qualifiedTarget };
}

function attemptedAction(report: string, instruction?: string) {
  if (instruction) {
    const command = instructionText(instruction);
    return englishAction(command.replace(englishPrefix, '')) ?? japaneseAction(command, instructedJapanese);
  }
  if (englishActor.test(report)) {
    const action = completedEnglishAction(report);
    return action && splitQualifiers(action);
  }
  return japaneseAction(report, completedJapanese);
}

function retractsAction(text: string, action?: StepAction) {
  if (shortDenial.test(text) || shortJapaneseDenial.test(text)) return true;
  const denial = deniedAction(text);
  if (denial && /^(?:it|that)$/u.test(denial.target)) denial.target = '';
  return sameAction(action, denial, true);
}

const actionContrast = String.raw`(?:[,;]\s*|\s+)(?:but|however)[,\s]+|${japaneseReportContrast}[、,\s]*|${japaneseContrast}[、,]\s*`;
const retractionClause = new RegExp(String.raw`${actionContrast}|[,;]\s*(?:and\s+)?|\s+and\s+|[、,]\s*(?=実は|実際は|訂正)`, 'giu');
const reportJoin = /(?:[,;]\s*(?:(?:and|but|so|however|then)[,\s]+)?|\s+(?:and|but|so)\s+)(?:instead[,\s]+)?(?=(?:(?:actually|correction|sorry|no)[,:]?\s+)*i(?:\s|['’]ve\b))/giu;
const reportBoundary = new RegExp(`${actionContrast}|${reportJoin.source}`, 'iu');
const reportSplits = new RegExp(String.raw`${reportJoin.source}|(?<continued>(?:[,;]\s*|\s+)(?:and|but|then)[,\s]+(?:(?:then|instead)[,\s]+)?)|(?<alternative>,?\s+or\s+)|(?<listSeparator>[,;]\s*)|(?<japanese>${japaneseContrast}[、,\s]*)`, 'giu');

// "I did not restart ... or check ..." shares the negation. Keep compound
// objects such as "power and reset buttons" intact when the verb is ambiguous.
function prefixAfterDenial(report: string, join: string, next: string) {
  const aux = englishDenial.exec(report)?.groups?.aux;
  const previous = deniedAction(report);
  if (!aux || !previous) return;
  if (deniedAction('I ' + next)) return 'I ';
  const alternative = /\bor\b/iu.test(join);
  // In "select either X or Y", both alternatives name objects of select.
  if (alternative && /^either\b/iu.test(previous.target)) return;
  if (!alternative && completedEnglishAction('I ' + next) &&
      (/\b(?:but|then|instead)\b/iu.test(join) || /\binstead\b/iu.test(next.split(reportSplits, 1)[0]))) return 'I ';
  if (/\bbut\b/iu.test(join)) return;
  const prefix = 'I ' + aux + ' ';
  const action = deniedAction(prefix + next);
  if (!action?.target) return;
  // With an alternative, a distinct base verb can introduce a bare noun
  // ("or check DNS settings"). "Reset" and "set" can also modify a noun.
  if (alternative && !completedForms.has(action.verb)) return prefix;
  if (!/^(?:the|a|an|my|our|this|that|these|those|your)\s+\S/u.test(action.target)) return;
  return prefix;
}

function* correctionClauses(sentence: string) {
  for (const match of sentence.matchAll(retractionClause)) {
    const rest = sentence.slice(match.index + match[0].length);
    const boundary = rest.search(reportJoin);
    const clause = boundary < 0 ? rest : rest.slice(0, boundary);
    const denial = clause.replace(/^(?=(?:(?:actually|really)\s+)?(?:did not|didn['’]t|have not|haven['’]t|never)\b)/iu, 'I ');
    yield { before: sentence.slice(0, match.index), denial };
  }
}

function stepOutcome(sentence: string) {
  if (/[?？]/u.test(sentence)) return false;
  const english = /^(?:(?:but|however)[,\s]+)?(?:(?:it|that)\s+(?:still\s+)?(?:(?:worked|works|helped|fixed|solved)\b|(?:did(?:\s+not|n['’]t)|does(?:\s+not|n['’]t))\s+(?:work|help|fix|solve|change|resolve|make a difference)\b)|nothing\s+changed\b|still\s+no\s+(?:connection|change|response)\b|(?:the\s+(?:same\s+)?(?:error|problem|issue))\s+(?:persists?|still\b|(?:re)?appeared\b))/iu;
  const japanese = /^(?:しかし[、,\s]*|それでも[、,\s]*)?(?:改善|解決|復旧)(?:しました|しません(?:でした)?|しなかった)[。.!！]*$/u;
  return english.test(sentence) || japanese.test(sentence);
}

function* reportParts(text: string) {
  let end = 0;
  for (const sentence of sentences(text)) {
    const start = text.indexOf(sentence, end);
    end = start + sentence.length;
    let offset = 0;
    let impliedActor = '';
    for (const join of sentence.matchAll(reportSplits)) {
      const afterJoin = join.index + join[0].length;
      const next = sentence.slice(afterJoin);
      const previous = sentence.slice(offset, join.index);
      const report = impliedActor + previous;
      // Coordinated actions can share the subject and auxiliary verb.
      const actor = englishActor.exec(report);
      const prefix = actor?.groups?.perfect ? 'I have ' : 'I ';
      const firstWord = /^[a-z]+\b/iu.exec(next)?.[0].toLowerCase();
      const continuedAction = actor && completedEnglishAction(prefix + next);
      const previousObject = completedEnglishAction(report)?.target ?? '';
      const lastWord = /\b[a-z]+$/u.exec(previousObject)?.[0];
      const modifier = lastWord && participleForms.get(lastWord);
      // "Checked downloaded and uploaded files" has one object with two modifiers.
      const unfinishedObject = modifier && modifier !== lastWord;
      const implied = !!((join.groups?.continued || join.groups?.listSeparator) && actor && firstWord && !unfinishedObject &&
        continuedAction && (continuedAction.verb !== firstWord ||
          (firstWord === 'run' && actor.groups?.perfect) ||
          /^(?:the|a|an|my|our|this|that|these|those|your)\s+\S/u.test(continuedAction.target)));
      const afterDenial = (join.groups?.continued || join.groups?.alternative) && prefixAfterDenial(report, join[0], next);
      if (join.groups?.alternative && !afterDenial) continue;
      const nextPrefix = afterDenial || (implied ? prefix : '');
      const nextReport = nextPrefix + next;
      const positive = join.groups?.japanese ? !!japaneseAction(nextReport, completedJapanese)
        : englishActor.test(nextReport) && explicitReport(nextReport);
      if (!positive && !deniedAction(nextReport)) continue;
      if (!deniedAction(report) && !(positive && (explicitReport(report) || stepOutcome(report)))) continue;
      yield { report, quote: previous, sentence, sentenceStart: start, start: start + offset, end: start + join.index,
        separatedList: !!join.groups?.listSeparator };
      offset = afterJoin;
      impliedActor = nextPrefix;
    }
    const quote = sentence.slice(offset);
    yield { report: impliedActor + quote, quote, sentence, sentenceStart: start, start: start + offset, end, separatedList: false };
  }
}

function reportedActionIdentity(report: string, instruction?: string) {
  const contrast = report.search(reportBoundary);
  const action = contrast < 0 ? report : report.slice(0, contrast);
  for (const join of action.matchAll(/[,;]\s*(?:and\s+)?|\s+and\s+|、\s*/giu)) {
    if (stepOutcome(action.slice(join.index + join[0].length)))
      return attemptedAction(action.slice(0, join.index), instruction);
  }
  return attemptedAction(action, instruction);
}

function separateWithdrawal(sentence: string) {
  if (deniedAction(sentence) || /[?？]/u.test(sentence)) return false;
  return /\b(?:wrong|incorrect(?:ly)?|mistaken(?:ly)?|retract|withdraw|take back|did(?: not|n't|n’t) happen)\b|撤回|取り消|誤り|間違|勘違い/iu.test(sentence);
}

export function activeAttemptedSteps(turns: readonly ActionReport[]) {
  type CompoundReport = { sentence: string; withOutcome?: string };
  const unique = new Map<string, { quoteKeys: string[]; display: string; action?: StepAction;
    compound?: CompoundReport; legacyList?: CompoundReport }>();

  function withdraw(quote: string, namedDenials: readonly StepAction[] = [], wholeGroup = true) {
    const id = key(quote);
    const exact = unique.get(id);
    if (exact) {
      unique.delete(id);
      return [exact.action];
    }
    // Older corrections can omit a separate outcome sentence.
    const entries = [...unique];
    const matches = entries.filter(([, item]) => item.quoteKeys.includes(id));
    if (matches.length === 1) {
      unique.delete(matches[0][0]);
      return [matches[0][1].action];
    }
    // A stored correction can identify the original sentence or a list that earlier versions kept together.
    const compound = entries.filter(([, item]) => [item.compound, item.legacyList].some(report =>
      report?.sentence === id || report?.withOutcome === id));
    // A different time or count for the named action cannot retract the entire group.
    // An unrelated denial may accompany a separate whole-group correction.
    const named = compound.filter(([, { action }]) => namedDenials.some(denial => sameAction(action, denial)));
    const withdrawn = wholeGroup && !named.length ? compound : named.filter(([, { action }]) =>
      namedDenials.some(denial => sameAction(action, denial) &&
        (!denial.qualifiedTarget || action?.qualifiedTarget === denial.qualifiedTarget)));
    for (const [entry] of withdrawn) unique.delete(entry);
    return withdrawn.map(([, item]) => item.action);
  }

  for (const [i, turn] of turns.entries()) {
    const corrections = turn.correctedSteps ?? [];
    // Only a stored correction confirms a qualified retraction. A bare denial
    // of the time or count alone leaves the reported operation in place.
    const namedDenials = corrections.length ? [...reportParts(turn.question)]
      .map(part => deniedAction(part.report)).filter(action => action !== undefined).map(splitQualifiers) : [];
    const wholeGroup = !namedDenials.length || sentences(turn.question).some(separateWithdrawal);
    const correctedActions = corrections.flatMap(quote => withdraw(quote, namedDenials, wholeGroup));
    function withdrawDenied(denied: StepAction) {
      if (correctedActions.some(action => sameAction(action, denied))) return;
      const matches = Array.from(unique.entries()).filter(([, step]) => sameAction(step.action, denied));
      if (matches.length === 1) unique.delete(matches[0][0]);
    }
    function addReports(text: string) {
      const parts = [...reportParts(text)];
      const compounds = new Map<number, CompoundReport>();
      const legacyLists = new Map<number, CompoundReport & { start: number; end: number }>();
      for (let index = 0; index < parts.length; index++) {
        if (!parts[index].separatedList) continue;
        const first = index;
        while (parts[index].separatedList) index++;
        const start = parts[first].start, end = parts[index].end;
        const list = { sentence: key(text.slice(start, end)), start, end };
        for (let part = first; part <= index; part++) legacyLists.set(parts[part].start, list);
      }
      for (let index = 0; index < parts.length; index++) {
        const { report, quote, sentence, sentenceStart, start } = parts[index];
        let { end } = parts[index];
        const denied = deniedAction(report);
        if (denied) {
          withdrawDenied(denied);
          continue;
        }
        const instruction = confirmedInstruction(report, turns[i - 1]?.answer);
        if (instruction === null) continue;
        if (!instruction && !(turn.attemptedSteps?.includes(sentence) ?? explicitReport(report))) continue;
        // Keep the reported result in the displayed quote, outside the action identity.
        const action = reportedActionIdentity(report, instruction);
        let retracted = false;
        function applyCorrections(clauses: Iterable<{ denial: string }>) {
          for (const { denial } of clauses) {
            if (retractsAction(denial, action)) retracted = true;
            else {
              const other = deniedAction(denial);
              if (other) withdrawDenied(other);
            }
          }
        }
        if (action) applyCorrections(correctionClauses(report));
        if (retracted) continue;
        while (parts[index + 1]) {
          const outcome = parts[index + 1];
          const corrections = [...correctionClauses(outcome.report)].filter(({ before }) => stepOutcome(before));
          if (!stepOutcome(outcome.report) && !corrections.length) break;
          applyCorrections(corrections);
          index++;
          end = outcome.end;
        }
        let compound: CompoundReport | undefined;
        if (quote !== sentence) {
          compound = compounds.get(sentenceStart) ?? { sentence: key(sentence) };
          if (end > sentenceStart + sentence.length) compound.withOutcome = key(text.slice(sentenceStart, end));
          compounds.set(sentenceStart, compound);
        }
        const legacyList = legacyLists.get(start);
        if (legacyList && end > legacyList.end) legacyList.withOutcome = key(text.slice(legacyList.start, end));
        const next = parts[index + 1];
        if (next && retractsAction(next.report, action)) {
          // This denial belongs to the report in this turn, even if the
          // visitor previously reported doing the same step.
          index++;
          continue;
        }
        if (retracted) continue;
        const original = text.slice(start, end);
        // An emphatic "I did check ..." can reaffirm an earlier report. Keep
        // its original outcome, but record a new time, count or result.
        if (action && /^i\s+did\s+/iu.test(report) && original === quote &&
            [...unique.values()].some(step => sameAction(step.action, action) &&
              step.action?.qualifiedTarget === action.qualifiedTarget)) continue;
        const japanese = /[ぁ-ゖァ-ヺ一-龯]/u.test(report);
        const withInstruction = (reply: string) => !instruction ? reply
          : japanese ? `案内「${instruction}」への返答「${reply}」`
          : `Reply “${reply}” to “${instruction}”`;
        const display = withInstruction(original);
        unique.set(key(display), { display, action, quoteKeys: [quote, original, withInstruction(quote)].map(key), compound, legacyList });
      }
    }
    let start = 0;
    for (const match of turn.question.matchAll(quotedWithdrawal)) {
      addReports(turn.question.slice(start, match.index));
      withdraw(match[1] ?? match[2]);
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
