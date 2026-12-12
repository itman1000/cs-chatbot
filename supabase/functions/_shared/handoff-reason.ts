import type { Language } from './language.ts';
import { maskAbbreviationPeriods } from './sentence-boundaries.ts';

// Only the form can establish a receipt. Identify the actor and tense before
// deciding whether a statement describes this chat or a normal workflow.
const speaker = /\b(i|we)(['’](?:ll|ve|m|re)|\s+(?:will|have|am|are))?\s+(?:(?:just|already|now|successfully|going to|go ahead and)\s+)*/giu;
const transfer = /^(?:escalat(?:e|ed|ing)|forward(?:ed|ing)?|transfer(?:red|ring)?|hand(?:ed|ing)?(?:\s+off)?|pass(?:ed|ing)?)\s+(?:on\s+|along\s+)?(?:you|your|this|it|the (?:case|issue|request|conversation|ticket))\b/iu;
const contact = /^(?:put(?:ting)? you in touch with|connect(?:ed|ing)? you (?:to|with)|notif(?:y|ied|ying)|alert(?:ed|ing)?|inform(?:ed|ing)?|contact(?:ed|ing)?)\s+/iu;
const arrangeContact = /^(?:have|had|ask(?:ed|ing)?|get(?:ting)?|got)\s+(?:an?|the|our|one of our)\s+(?:[\w-]+\s+){0,4}(?:agent|representative|specialist|advisor|adviser)\s+(?:to\s+)?(?:call|contact|reach out|follow up|reply)\b/iu;
const recipient = /\b(?:support|customer service|agent|team|representative|specialist|department|staff|advisor|adviser|human)\b/iu;
const submit = /^(?:sen[dt]|sending|submit(?:ted|ting)?|open(?:ed|ing)?|creat(?:e|ed|ing)|rais(?:e|ed|ing)|fil(?:e|ed|ing)|receiv(?:e|ed|ing))\s+(?:(?:this|it)\s+to\s+|(?:a|the|your|this)\s+(?:support\s+)?(?:ticket|case|request|issue|message|inquiry|details)\b)/iu;
const adverbs = String.raw`(?:(?:already|just|successfully|now)\s+)*`;
const passive = String.raw`((?:has|have)\s+${adverbs}been|(?:is|are)\s+being|will\s+be|was|were|is|are)\s+${adverbs}`;
const receipt = new RegExp(String.raw`\b(?:your|this|the|an?)\s+(?:support\s+)?(?:request|case|ticket|issue|inquiry|message|details)(?:\s*#\s*[\w-]+)?\s+${passive}(sent|submitted|forwarded|escalated|handed\s+off|passed(?:\s+on)?|received|accepted|assigned|filed|opened|created|transferred|shared|closed|resolved)\b`, 'iu');
const notification = new RegExp(String.raw`\b${passive}(notified|alerted|informed|contacted)\b`, 'iu');
const connection = new RegExp(String.raw`\b(?:it|this|you)\s+${passive}(?:forwarded|escalated|sent|passed(?:\s+on)?|handed\s+off|transferred|connected)\b`, 'iu');
const userAction = /\b(?:if|when|whenever|once|after|each time)\s+(?:you\s+(?:click|press|select|choose|submit|send|save|confirm|complete)\b|you(?:\s+have|['’]ve)\s+(?:clicked|pressed|selected|chosen|submitted|sent|saved|confirmed|completed)\b|(?:the|your)\s+(?:(?:support|contact|online|inquiry|feedback)\s+)?(?:form|request|ticket)\s+(?:is|has\s+been)\s+(?:submitted|saved|sent|received)\b|(?:the\s+|your\s+)?(?:form\s+)?submission\b|submitting\b)/giu;
const intakeObject = String.raw`(?:the|your|a|an)\s+(?:(?:support|contact|online|inquiry|feedback)\s+)?(?:form|request|ticket|inquiry)\b`;
const intakeVerb = String.raw`(?:submit(?:ted|ting)?|sen[dt]|sending)`;
const intakeActor = String.raw`(?:support(?:\s+team)?|customer service|help desk|(?:support\s+)?(?:agent|representative))`;
const supportIntake = new RegExp(String.raw`\b(?:if|when|whenever|once|after|each time)\s+(?:you(?:\s+have|['’]ve)?\s+${intakeVerb}\s+${intakeObject}|${intakeObject}\s+(?:is|has\s+been)\s+(?:submitted|sent|received|accepted)\b|(?:(?:the|our)\s+)?${intakeActor}\s+(?:receives?|accepts?|(?:has|have)\s+(?:received|accepted))\s+${intakeObject}|(?:the\s+|your\s+)?(?:(?:form|request)\s+)?submission\b(?!\s+of\b)|submitting(?:\s+${intakeObject}|(?=\s*(?:[,.;!?]|$)))|you\s+(?:click|press|select)\s+(?:the\s+)?(?:submit|send\s+request)\b)`, 'giu');
const introductoryContext = /^\s*(?:(?:for|in|on|under|with)\s+[^,;.!?]+,\s*)*(?:note that\s+)?$/iu;
const approval = /\bfor\s+(?:(?:your|the|manager['’]s|manual|final)\s+)*approval\b/iu;
const supportRecipient = /\b(?:support|customer service|agent|representative|human|help desk)\b/iu;
const activeReceipt = /\b(?:(?:our|the)\s+)?(?:support(?:\s+team)?|customer service|(?:support\s+)?(?:agent|representative)|help desk)\s+(?:(?:has|have)\s+)?(?:(?:already|just|successfully|now)\s+)*(?:received|accepted|opened|created|forwarded|assigned)\s+(?:your|this|the|an?)\s+(?:support\s+)?(?:request|case|ticket|issue|inquiry|message)\b/iu;
const subordinate = /\b(?:if|when|whenever|once|after|until|whether|before)\s+$/iu;
const conditionalSubject = /\b(?:if|when|whenever|once|after|until|whether|before)\s+(?:the|your|our|an?)\s+(?:(?!i\b|we\b|you\b|and\b|but\b|has\b|have\b|will\b|is\b|are\b)[\w'-]+\s+){1,7}$/iu;
const upcoming = /^(?:will\s+be|is|are)$/iu;
const replyAdverbs = String.raw`(?:(?:\p{L}+ly|also|then|soon|only)\s+)*`;
// Timing and channel phrases can separate "contacted" from the actor.
// Stop at the actor's purpose or condition, which may mention other teams.
const passivePerformer = /\bby\s+([^,;.!?]+?)(?=\s+by\s|[,;.!?]|$)/giu;
// "After business hours" describes the contact itself. A subordinate
// predicate ("after your order is confirmed by ...") has its own actor.
const contactClauseEnd = /\b(?:(?:if|when|whenever|once|unless|because|while|where|which|who)\s+|(?:after|before|until)\s+(?=(?:(?!by\b)[\w'’-]+\s+){0,8}(?:is|are|was|were|has|have|had|gets?|got|will|being|(?:approval|review|[\w-]+(?:tion|sion|ment))\s+by)\b))/iu;
const personalResponder = /^(?:(?:a member of|someone from|one of)\s+)?(?:(?:our|your|the|an?)\s+)?(?:(?:dedicated|assigned|personal)\s+)?(?:specialists?|staff|advis[eo]rs?|team|department)\b/iu;
const replyFuture = String.raw`(?:['’]ll|\s+will|(?:['’](?:m|re|s)|\s+(?:am|is|are))\s+going\s+to)`;
const promisedReply = new RegExp(String.raw`\b(?:i|we|support(?:\s+team)?|team|customer service|help desk|agents?|specialists?|representatives?|staff)${replyFuture}\s+${replyAdverbs}(?:(?:contact|call|e-?mail)\s+you|get back|reach out|reply|respond|follow up|be\s+${replyAdverbs}(?:(?:contacting|calling|e-?mailing)\s+you|getting back|reaching out|replying|responding|following up|in touch))\b`, 'iu');
const responseType = String.raw`(?:(?:follow[- ]?up|e-?mail|phone)\s+)?(?:follow[- ]?up|reply|response|call(?:back)?|e-?mail|message)`;
const responder = String.raw`(?:(?:our|the|an?)\s+)?(?:(?:technical|customer|dedicated|assigned)\s+)?(?:${intakeActor}|specialists?|staff|advis[eo]rs?)`;
const incomingTiming = String.raw`(?:\s+(?:soon|shortly|today|tomorrow|(?:within|in|by)\s+(?:[\w-]+\s+){0,5}(?:days?|hours?|minutes?|weeks?|tomorrow)))?`;
const incomingReply = new RegExp(String.raw`\byou(?:${replyFuture}|\s+can\s+expect\s+to)\s+${replyAdverbs}(?:hear(?:\s+back)?|(?:receive|get)\s+(?:an?\s+)?${responseType})${incomingTiming}\s+from\s+${responder}\b`, 'iu');
const quotation = /「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|(?<![\p{L}\p{N}_])(?:‘(?:[^’\r\n]|(?<=\p{L})’(?=\p{L}))*’|'(?:[^'\r\n]|(?<=\p{L})'(?=\p{L}))*')(?![\p{L}\p{N}_])/gu;

function withoutDisplayedMessages(sentence: string) {
  return sentence.replace(quotation, (quote: string, at: number) => {
    const before = sentence.slice(0, at);
    const after = sentence.slice(at + quote.length);
    const displayedBefore = /\b(?:(?:displays?|shows?|reads?|says?|(?:will|can|should) see)(?:\s+(?:the|a|this)\s+(?:following(?:\s+(?:message|prompt|text))?|(?:(?:confirmation|error|status|warning)\s+)?(?:message|prompt|text)))?\s*:?|(?:message|prompt)\s*:)\s*$/iu;
    const displayedAfter = /^\s*(?:と(?:表示|書かれ|出(?:ます|る|た))|(?:が|という(?:メッセージ|表示|文言)が?)\s*(?:表示|出(?:ます|る|た))|\b(?:appears?|is\s+(?:shown|displayed)|(?:should|will|can)\s+(?:appear|be\s+(?:shown|displayed)))\b)/iu;
    const statusLabel = /^\s*の表示(?:が|を)/u.test(after) ||
      (/(?:状態|ステータス)が\s*$/u.test(before) && /^\s*に変わ/u.test(after));
    return statusLabel || displayedBefore.test(before) || displayedAfter.test(after) ? ' ' : quote;
  });
}

function dependsOnUser(unquoted: string, operationStart: number, operationEnd: number, condition: RegExp) {
  for (const { index } of unquoted.matchAll(condition)) {
    if (index < operationStart && introductoryContext.test(unquoted.slice(0, index))) return true;
    if (index < operationEnd) continue;
    const object = unquoted.slice(operationEnd, index);
    // An embedded question can describe the contents of a reply, e.g. "what happens after submission".
    if (!/\b(?:what|where|how|why|whether|which|when)\b|\b(?:instructions?|steps?)\s+to\s+[a-z]+\b/iu.test(object)) return true;
  }
  return false;
}

function clauseClaimsHandoff(clause: string, unquoted: string, inherited: ReadonlySet<RegExp>) {
  const conditional = (start: number, end: number, condition = supportIntake) =>
    inherited.has(condition) || dependsOnUser(unquoted, start, end, condition);
  const forApproval = approval.test(clause);
  const reply = promisedReply.exec(clause) ?? incomingReply.exec(clause);
  if (reply && !conditional(reply.index, reply.index + reply[0].length) &&
      !subordinate.test(clause.slice(0, reply.index)) && !conditionalSubject.test(clause.slice(0, reply.index))) return true;
  for (const match of clause.matchAll(speaker)) {
    const start = match.index + match[0].length;
    const action = clause.slice(start);
    if (subordinate.test(clause.slice(0, match.index))) continue;
    const service = /^we$/iu.test(match[1]);
    const present = !match[2] && !/^\w+(?:ed|ing)\b|^sent\b/iu.test(action);
    const future = /^['’]ll$|^\s+will$/iu.test(match[2] ?? '');
    const toSupport = supportRecipient.test(action);
    const workflowNotice = !toSupport && /^(?:notify|alert|inform)\s/iu.test(action);
    if (service && (present || future) && ((forApproval && !toSupport) ||
        conditional(match.index, start, workflowNotice ? userAction : supportIntake))) continue;
    if (service && present && !recipient.test(action)) continue;
    if (transfer.test(action) || submit.test(action) || arrangeContact.test(action) ||
        (contact.test(action) && recipient.test(action))) return true;
  }
  const acknowledged = activeReceipt.exec(clause);
  if (acknowledged) {
    const subject = clause.slice(0, acknowledged.index);
    if (!subordinate.test(subject) && !conditionalSubject.test(subject)) return true;
  }
  const notice = notification.exec(clause);
  if (notice) {
    const subject = clause.slice(0, notice.index);
    // A coordinated predicate has its own performer. Keep "and also by …"
    // attached to the contact, but stop before "and your address will be …".
    const nextPredicate = /\b(?:and|or)\s+(?=(?:(?!by\b)[\w'’-]+\s+){0,8}(?:is|are|was|were|has|have|gets?|will|being|[\w-]+ed\s+by)\b)/iu;
    const tail = unquoted.slice(notice.index + notice[0].length).split(contactClauseEnd, 1)[0]
      // A repeated contact verb still refers to the same recipient.
      .replace(/\b(and|or)\s+(?:then\s+|also\s+)?(?:(?:you\s+)?will\s+be\s+|be\s+)?(?:contacted|notified|informed|alerted)\s+(?=by\b)/giu, '$1 ')
      .split(nextPredicate, 1)[0];
    // A duration such as "one to two days" can precede the first "by".
    const start = tail.search(/\bby\s+/iu);
    const performers = start < 0 ? '' : tail.slice(start).split(/\b(?:to|for|about|regarding)\s+/iu, 1)[0];
    const personalContact = /\byou\s*$/iu.test(subject) && /^contacted$/iu.test(notice[2]);
    let bySupport = false;
    for (const [, actor] of performers.matchAll(passivePerformer)) {
      // Skip channels such as "by phone". Coordinated performers share
      // the contact verb, even when each is introduced by a separate "by".
      const name = actor.split(/\b(?:before|after|until)\b/iu, 1)[0];
      bySupport = supportRecipient.test(name) || (personalContact && personalResponder.test(name));
      if (bySupport) break;
    }
    const condition = bySupport || supportRecipient.test(subject) ? supportIntake : userAction;
    if ((recipient.test(subject) || bySupport) && !conditionalSubject.test(subject) &&
        !(upcoming.test(notice[1]) && conditional(notice.index, notice.index + notice[0].length, condition))) return true;
  }
  const joined = connection.exec(clause);
  if (joined && recipient.test(clause.slice(joined.index + joined[0].length)) &&
      !subordinate.test(clause.slice(0, joined.index)) &&
      !(upcoming.test(joined[1]) && conditional(joined.index, joined.index + joined[0].length))) return true;
  const status = receipt.exec(clause);
  if (!status) return false;
  if (subordinate.test(clause.slice(0, status.index))) return false;
  const tail = clause.slice(status.index + status[0].length);
  if (upcoming.test(status[1]) && (conditional(status.index, status.index + status[0].length,
      supportRecipient.test(status[0] + tail) ? supportIntake : userAction) ||
      (forApproval && !supportRecipient.test(status[0] + tail)))) return false;
  if (/^(?:is|are)$/iu.test(status[1]) && /^(?:closed|resolved)$/iu.test(status[2]) &&
      /^\s+automatically\s+after\s+\d+\s+(?:hours?|days?|weeks?|months?)\b/iu.test(tail)) return false;
  if (/^(?:shared|closed|resolved)$/iu.test(status[2]) && !supportRecipient.test(status[0] + tail)) return false;
  const directedToSupport = /\bsupport\b/iu.test(status[0]) || recipient.test(tail);
  if (/^is$/iu.test(status[1]) && !directedToSupport &&
      !/^(?:forwarded|escalated|handed off|transferred)$/iu.test(status[2])) return false;
  if (!directedToSupport && /^\s+(?:to|by)\s+your\s+/iu.test(tail)) return false;
  return true;
}

function japaneseHandoff(sentence: string) {
  if (/[?？]|(?:ました|です)か[。！!]?$/u.test(sentence.trim())) return false;
  const receipt = /(?:ご?相談|お?問い合わせ|ご?依頼|リクエスト)(?:を|は|が)\s*(?:すでに|先ほど|ただいま)?\s*(?:受け付けました|受付(?:しました|済みです)|受理しました)(?!ら)/u;
  const notified = /(?:担当(?:者|部署)|サポート(?:窓口|チーム)?)\s*(?:に|へ)\s*(?:すでに|先ほど|ただいま)?\s*(?:引き継がれました|引き継ぎ(?:ました|済み(?=です|[。！!]|\s*$))|(?:通知|転送|連絡|共有|送信)(?:を)?(?:しました|済みです))/u;
  const replyTiming = String.raw`(?:(?:折り返し|後ほど|追って|遅くとも|早ければ|最短で|通常(?:は)?|原則として|[0-9０-９一二三四五六七八九十百]+(?:営業日|時間|分|日|週間)(?:(?:以内|まで|後)(?:に)?|に)|(?:翌営業日|翌日|当日)(?:中|まで)?(?:に)?)[、,\s]*)*`;
  const replyTopic = String.raw`[^、,。！？!?\r\n]+?(?:について|に関して|の件で)[、,\s]*`;
  const reply = new RegExp(String.raw`(?:担当(?:者|部署)|サポート(?:窓口|チーム|担当者?)?)(?:が|から|より|は)[、,\s]*${replyTiming}(?:${replyTopic}${replyTiming})?(?:ご?連絡|ご?返信|お電話|ご回答)(?:します|いたします|を?(?:差し上げ|さしあげ)ます|が(?:あり|届き)ます)`, 'gu');
  const afterSubmission = /(?:(?:フォーム|相談(?:内容)?|問い合わせ|依頼)(?:を|の)?(?:送信|提出)(?:後|すると|すれば|した(?:ら|後|場合(?:は)?)|してから|(?:が)?完了(?:後|した(?:ら|後|場合(?:は)?)|すると|してから))|(?:ご?相談|お?問い合わせ|ご?依頼|リクエスト)(?:を|の|が)?(?:受け付け(?:たら|ましたら|た後|てから)|(?:受付|受理)(?:後|したら|しましたら)))(?:に)?[、,\s]*(?:(?:通常(?:は)?|原則として)[、,\s]*)?$/u;
  if (receipt.test(sentence) || notified.test(sentence)) return true;
  // A condition must lead into the promise. A phrase like 送信後の手順 describes its topic instead.
  for (const { index } of sentence.matchAll(reply)) {
    if (!afterSubmission.test(sentence.slice(0, index))) return true;
  }
  return false;
}

function claimsHandoff(sentence: string) {
  const claims = withoutDisplayedMessages(sentence);
  if (japaneseHandoff(claims)) return true;
  const expanded = claims
    .replace(/(?<=[\p{L}])['’](ve|s)(?=\s+(?:(?:already|just|successfully|now)\s+)*been\b)/giu,
      (_, verb: string) => /^ve$/iu.test(verb) ? ' have' : ' has')
    .replace(/\byou['’]re\b/giu, 'you are');
  const masked = expanded.replace(quotation, value => ' '.repeat(value.length));
  const separators = /;\s*|,\s+(?:and|but|so|or)\s+|\s+but\s+|\s+(?:and|so|or)\s+(?=(?:if|when|whenever|once|after|before|unless)\s)/giu;
  let start = 0;
  let inherited = new Set<RegExp>();
  for (const join of masked.matchAll(separators)) {
    const clause = masked.slice(start, join.index);
    if (clauseClaimsHandoff(expanded.slice(start, join.index), clause, inherited)) return true;
    start = join.index + join[0].length;
    // A fronted condition can govern the next step joined by "and". A trailing condition stays with its own clause.
    const continues = /^,?\s*and\s+$/iu.test(join[0]) &&
      !/^\s*(?:if|when|whenever|once|after|before|unless|independently|regardless|meanwhile|in the meantime)\b/iu.test(masked.slice(start));
    inherited = new Set(continues ? [userAction, supportIntake].filter(condition => inherited.has(condition) ||
      [...clause.matchAll(condition)].some(({ index }) => introductoryContext.test(clause.slice(0, index)))) : []);
  }
  return clauseClaimsHandoff(expanded.slice(start), masked.slice(start), inherited);
}

function sentenceBoundaries(text: string) {
  const quoted = text.replace(quotation, (quote: string, offset: number) => {
    const after = text.slice(offset + quote.length);
    const ending = /[。！？!?.]+["'”’」』]$/u.exec(quote);
    // Keep a quoted sentence ending when another sentence follows. A suffix
    // such as "after you submit" or 「と表示されたら」 belongs to the same sentence.
    const boundary = ending && /^\s*(?:$|\p{Lu}|\d{1,3}[.)][ \t]+|次に|その後|続いて|\[\[W\d+\]\])/u.test(after)
      ? ending[0] : '';
    return quote.slice(0, quote.length - boundary.length).replace(/[。！？!?.\r\n[\]]/gu, 'x') + boundary;
  });
  return maskAbbreviationPeriods(quoted);
}

export function answerStatements(text: string) {
  const statements: { text: string; handoff: boolean }[] = [];
  // A marker can end a statement without punctuation. Leave periods inside
  // version numbers and product names in the same statement.
  const ending = /(?:[。！？!?]+|\.+(?=\s|$|["'”’」』）)]|\[\[W\d+\]\]))["'”’」』）)]*(?:\s*\[\[W\d+\]\])*|(?:\s*\[\[W\d+\]\])+|(?=\r?\n)/gu;
  const waitForReply = /^\s*(?:(?:(?:サポート|担当者)からの)?(?:ご?返信|折り返し|回答|連絡)を(?:少々)?お待ちください|please wait for (?:a|our) (?:response|reply))[。！!.]*\s*$/iu;
  let start = 0;
  function add(end: number) {
    const statement = text.slice(start, end);
    if (!statement.trim()) return;
    if (/^\s*\d{1,3}\.$/u.test(statement) && /[ \t]/u.test(text[end] ?? '')) return;
    const handoff = claimsHandoff(statement) || (statements.at(-1)?.handoff === true && waitForReply.test(statement));
    statements.push({ text: statement, handoff });
    start = end;
  }
  for (const match of sentenceBoundaries(text).matchAll(ending)) {
    if (!match[0]) {
      const next = /^\r?\n[ \t]*([^\r\n \t][^\r\n]*)/u.exec(text.slice(match.index))?.[1];
      const previous = text.slice(start, match.index).trim();
      if (next && previous && !claimsHandoff(next) && (/^\p{Ll}/u.test(next) ||
          (!claimsHandoff(previous) && claimsHandoff(previous + '\n' + next)))) continue;
    }
    add(match.index + match[0].length);
  }
  add(text.length);
  return statements;
}

export function withoutHandoffClaims(text: string) {
  return answerStatements(text).filter(statement => !statement.handoff).map(statement => statement.text).join('').trim();
}

// The active chat renders the invitation beside the form using its current availability.
// Some model replies already contain an invitation or a promise to send.
export function handoffReason(text: string, language: Language = 'ja') {
  const invitation = /[^。！？!?\n]*担当者[へに](?:引き継ぎ(?:ます|ました)|(?:ご?相談|ご確認|お問い合わせ)(?:して)?ください)(?:[。！!]|$)/gu;
  const englishInvitation = /(?:^|(?<=[.!?\n]))\s*Please (?:contact|consult|reach out to) (?:our |the )?(?:support|an agent|a representative)\b[^.!?\n]*(?:[.!]|$)/giu;
  const reason = withoutHandoffClaims(text).replace(englishInvitation, '').replace(invitation, sentence => {
    const cause = /^(.*(?:ため|必要があります))、担当者/u.exec(sentence);
    return cause ? cause[1] + (cause[1].endsWith('ため') ? 'です。' : '。') : '';
  }).trim();
  return reason || (language === 'en' ? 'This needs individual review.' : 'この内容は個別の確認が必要です。');
}
