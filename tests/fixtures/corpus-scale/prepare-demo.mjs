// Publish one generated condition to a dedicated bot in the local demo.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { textSections } from '../../../supabase/functions/_shared/text-sections.ts';
import { makeCorpus } from './corpus.mjs';
import { corpusText } from '../../../workers/answer/corpus.ts';

const [directory, bot, port = '4101'] = process.argv.slice(2);
if (!directory || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(bot ?? '') ||
    !/^\d{1,5}$/.test(port) || !process.env.DEMO_ADMIN_PASSWORD)
  throw Error('Usage: set DEMO_ADMIN_PASSWORD, then node prepare-demo.mjs DIRECTORY BOT_UUID [WIDGET_PORT]');
const origin = new URL('http://127.0.0.1:' + port).origin;
const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
const docs = await makeCorpus(manifest.lang, manifest.name, manifest.extraRows);
assert.deepEqual(manifest.documents, docs.map(({ text, ...entry }) => entry));
for (const doc of docs) assert.equal(await readFile(join(directory, 'upload', doc.filename), 'utf8'), doc.text);

// PostgreSQL orders the model input by document UUID and section position.
// New file imports use requestId as documentId. Keep UUIDs unique per bot and condition.
const scope = createHash('sha256').update([bot.toLowerCase(), manifest.lang, manifest.name, manifest.extraRows,
  ...docs.map(d => d.sha256)].join('/')).digest('hex');
function idFor(rank) {
  return rank.toString(16).padStart(8, '0') + '-' + scope.slice(0, 4) + '-4' + scope.slice(4, 7) +
    '-a' + scope.slice(7, 10) + '-' + scope.slice(10, 22);
}
let token;
async function api(path, data) {
  const res = await fetch(origin + '/api/admin/' + path, {
    method: data ? 'POST' : 'GET', redirect: 'error',
    headers: { origin, 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
    body: data && JSON.stringify(data), signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw Error(path + ' returned HTTP ' + res.status);
  return res.json();
}
({ token } = await api('session', { password: process.env.DEMO_ADMIN_PASSWORD }));
const call = (path, data) => api('bots/' + bot + '/' + path, data);
const ids = new Set(docs.map(doc => idFor(doc.rank)));
const existing = await call('documents');
const pending = await call('imports');
assert(existing.every(item => ids.has(item.id) && item.published && item.version === 1) &&
  pending.every(item => ids.has(item.id)), 'Use an empty bot or resume the same condition');

const published = new Set(existing.map(item => item.id));
for (const doc of docs) {
  const id = idFor(doc.rank);
  if (published.has(id)) continue;
  const current = await call('imports', { filename: doc.filename, title: doc.title, size: doc.bytes,
    requestId: id, expectedVersion: 0, wasPublished: false });
  if (current.status === 'uploading') {
    assert.equal(new URL(current.uploadUrl).origin, origin);
    const res = await fetch(current.uploadUrl, { method: 'PUT', redirect: 'error',
      headers: { 'content-type': 'text/plain' }, body: doc.text, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw Error(doc.key + ' upload returned HTTP ' + res.status);
  }
  if (['uploading', 'failed'].includes(current.status)) await call('imports/' + id + '/ingest', {});
}
const evidence = [];
const sources = [];
for (const doc of docs) {
  const id = idFor(doc.rank);
  if (!published.has(id)) {
    const deadline = Date.now() + 120000;
    for (;;) {
      const item = await call('imports/' + id + '?view=summary');
      if (item.status === 'published') break;
      if (item.status === 'review') {
        const result = await call('imports/' + id + '/publish', { confirmed: true });
        assert.equal(result.documentId, id);
        assert.equal(result.version, 1);
        break;
      }
      if (item.status === 'failed' || Date.now() >= deadline) throw Error(doc.key + ' ' + item.status);
      await delay(300);
    }
  }
  const detail = await call('documents/' + id);
  assert.equal(detail.filename, doc.filename);
  assert.equal(detail.title, doc.title);
  assert.equal(detail.published, true);
  assert.equal(detail.version, 1);
  const sections = textSections(doc.text);
  assert.deepEqual(detail.sections.map(({ location, text }) => ({ location, text })),
    sections.map(({ location, text }) => ({ location, text })));
  for (const [index, section] of sections.entries()) {
    sources.push({ ...section, documentId: id, title: doc.title, version: 1, id: id + '/' + (index + 1) });
  }
  evidence.push({ rank: doc.rank, documentId: id, filename: doc.filename, sha256: doc.sha256, version: 1,
    sections: sections.map(section => section.location) });
}
assert.deepEqual((await call('documents')).filter(item => item.published).map(item => item.id).sort(), [...ids]);
await writeFile(join(directory, 'published-' + bot + '.json'), JSON.stringify({ bot, lang: manifest.lang,
  name: manifest.name, extraRows: manifest.extraRows, corpusSha256: createHash('sha256').update(corpusText(sources)).digest('hex'),
  documents: evidence }, null, 2) + '\n');
console.log(manifest.name, manifest.lang, docs.length, 'published documents verified');
