import { PGlite } from '@electric-sql/pglite';
import { readdir, readFile } from 'node:fs/promises';
import { HttpError, type Rpc } from '../../supabase/functions/_shared/db.ts';

export async function localDatabase(lastMigration?: string) {
  const db = new PGlite();
  await db.exec(
    `create role anon; create role authenticated; create role service_role;
    create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    create schema auth; create table auth.users(id uuid primary key);
    grant usage on schema auth to authenticated;
    create function auth.uid() returns uuid language sql stable as
    $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;`,
  );
  const migrations = new URL('../../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql') && (!lastMigration || name <= lastMigration)).sort()) {
    await db.exec(await readFile(new URL(file, migrations), 'utf8'));
  }
  async function call<T>(conn: Pick<PGlite, 'query'>, name: string, args: Record<string, unknown>) {
    if (!/^cs_[a-z_]+$/.test(name) || Object.keys(args).some((k) => !/^[a-z_]+$/.test(k)))
      throw new Error('invalid_function');
    const fields = Object.keys(args).map((k, i) => k + ' => $' + (i + 1));
    const values = Object.entries(args).map(([k, v]) =>
      (k === 'route' || k === 'chunks' || k === 'preview' || k === 'metrics') && v != null ? JSON.stringify(v) : v,
    );
    try {
      const result = await conn.query<{ value: T }>(
        'select public.' + name + '(' + fields.join(',') + ') as value',
        values,
      );
      return name === 'cs_maintenance'
        ? (result.rows.map((row) => row.value) as T)
        : result.rows[0].value;
    } catch (error) {
      const e = error as { code?: string; message: string };
      if (e.code?.startsWith('PT')) throw new HttpError(Number(e.code.slice(2)), e.message);
      throw error;
    }
  }
  const rpc: Rpc = (name, args) => call(db, name, args);
  const adminRead =
    (_token: string, actor: string): Rpc =>
    (name, args) =>
      db.transaction(async (tx) => {
        await tx.exec('set local role authenticated');
        await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [actor]);
        return call(tx, name, args);
      });
  return { db, rpc, adminRead, lastMigration };
}
