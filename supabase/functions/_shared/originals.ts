import { requestSignal, type RequestBudget } from './deadline.ts';
import { HttpError, type DbEnv } from './db.ts';

import { wordFormat } from './file-formats.ts';
export interface Originals {
  uploadUrl(key: string): Promise<string>;
  downloadUrl(key: string, filename: string): Promise<string>;
  size(key: string): Promise<number>;
  read(key: string, maxBytes?: number, budget?: RequestBudget): Promise<Uint8Array>;
  remove(keys: string[]): Promise<void>;
}
export function originalKey(bot: string, job: string) {
  return bot + '/' + job + '/original';
}

export async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!body) throw new HttpError(400, 'empty_file');
  const reader = body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new HttpError(413, 'file_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let pos = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, pos);
    pos += chunk.length;
  }
  return bytes;
}

export function originals(env: DbEnv): Originals {
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/storage/v1';
  async function call(path: string, key: string, post?: object, method = post ? 'POST' : 'GET', budget?: RequestBudget) {
    const signal = requestSignal(15000, budget?.deadline, budget?.signal);
    const res = await fetch(base + '/object/' + path + 'cs-text-originals' + (key ? '/' + key : ''), {
      method,
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY,
        'content-type': 'application/json',
      },
      body: post ? JSON.stringify(post) : undefined,
      signal,
      redirect: 'manual',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      signal.throwIfAborted();
      if (res.status === 404 || String(err.statusCode) === '404')
        throw new HttpError(404, 'original_not_found');
      throw new HttpError(503, 'storage_unavailable');
    }
    return res;
  }
  return {
    async remove(keys) {
      if (keys.length) await call('', '', { prefixes: keys }, 'DELETE');
    },
    async uploadUrl(key) {
      const data = await (await call('upload/sign/', key, {})).json();
      return base + data.url;
    },
    async downloadUrl(key, filename) {
      const data = await (await call('sign/', key, { expiresIn: 60 })).json();
      return base + data.signedURL + '&download=' + encodeURIComponent(filename);
    },
    async size(key) {
      const data = await (await call('info/', key)).json();
      return Number(data.metadata?.size ?? data.size);
    },
    async read(key, maxBytes = wordFormat.maxBytes, budget) {
      return readBounded((await call('', key, undefined, 'GET', budget)).body, maxBytes);
    },
  };
}
