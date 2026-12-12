// Preload in a local demo to compare the actual Responses API material with the published corpus.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';

const trace = process.env.CORPUS_TRACE;
if (!trace) throw Error('Set CORPUS_TRACE to the path of the test input log');
const sha = text => createHash('sha256').update(text).digest('hex');
const originalFetch = globalThis.fetch;
globalThis.fetch = function (resource, init) {
  if (String(resource) === 'https://api.openai.com/v1/responses' && typeof init?.body === 'string') {
    const body = JSON.parse(init.body);
    const material = body.input?.[1]?.content?.[0];
    if (body.prompt_cache_key?.startsWith('cs-') && material?.type === 'input_text' &&
        typeof material.text === 'string' && typeof body.input?.[2]?.content === 'string') {
      const { question } = JSON.parse(body.input[2].content);
      if (typeof question === 'string') {
        const record = { time: new Date().toISOString(), bot: body.prompt_cache_key.slice(3), model: body.model,
          questionSha256: sha(question), corpusSha256: sha(material.text),
          corpusBytes: Buffer.byteLength(material.text), truncation: body.truncation };
        appendFileSync(trace, JSON.stringify(record) + '\n', { mode: 0o600 });
      }
    }
  }
  return originalFetch(resource, init);
};
