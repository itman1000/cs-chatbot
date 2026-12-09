import mailWorker from '../workers/mail/index.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/answer/index.ts';
import { gemini } from '../workers/answer/gemini.ts';
import { ModelRequestError } from '../workers/answer/workbooks.ts';

test('Geminiの入力超過・認証失敗・混雑を区別し、途中で切れた回答は確定しない', async t => {
  const generate = gemini('test', { read: async () => assert.fail('原本なし') });
  const ask = () => generate('gemini-4-hydrogen', { bot: 'bot', sources: [], history: [], question: '受付時間は？' }, () => {});
  let response: Response;
  t.mock.method(globalThis, 'fetch', async () => response);
  for (const [status, message, reason, retryable] of [
    [400, 'The input token count exceeds the maximum number of tokens allowed', 'context_length_exceeded', false],
    [403, 'Permission denied', 'google_http_403', false],
    [429, 'Quota exceeded', 'google_http_429', true],
  ] as const) {
    response = Response.json({ error: { message } }, { status });
    await assert.rejects(ask, error => error instanceof ModelRequestError && error.message === reason && error.retryable === retryable);
  }
  response = Response.json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"kind":' }] } }] });
  await assert.rejects(ask, /output_token_limit/);
});

test('Workerは未送信IDをまとめて再投入し、応答確定後にだけ配信を確認する', async (t) => {
  const jobs = [crypto.randomUUID(), crypto.randomUUID()];
  const evidence = crypto.randomUUID(),
    lease = crypto.randomUUID(),
    ops: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const data = JSON.parse(String(options.body));
    if (url === 'https://api.anthropic.com/v1/messages') {
      ops.push('model');
      assert.equal(data.model, 'test-model');
      assert.ok(!JSON.stringify(data.messages).includes(lease));
      return Response.json({
        content: [
          {
            type: 'text',
            text: JSON.stringify({ kind: 'answer', text: '翌月20日です。', cited: ['S1'] }),
          },
        ],
      });
    }
    const rpc = new URL(url).pathname.split('/').pop()!;
    ops.push(rpc);
    if (rpc === 'cs_maintenance') return Response.json(jobs);
    if (rpc === 'cs_mark_dispatched') assert.deepEqual(data.jobs, jobs);
    if (rpc === 'cs_answer_wakeup') return Response.json({ ready: true, answerDeadline: new Date(Date.now() + 120000).toISOString(), delaySeconds: 15 });
    if (rpc === 'cs_claim_answer')
      return Response.json({
        token: lease,
        answerModel: 'test-model', answerProvider: 'anthropic',
        answerDeadline: new Date(Date.now() + 120000).toISOString(),
        leaseUntil: new Date(Date.now() + 15000).toISOString(),
        question: '支払期限は？',
        sources: [{ id: evidence, title: '支払方法', text: '翌月20日', version: 1 }],
      });
    if (rpc === 'cs_start_model_call') return Response.json(true);
    if (rpc === 'cs_complete') {
      assert.deepEqual(data.cited, [evidence]);
      assert.equal(data.token, lease);
    }
    return Response.json(null);
  });
  const env = {
    SUPABASE_URL: 'https://db.example',
    SUPABASE_SERVICE_ROLE_KEY: 'test',
    ANTHROPIC_API_KEY: 'test',
    HIGH_MODEL: 'new-worker-default',
    ANSWERS: {
      async sendBatch(messages: unknown[], options?: { delaySeconds: number }) {
        if (options) {
          assert.deepEqual(options, { delaySeconds: 15 });
          assert.deepEqual(messages, [{ body: { jobId: jobs[0] }, contentType: 'json' }]);
          ops.push('delayed');
          return;
        }
        ops.push('sendBatch');
        assert.deepEqual(
          messages,
          jobs.map((jobId) => ({ body: { jobId }, contentType: 'json' })),
        );
      },
    },
  };
  const message = {
    body: { jobId: jobs[0] },
    ack: () => {
      ops.push('ack');
    },
    retry: () => {
      ops.push('retry');
    },
  };
  await worker.scheduled({}, env);
  await worker.queue({ queue: 'cs-chat-answers', messages: [message] }, env);
  await worker.queue({ queue: 'cs-chat-answers-dlq', messages: [message] }, env);
  assert.deepEqual(ops, [
    'cs_maintenance',
    'sendBatch',
    'cs_mark_dispatched',
    'cs_answer_wakeup',
    'delayed',
    'cs_claim_answer',
    'cs_start_model_call',
    'model',
    'cs_finish_model_call',
    'cs_complete',
    'ack',
    'cs_dead_letter',
    'ack',
  ]);
});

