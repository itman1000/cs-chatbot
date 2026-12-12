import { requestSignal } from '../_shared/deadline.ts';
import { visitorTurn, type StoredTurn } from '../_shared/search-links.ts';
import { textSections } from '../_shared/text-sections.ts';
import { InvalidOriginal } from '../_shared/sections.ts';
import { textFormat } from '../_shared/file-formats.ts';
import { isAnswerModelSetting, isRetryModelSetting, type AnswerRoute } from '../_shared/answer-models.ts';
import { isLanguage, isLanguageSetting, type LanguageSetting } from '../_shared/language.ts';
import { changeImport } from './imports.ts';
import type { Originals } from '../_shared/originals.ts';
import { HttpError, type Rpc } from '../_shared/db.ts';
import { crawlSite, readSearchPages, type PageReader, type AddressCheck } from '../_shared/web-research.ts';
import { checkPublicPageAddress } from '../_shared/public-page.ts';

interface Dependencies {
  serverDefault: AnswerRoute;
  readReferencePage?: PageReader;
  checkSearchAddress?: AddressCheck;
  researchKey?: string;
  rpc: Rpc;
  adminRead: (token: string, actor: string) => Rpc;
  adminOrigin?: string;
  storage: Originals;
  dispatchMail: (job: string) => Promise<void>;
  dispatchImport: (job: string) => Promise<void>;
  verifyAdmin: (token: string) => Promise<string>;
  creators: Set<string>;
  dispatch: (jobId: string) => Promise<void>;
}
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requiredId(value: unknown): string {
  if (typeof value === 'string' && uuidPattern.test(value)) return value;
  throw new HttpError(400, 'invalid_id');
}
function field(value: unknown, max: number): string {
  if (typeof value === 'string' && value.trim() && value.length <= max) return value.trim();
  throw new HttpError(400, 'invalid_text');
}
function settingsInteger(value: unknown, minimum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > 2147483647)
    throw new HttpError(400, 'invalid_chat_settings');
  return value;
}
function emailAddress(value: unknown, allowEmpty = false): string {
  if (typeof value === 'string') {
    const email = value.trim();
    if ((!email && allowEmpty) || (email.length <= 254 && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)))
      return email;
  }
  throw new HttpError(400, 'invalid_email');
}
function origin(value: unknown): string {
  try {
    const url = new URL(String(value));
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.origin === value && (url.protocol === 'https:' || (local && url.protocol === 'http:')))
      return url.origin;
  } catch {
    /* use the same response for malformed and disallowed origins */
  }
  throw new HttpError(400, 'invalid_origin');
}
function installationOrigin(value: unknown) {
  try {
    if (typeof value === 'string') {
      const url = new URL(value);
      if (url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password)
        return origin(url.origin);
    }
  } catch {
    /* Report the origin being registered, independently of the admin page's origin. */
  }
  throw new HttpError(400, 'invalid_installation_origin');
}
function referenceUrl(value: unknown): string {
  const invalid = () => new HttpError(400, 'invalid_reference_url');
  if (typeof value !== 'string') throw invalid();
  const raw = value.trim();
  // oxlint-disable-next-line no-control-regex -- Reject control characters before the URL parser can strip them.
  if (!/^https?:\/\/[^/?#]/i.test(raw) || /[\\\s\u0000-\u001f\u007f]/u.test(raw)) throw invalid();
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.username || url.password) throw invalid();
  url.hash = '';
  if (url.href.length > 2048) throw invalid();
  return url.href;
}
export async function readJson(req: Request, maxBytes = 32768): Promise<Record<string, unknown>> {
  if (req.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
    throw new HttpError(415, 'json_required');
  const reader = req.body?.getReader();
  if (!reader) throw new HttpError(400, 'invalid_json');
  const decoder = new TextDecoder();
  let bytes = 0,
    text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, 'body_too_large');
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    const data = JSON.parse(text + decoder.decode());
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    /* invalid JSON */
  }
  throw new HttpError(400, 'invalid_json');
}
function researchSignal(request: Request, deadline: unknown, maxMs: number) {
  if (deadline !== undefined && (typeof deadline !== 'number' || !Number.isSafeInteger(deadline)))
    throw new HttpError(400, 'invalid_deadline');
  return requestSignal(maxMs, deadline, request.signal);
}
function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}
function hex(bytes: Uint8Array) {
  return Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('');
}
async function hashKey(key: string) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))));
}

