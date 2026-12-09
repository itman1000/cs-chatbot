import {
  textFormat,
  wordFormat,
  excelFormat,
  pdfFormat,
  imageFormats,
} from '../supabase/functions/_shared/file-formats.ts';
import { HttpError } from '../supabase/functions/_shared/db.ts';
import { readBounded } from '../supabase/functions/_shared/originals.ts';

// The demo is loopback-only. Each opaque capability grants one operation on one original.
export function localOriginals(origin: string) {
  const files = new Map<string, Uint8Array>();
  const tickets = new Map<
    string,
    { key: string; method: 'GET' | 'PUT'; until: number; filename?: string }
  >();
  function sign(key: string, method: 'GET' | 'PUT', filename?: string) {
    for (const [id, t] of tickets) if (t.until <= Date.now()) tickets.delete(id);
    const token = crypto.randomUUID();
    tickets.set(token, {
      key,
      method,
      filename,
      until: Date.now() + (method === 'GET' ? 60000 : 7200000),
    });
    return origin + '/demo-files/' + token;
  }
  function find(key: string) {
    const bytes = files.get(key);
    if (!bytes) throw new HttpError(404, 'original_not_found');
    return bytes;
  }
  return {
    async remove(keys: string[]) {
      const removed = new Set(keys);
      for (const key of removed) files.delete(key);
      for (const [id, ticket] of tickets) if (removed.has(ticket.key)) tickets.delete(id);
    },
    async uploadUrl(key: string) {
      return sign(key, 'PUT');
    },
    async downloadUrl(key: string, filename: string) {
      find(key);
      return sign(key, 'GET', filename);
    },
    async size(key: string) {
      return find(key).length;
    },
    async read(key: string) {
      return find(key);
    },
    async handle(request: Request) {
      const token = new URL(request.url).pathname.slice('/demo-files/'.length),
        t = tickets.get(token);
      if (!t || t.until <= Date.now() || t.method !== request.method)
        return new Response(null, { status: 403 });
      if (t.method === 'PUT') {
        const mime = request.headers.get('content-type')?.split(';')[0];
        const format = [
          textFormat,
          wordFormat,
          excelFormat,
          pdfFormat,
          ...Object.values(imageFormats),
        ].find((f) => f.mime === mime);
        if (!format) return new Response(null, { status: 415 });
        const bytes = await readBounded(request.body, format.maxBytes);
        if (!tickets.has(token)) return new Response(null, { status: 403 });
        if (files.has(t.key)) return new Response(null, { status: 409 });
        files.set(t.key, bytes);
        return new Response(null, { status: 201 });
      }
      return new Response(new Uint8Array(find(t.key)), {
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition':
            "attachment; filename*=UTF-8''" +
            encodeURIComponent(t.filename ?? 'original.txt').replace(/'/g, '%27'),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    },
  };
}