test('キュー送信が失敗した場合は送信済みにせず、DB障害時の配信は再試行する', async (t) => {
  let unavailable = false;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    if (unavailable) return new Response('', { status: 503 });
    return Response.json([crypto.randomUUID()]);
  });
  const env = {
    SUPABASE_URL: 'https://db.example',
    SUPABASE_SERVICE_ROLE_KEY: 'test',
    ANTHROPIC_API_KEY: 'test',
    HIGH_MODEL: 'test',
    ANSWERS: {
      async sendBatch() {
        throw new Error('queue_offline');
      },
    },
  };
  await assert.rejects(worker.scheduled({}, env), /queue_offline/);
  unavailable = true;
  await worker.queue(
    {
      queue: 'cs-chat-answers',
      messages: [
        {
          body: { jobId: crypto.randomUUID() },
          ack: () => assert.fail(),
          retry: () => {
            calls.push('retry');
          },
        },
      ],
    },
    env,
  );
  assert.deepEqual(calls, ['/rest/v1/rpc/cs_maintenance', '/rest/v1/rpc/cs_answer_wakeup', 'retry']);
});

test('Solは質問にかかわらず同じ資料の末尾にキャッシュ境界を置き、実測の利用量と出典を保存する', async (t) => {
  const evidence = crypto.randomUUID(),
    bot = crypto.randomUUID(),
    token = crypto.randomUUID();
  const stable: string[] = [];
  const questions = ['支払いはいつ？', '同じ条件で2箱なら？'];
  let i = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body));
    if (url.endsWith('/cs_answer_wakeup')) return Response.json({ ready: true, answerDeadline: new Date(Date.now() + 120000).toISOString(), delaySeconds: 15 });
    if (url.endsWith('/cs_claim_answer'))
      return Response.json({
        token,
        answerModel: 'gpt-6.2-sol', answerProvider: 'openai',
        answerDeadline: new Date(Date.now() + 120000).toISOString(),
        leaseUntil: new Date(Date.now() + 15000).toISOString(),
        bot,
        question: questions[i],
        history: i ? [{ question: questions[0], answer: '翌月20日です。' }] : [],
        sources: [{ id: evidence, title: '支払方法', text: '翌月20日', version: 1 }],
      });
    if (url.endsWith('/cs_start_model_call')) {
      assert.equal(data.call_purpose, 'answer');
      assert.equal(data.call_model, 'gpt-6.2-sol');
      return Response.json(true);
    }
    if (url.endsWith('/cs_finish_model_call')) {
      assert.deepEqual(data.metrics, {
        input: 2000,
        output: 20,
        cached: i * 1024,
        cacheWrite: i ? 0 : 1024,
      });
      return Response.json(null);
    }
    if (url.endsWith('/v1/responses')) {
      assert.equal(data.model, 'gpt-6.2-sol');
      assert.equal(data.store, false);
      assert.equal(data.truncation, 'disabled');
      assert.equal(data.prompt_cache_key, 'cs-' + bot);
      assert.deepEqual(data.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
      assert.deepEqual(data.input[1].content[0].prompt_cache_breakpoint, { mode: 'explicit' });
      assert.match(data.input[1].content[0].text, /S1[\s\S]*翌月20日/);
      assert.ok(!JSON.stringify(data.input).includes(token));
      stable.push(JSON.stringify(data.input.slice(0, 2)));
      assert.equal(JSON.parse(data.input[2].content).question, questions[i]);
      assert.equal(JSON.parse(data.input[2].content).history.length, i);
      return Response.json({
        status: 'completed',
        usage: {
          input_tokens: 2000,
          output_tokens: 20,
          input_tokens_details: { cached_tokens: i * 1024, cache_write_tokens: i ? 0 : 1024 },
        },
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: JSON.stringify({ kind: 'research', items: [{label:'支払期限',terms:[]}],
                  findings: [{item:1,text:'翌月20日です。',evidence:[{source:'S1',quote:'翌月20日'}]}] }),
              },
            ],
          },
        ],
      });
    }
    assert.ok(url.endsWith('/cs_complete'));
    assert.deepEqual(data.cited, [evidence]);
    assert.deepEqual(data.route.models, ['gpt-6.2-sol']);
    i++;
    return Response.json(true);
  });
  const env = {
    SUPABASE_URL: 'https://db.example',
    SUPABASE_SERVICE_ROLE_KEY: 'test',
    OPENAI_API_KEY: 'test',
    LOW_MODEL: 'ignored',
    ANSWERS: { async sendBatch() {} },
  };
  for (const q of questions)
    await worker.queue(
      {
        queue: 'cs-chat-answers',
        messages: [{ body: { jobId: crypto.randomUUID() }, ack: () => {}, retry: () => assert.fail(q) }],
      },
      env,
    );
  assert.equal(i, 2);
  assert.equal(stable[0], stable[1]);
});