export function createApi({
  serverDefault,
  readReferencePage,
  checkSearchAddress = checkPublicPageAddress,
  researchKey,
  rpc,
  adminRead,
  adminOrigin,
  storage,
  dispatchImport,
  dispatchMail,
  verifyAdmin,
  creators,
  dispatch,
}: Dependencies) {
  async function scheduleMail(job: string) {
    try {
      await dispatchMail(job);
      await rpc('cs_mail_dispatched', { jobs: [job] });
    } catch {
      // The committed delivery attempt is recovered by the scheduled mail Worker.
    }
  }
  async function chatResponse(request: Request, token: string, match: RegExpExecArray) {
    const [, bot, conversationId, operation] = match;
    const conversation = conversationId ? requiredId(conversationId) : null;
    const displayLanguage = !bot && !conversation && request.method === 'GET';
    const action = operation === 'messages' ? 'post' : (operation ?? (conversation ? 'read' : 'start'));
    if (request.method !== (action === 'read' || displayLanguage ? 'GET' : 'POST'))
      throw new HttpError(405, 'method_not_allowed');

    let access: Record<string, unknown>;
    if (bot) {
      access = { actor: await verifyAdmin(token), bot: requiredId(bot) };
    } else {
      if (!/^[a-f0-9]{64}$/.test(token)) throw new HttpError(401, 'unauthorized');
      const installation = {
        key_digest: await hashKey(token),
        site_origin: origin(request.headers.get('x-chat-origin')),
      };
      const subject_id = field(request.headers.get('x-chat-subject'), 160);
      if (displayLanguage) return json({ displayLanguage: await rpc<LanguageSetting>('cs_chat_display_language', installation) });
      access = {
        ...installation, subject_id,
      };
    }
    if (action === 'handoffs') {
      const data = await readJson(request);
      if (data.consented !== true) throw new HttpError(400, 'confirmation_required');
      const requestId = requiredId(data.requestId);
      const replyTo = emailAddress(data.replyTo);
      const summary = field(data.summary, 4000);
      const steps = data.attemptedSteps === undefined ? '' : data.attemptedSteps;
      if (typeof steps !== 'string' || steps.length > 4000) throw new HttpError(400, 'invalid_text');
      if (bot) {
        await rpc('cs_admin_test_chat', {
          ...access, action: 'test_handoff', conversation, request_id: null, question: null,
        });
        return json({ handoffId: requestId, status: 'simulated' });
      }
      const accepted = await rpc<{ handoffId: string }>('cs_accept_handoff', {
        ...access, conversation, request_id: requestId, reply_to: replyTo, summary, consented: true,
        ...(steps.trim() && { attempted_steps: steps.trim() }),
      });
      await scheduleMail(accepted.handoffId);
      return json(accepted, 202);
    }
    const data = action === 'post' ? await readJson(request) : {};
    const result = await rpc<{ jobId?: string; dispatch?: boolean; handoffEnabled?: boolean; handoffSuggested?: boolean;
      turns?: StoredTurn[] }>(bot ? 'cs_admin_test_chat' : 'cs_chat', {
      ...access,
      action,
      conversation,
      request_id: action === 'post' ? requiredId(data.requestId) : null,
      question: action === 'post' ? field(data.text, 4000) : null,
      ...(action === 'post' && { server_default: serverDefault }),
    });
    if (action === 'post' && result.jobId) {
      if (result.dispatch) {
        try {
          await dispatch(result.jobId);
          await rpc('cs_mark_dispatched', { jobs: [result.jobId] });
        } catch {
          /* Already committed. The scheduled Worker retries from the database. */
        }
      }
      return json({ jobId: result.jobId }, 202);
    }
    if (action === 'read') {
      const turns = bot ? result.turns : result.turns?.map(visitorTurn);
      return json({ ...result, turns, handoffSuggested: !!result.handoffEnabled && !!result.handoffSuggested });
    }
    return json(result, action === 'start' ? 201 : 200);
  }

  async function handle(request: Request, path: string): Promise<Response> {
    try {
      const method = request.method;
      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      if (!token) throw new HttpError(401, 'unauthorized');
      if ((path === '/internal/reference-page' || path === '/internal/reference-crawl') && method === 'POST' && readReferencePage) {
        const data = await readJson(request);
        const signal = researchSignal(request, data.deadline, 36000);
        const url = await rpc<string | null>('cs_reference_page_url', {
          job: requiredId(data.job), token: requiredId(token), site: requiredId(data.site),
        }, { signal });
        signal.throwIfAborted();
        if (!url) throw new HttpError(404, 'not_found');
        try {
          if (path === '/internal/reference-crawl') {
            // Terms rank passages and links locally. The registered site only receives the page request.
            const terms = Array.isArray(data.terms) ? data.terms.filter((s): s is string =>
              typeof s === 'string' && s.length > 0 && s.length <= 32).slice(0, 16) : [];
            return json(await crawlSite(url, terms, readReferencePage, signal));
          }
          return json(await readReferencePage(url, { signal }));
        }
        catch { throw new HttpError(422, 'reference_page_unavailable'); }
      }
      if (path === '/internal/search-pages' && method === 'POST' && readReferencePage) {
        if (!researchKey || request.headers.get('apikey') !== researchKey) throw new HttpError(403, 'forbidden');
        const data = await readJson(request);
        const signal = researchSignal(request, data.deadline, 12000);
        const active = await rpc<string[] | null>('cs_web_search_context', {
          job: requiredId(data.job), token: requiredId(token),
        }, { signal });
        signal.throwIfAborted();
        if (!active) throw new HttpError(404, 'not_found');
        if (!Array.isArray(data.urls) || data.urls.length > 8) throw new HttpError(400, 'invalid_search_sources');
        const citedUrls = data.citedUrls ?? [];
        if (!Array.isArray(citedUrls) || citedUrls.length > 8 || !citedUrls.every(url => typeof url === 'string'))
          throw new HttpError(400, 'invalid_search_sources');
        return json(await readSearchPages(data.urls, readReferencePage, checkSearchAddress, citedUrls, signal, data.readCitedBodies === true));
      }
      const chat = /^\/(?:chat|admin\/bots\/([^/]+)\/test-chat)\/conversations(?:\/([^/]+)(?:\/(messages|close|handoffs|activity))?)?$/.exec(path);
      if (chat) return await chatResponse(request, token, chat);
      const reference = /^\/admin\/bots\/([^/]+)\/reference-sites(?:\/([^/]+)\/remove)?$/.exec(path);
      if (reference) {
        const actor = await verifyAdmin(token);
        const bot = requiredId(reference[1]);
        try {
          if (method === 'GET' && !reference[2]) {
            return json(await adminRead(token, actor)('cs_admin_reference_sites', { bot }));
          }
          if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
          const data = await readJson(request);
          if (reference[2]) {
            const removed = await rpc<boolean>('cs_remove_reference_site', { actor, bot, site: requiredId(reference[2]) });
            return json({ removed });
          }
          const added = await rpc<boolean>('cs_add_reference_site', { actor, bot, site_url: referenceUrl(data.url) });
          return json({ added }, added ? 201 : 200);
        } catch (error) {
          if (error instanceof HttpError && error.status === 404 && error.message === 'not_found') {
            throw new HttpError(404, 'reference_bot_unavailable');
          }
          throw error;
        }
      }
      const handoffSettings = /^\/admin\/bots\/([^/]+)\/handoff-settings$/.exec(path);
      if (handoffSettings) {
        const actor = await verifyAdmin(token), bot = requiredId(handoffSettings[1]);
        if (method === 'GET') return json(await adminRead(token, actor)('cs_handoff_settings', { bot }));
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
        const data = await readJson(request);
        return json(await rpc('cs_save_handoff_settings', { actor, bot,
          expected_version: settingsInteger(data.expectedVersion, 1), email: emailAddress(data.email, true),
          days: settingsInteger(data.days, 1) }));
      }
      const handoffs = /^\/admin\/bots\/([^/]+)\/handoffs(?:\/([^/]+)(\/(?:handled|retry-mail|reconcile-mail))?)?$/.exec(path);
      if (handoffs) {
        const actor = await verifyAdmin(token), bot = requiredId(handoffs[1]);
        if (handoffs[3]) {
          if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
          if (handoffs[3] === '/reconcile-mail') {
            const body = await readJson(request);
            if ((body.outcome !== 'accepted' && body.outcome !== 'not_accepted') || typeof body.evidence !== 'string')
              throw new HttpError(400, 'invalid_mail_review');
            await rpc('cs_reconcile_handoff_mail', { actor, bot, handoff: requiredId(handoffs[2]), attempt: requiredId(body.attemptId),
              outcome: body.outcome, evidence: body.evidence.trim() });
            return json({ recorded: true });
          }
          if (handoffs[3] === '/retry-mail') {
            const body = await readJson(request);
            const attemptId = await rpc<string>('cs_retry_handoff_mail', {
              actor, bot, handoff: requiredId(handoffs[2]), failed_attempt: requiredId(body.failedAttemptId),
            });
            await scheduleMail(attemptId);
            return json({ attemptId }, 202);
          }
          return json(await rpc('cs_mark_handoff_handled', { actor, bot, handoff: requiredId(handoffs[2]) }));
        }
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
        const read = adminRead(token, actor);
        if (handoffs[2]) return json(await read('cs_admin_handoff', { bot, handoff: requiredId(handoffs[2]) }));
        const params = new URL(request.url).searchParams;
        const state = params.get('state') ?? 'pending';
        if (state !== 'pending' && state !== 'handled') throw new HttpError(400, 'invalid_handoff_state');
        const before = params.get('before');
        if (before !== null && !/^[1-9]\d{0,17}$/.test(before)) throw new HttpError(400, 'invalid_cursor');
        return json(await read('cs_admin_handoffs', { bot, before_seq: before, handled: state === 'handled' }));
      }
      const settings = /^\/admin\/bots\/([^/]+)\/chat-settings$/.exec(path);
      if (settings) {
        const actor = await verifyAdmin(token);
        const bot = requiredId(settings[1]);
        if (method === 'GET')
          return json(await adminRead(token, actor)('cs_admin_chat_settings', { bot }));
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
        const data = await readJson(request);
        if (data.answerModel !== undefined && !isAnswerModelSetting(data.answerModel))
          throw new HttpError(400, 'invalid_answer_model');
        const solRetry = data.solRetryEnabled;
        if (solRetry !== undefined && typeof solRetry !== 'boolean')
          throw new HttpError(400, 'invalid_chat_settings');
        const retryModel = data.retryModel;
        if (retryModel !== undefined && !isRetryModelSetting(retryModel))
          throw new HttpError(400, 'invalid_retry_model');
        const timeout = data.answerTimeoutSeconds;
        if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 10 || timeout > 300))
          throw new HttpError(400, 'invalid_answer_timeout');
        const { displayLanguage, answerLanguage, mailLanguage } = data;
        if ((displayLanguage !== undefined && !isLanguageSetting(displayLanguage)) ||
            (answerLanguage !== undefined && !isLanguageSetting(answerLanguage)) ||
            (mailLanguage !== undefined && !isLanguage(mailLanguage)))
          throw new HttpError(400, 'invalid_language');
        if (data.idleMinutes === undefined && data.retentionMinutes === undefined && data.answerModel === undefined
          && timeout === undefined && solRetry === undefined && retryModel === undefined
          && displayLanguage === undefined && answerLanguage === undefined && mailLanguage === undefined)
          throw new HttpError(400, 'invalid_chat_settings');
        return json(await rpc('cs_update_chat_settings', {
          actor, bot, expected_version: settingsInteger(data.expectedVersion, 1),
          ...(timeout === undefined ? {} : { timeout_seconds: timeout }),
          ...(data.answerModel === undefined ? {} : { answer_model: data.answerModel }),
          ...(solRetry === undefined ? {} : { sol_retry_enabled: solRetry }),
          ...(retryModel === undefined ? {} : { retry_model: retryModel }),
          ...(displayLanguage === undefined ? {} : { display_language: displayLanguage }),
          ...(answerLanguage === undefined ? {} : { answer_language: answerLanguage }),
          ...(mailLanguage === undefined ? {} : { mail_language: mailLanguage }),
          idle_minutes: data.idleMinutes === undefined ? null : settingsInteger(data.idleMinutes, 1),
          retention_minutes: data.retentionMinutes === undefined ? null : settingsInteger(data.retentionMinutes, 0),
        }));
      }
      const conversations = /^\/admin\/bots\/([^/]+)\/conversations(?:\/([^/]+))?$/.exec(path);
      if (conversations && (method === 'GET' || (method === 'POST' && conversations[2] === 'search'))) {
        const read = adminRead(token, await verifyAdmin(token));
        const bot = requiredId(conversations[1]);
        if (method === 'GET' && conversations[2]) {
          return json(await read('cs_admin_conversation', { bot, conversation: requiredId(conversations[2]) }));
        }
        const filters = method === 'POST' ? await readJson(request) : {};
        const keyword = filters.keyword ?? '';
        const state = filters.state ?? 'all';
        if (typeof keyword !== 'string' || keyword.length > 120 || typeof state !== 'string' ||
            !['all','waiting','answered','failed'].includes(state)) {
          throw new HttpError(400, 'invalid_conversation_filter');
        }
        const before = new URL(request.url).searchParams.get('before');
        const cursor = before?.match(/^(\d{1,12}(?:\.\d{1,6})?),([^,]+)$/);
        if (before !== null && !cursor) throw new HttpError(400, 'invalid_cursor');
        return json(await read('cs_admin_conversations', {
          bot, before_time: cursor?.[1] ?? null, before_id: cursor ? requiredId(cursor[2]) : null,
          keyword: keyword.trim(), state_filter: state,
        }));
      }
      if (path.startsWith('/admin/') && method === 'GET') {
        const actor = await verifyAdmin(token);
        const read = adminRead(token, actor);
        if (path === '/admin/bots') {
          return json({ bots: await read('cs_admin_bots', {}), canCreate: creators.has(actor) });
        }
        const sites = /^\/admin\/bots\/([^/]+)\/installations$/.exec(path);
        if (sites) return json(await read('cs_admin_installations', { bot: requiredId(sites[1]) }));
        const summary = new URL(request.url).searchParams.get('view') === 'summary';
        const citation = /^\/admin\/bots\/([^/]+)\/documents\/([^/]+)\/versions\/([^/]+)\/sections\/([^/]+)$/.exec(path);
        if (citation) {
          const [, bot, document, revision, section] = citation;
          if (!/^[1-9]\d{0,9}$/.test(revision) || Number(revision) > 2147483647)
            throw new HttpError(400, 'invalid_version');
          return json(await read('cs_admin_source_section', {
            bot: requiredId(bot), document: requiredId(document), version: Number(revision), section: requiredId(section),
          }));
        }
        const imports = /^\/admin\/bots\/([^/]+)\/imports(?:\/([^/]+))?$/.exec(path);
        if (imports)
          return json(
            await read('cs_admin_imports', {
              bot: requiredId(imports[1]),
              job: imports[2] ? requiredId(imports[2]) : null,
              ...(imports[2] && summary && { include_file_content: false }),
            }),
          );
        const match = /^\/admin\/bots\/([^/]+)\/documents(?:\/([^/]+))?$/.exec(path);
        if (match) {
          return json(
            await read('cs_admin_documents', {
              bot: requiredId(match[1]),
              document: match[2] ? requiredId(match[2]) : null,
              ...(match[2] && summary && { include_file_content: false }),
            }),
          );
        }
      }
      if (path.startsWith('/admin/') && method === 'POST') {
        const actor = await verifyAdmin(token);
        const direct = /^\/admin\/bots\/([^/]+)\/documents\/direct$/.exec(path);
        // JSON escapes can take six bytes per source byte. Check the decoded body below.
        const data = await readJson(request, direct ? 6 * textFormat.maxBytes + 4096 : undefined);
        if (path === '/admin/bots') {
          if (!creators.has(actor)) throw new HttpError(403, 'creation_forbidden');
          return json(
            { botId: await rpc('cs_create_bot', { actor, bot_name: field(data.name, 100) }) },
            201,
          );
        }
        const imports =
          /^\/admin\/bots\/([^/]+)\/imports(?:\/([^/]+)\/(upload|original|ingest|publish|withdraw))?$/.exec(path);
        if (imports) {
          if (!imports[2]) {
            requiredId(data.requestId);
            if (data.documentId != null) requiredId(data.documentId);
          }
          const result = await changeImport({
            actor,
            bot: requiredId(imports[1]),
            job: imports[2] ? requiredId(imports[2]) : undefined,
            action: imports[3],
            data,
            rpc,
            read: adminRead(token, actor),
            storage,
            dispatch: dispatchImport,
          });
          return json(result, imports[3] === 'ingest' ? 202 : 200);
        }
        const documentAction = /^\/admin\/bots\/([^/]+)\/documents\/([^/]+)\/(stop|republish|delete)$/.exec(path);
        if (documentAction) {
          if (!Number.isSafeInteger(data.expectedVersion) || Number(data.expectedVersion) < 1) {
            throw new HttpError(400, 'invalid_version');
          }
          const args = {
            actor,
            bot: requiredId(documentAction[1]),
            document: requiredId(documentAction[2]),
          };
          if (documentAction[3] === 'delete') {
            if (data.confirmed !== true || typeof data.wasPublished !== 'boolean')
              throw new HttpError(400, 'confirmation_required');
            await rpc('cs_delete_document', {
              ...args,
              expected_version: data.expectedVersion,
              was_published: data.wasPublished,
            });
            return json({ deleted: true });
          }
          const publish = documentAction[3] === 'republish';
          return json(await rpc('cs_set_document_publication', {
            ...args, expected_revision: data.expectedVersion, publish,
            expected_stop_id: !publish && data.expectedStopId == null ? null : requiredId(data.expectedStopId),
          }));
        }
        const site = /^\/admin\/bots\/([^/]+)\/installations(?:\/([^/]+)\/(rotate|revoke))?$/.exec(path);
        if (site) {
          const bot = requiredId(site[1]);
          const key = site[3] === 'revoke' ? null : hex(crypto.getRandomValues(new Uint8Array(32)));
          const digest = key && (await hashKey(key));
          if (!site[2]) {
            const id = data.requestId === undefined ? crypto.randomUUID() : requiredId(data.requestId);
            const created = await rpc<boolean>('cs_register_installation', {
              actor,
              bot,
              installation: id,
              site_origin: installationOrigin(data.origin),
              key_digest: digest,
            });
            return json({ installationId: id, key: created ? key : null }, created ? 201 : 200);
          }
          if (!Number.isSafeInteger(data.expectedVersion) || Number(data.expectedVersion) < 1)
            throw new HttpError(400, 'invalid_version');
          const id = requiredId(site[2]);
          await rpc('cs_change_installation_key', {
            actor,
            bot,
            installation: id,
            expected_version: data.expectedVersion,
            key_digest: digest,
          });
          return json(key ? { installationId: id, key } : { revoked: true });
        }
        if (direct) {
          const bot = requiredId(direct[1]);
          const document = data.documentId == null ? null : requiredId(data.documentId);
          const revision = document ? data.expectedVersion : 0;
          if (
            data.publish !== true ||
            typeof revision !== 'number' ||
            !Number.isSafeInteger(revision) ||
            revision < (document ? 1 : 0)
          ) {
            throw new HttpError(400, 'publication_confirmation_required');
          }
          const body = data.text;
          if (typeof body !== 'string' || !body.trim() || !body.isWellFormed() ||
              // oxlint-disable-next-line no-control-regex -- Document text permits tabs and line endings among ASCII controls.
              /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(body))
            throw new HttpError(400, 'invalid_document_text');
          if (new TextEncoder().encode(body).length > textFormat.maxBytes)
            throw new HttpError(413, 'document_text_too_large');
          const title = field(data.title, 120);
          try {
            return json(await rpc('cs_publish_direct', {
              actor, bot, document, expected_revision: revision, title, body,
              chunks: textSections(body, true), resume: !!document && data.resume === true,
            }), 201);
          } catch (error) {
            if (error instanceof InvalidOriginal) throw new HttpError(400, error.message);
            throw error;
          }
        }
      }
      throw new HttpError(404, 'not_found');
    } catch (error) {
      return error instanceof HttpError
        ? json({ error: error.message }, error.status)
        : json({ error: 'service_unavailable' }, 503);
    }
  }
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.replace(/^\/(?:functions\/v1\/)?api(?=\/)/, '');
    const from = request.headers.get('origin');
    if (!from || !path.startsWith('/admin/')) return handle(request, path);
    if (from !== adminOrigin) return json({ error: 'invalid_origin' }, 403);
    const response =
      request.method === 'OPTIONS'
        ? new Response(null, {
            status: 204,
            headers: {
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
              'Access-Control-Allow-Headers': 'Authorization, Content-Type, apikey',
            },
          })
        : await handle(request, path);
    response.headers.set('Access-Control-Allow-Origin', from);
    response.headers.set('Vary', 'Origin');
    return response;
  };
}