test('復旧の再配信を予約できなければ実行権を取らず、元のメッセージを短時間で再試行する', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    return Response.json({ ready: true, answerDeadline: new Date(Date.now() + 120000).toISOString(), delaySeconds: 3 });
  });
  const env = { SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'test',
    ANSWERS: { async sendBatch() { throw new Error('queue_offline'); } } };
  const retries: number[] = [];
  await worker.queue({ queue: 'cs-chat-answers', messages: [{ body: { jobId: crypto.randomUUID() },
    ack: () => assert.fail('復旧予約前の確認応答'), retry: ({ delaySeconds }) => retries.push(delaySeconds) }] }, env);
  assert.deepEqual(calls, ['/rest/v1/rpc/cs_answer_wakeup']);
  assert.deepEqual(retries, [1]);
});

test('実行権の更新を拒否されたワーカーは進行中のモデル通信を中断し、ジョブを失敗扱いにしない', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const name = new URL(url).pathname.split('/').pop()!;
    calls.push(name);
    if (name === 'cs_answer_wakeup') return Response.json({ ready: true, answerDeadline: new Date(Date.now() + 120000).toISOString(), delaySeconds: 3 });
    if (name === 'cs_claim_answer') return Response.json({ token: crypto.randomUUID(), bot: crypto.randomUUID(),
      answerModel: 'gpt-6.2-sol', answerProvider: 'openai',
      question: '質問', sources: [], history: [], leaseUntil: new Date(Date.now() + 900).toISOString(),
      answerDeadline: new Date(Date.now() + 10000).toISOString() });
    if (name === 'cs_start_model_call') return Response.json(true);
    if (name === 'cs_finish_model_call' || name === 'cs_renew_answer') return Response.json(null);
    assert.equal(name, 'responses');
    return new Promise<Response>((_, reject) => options.signal!.addEventListener('abort', () => {
      calls.push('abort');
      reject(options.signal!.reason);
    }, { once: true }));
  });
  const env = { SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'test', OPENAI_API_KEY: 'test',
    ANSWERS: { async sendBatch() {} } };
  await worker.queue({ queue: 'cs-chat-answers', messages: [{ body: { jobId: crypto.randomUUID() },
    ack() { calls.push('ack'); }, retry() { assert.fail(); } }] }, env);
  assert.deepEqual(calls, ['cs_answer_wakeup', 'cs_claim_answer', 'cs_start_model_call', 'responses', 'cs_renew_answer', 'abort', 'cs_finish_model_call', 'ack']);
});

test('メールWorkerはIDだけをキューに投入し、DBで結果を確定してから確認応答する', async t => {
  const job = crypto.randomUUID(), token = crypto.randomUUID(), events: string[] = [];
  let failFinish = false;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const op = new URL(input).pathname.split('/').pop()!;
    events.push(op);
    const body = JSON.parse(String(init.body));
    if (op === 'cs_mail_due') return Response.json([job]);
    if (op === 'cs_claim_mail') {
      assert.match(body.scope, /^resend:[a-f0-9]{64}$/);
      return Response.json({ token, firstSend: true, remainingMs: 5000, payload: '{"subject":"mail"}' });
    }
    if (op === 'emails') return Response.json({ id: 'reference' });
    if (op === 'cs_finish_mail') {
      assert.deepEqual(body, { job, token, outcome: 'sent', reference_id: 'reference', reason_code: null });
      if (failFinish) return Response.json({}, { status: 503 });
    }
    return Response.json(null);
  });
  const env = {
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'local', ADMIN_ORIGIN: 'https://admin.test',
    RESEND_API_KEY: 'test', MAIL_FROM: 'sender@example.test',
    MAIL: { async sendBatch(messages: unknown[]) {
      events.push('enqueue');
      assert.deepEqual(messages, [{ body: { jobId: job }, contentType: 'json' }]);
    } },
  };
  const message = { body: { jobId: job }, ack() { events.push('ack'); }, retry() { events.push('retry'); } };
  const batch = { queue: 'cs-chat-mail', messages: [message] };
  await mailWorker.scheduled({}, env);
  await mailWorker.queue(batch, env);
  failFinish = true;
  await mailWorker.queue(batch, env);
  await mailWorker.queue({ ...batch, queue: 'cs-chat-mail-dlq' }, env);
  assert.deepEqual(events, ['cs_mail_due','enqueue','cs_mail_dispatched','cs_claim_mail','emails','cs_finish_mail','ack',
    'cs_claim_mail','emails','cs_finish_mail','retry','cs_mail_dead_letter','ack']);
});
