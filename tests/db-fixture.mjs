import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

export const teacher = '00000000-0000-4000-8000-000000000001';
export const otherTeacher = '00000000-0000-4000-8000-000000000002';
export const outsider = '00000000-0000-4000-8000-000000000003';
export const childA = '00000000-0000-4000-8000-000000000004';
export const childB = '00000000-0000-4000-8000-000000000005';

export async function database() {
  const pg = await PGlite.create({ extensions: { pgcrypto } });
  await pg.exec(
    'create role anon; create role authenticated; create schema auth; create table auth.users (id uuid primary key);' +
    'create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting(' +
    "'request.jwt.claims',true),''),'{}')::jsonb $$;" +
    "create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid $$;" +
    'grant usage on schema auth to anon, authenticated; create publication supabase_realtime;'
  );
  const migrations = new URL('../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    await pg.exec(await readFile(new URL(file, migrations), 'utf8'));
  }
  for (const id of [teacher, otherTeacher, outsider, childA, childB]) await pg.query('insert into auth.users values ($1)', [id]);
  await pg.query('insert into manitto_private.teachers values ($1),($2)', [teacher, otherTeacher]);

  async function as(id, isAnonymous, statement, values = []) {
    return pg.transaction(async tx => {
      await tx.exec(id ? 'set local role authenticated' : 'set local role anon');
      await tx.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify(id ? { sub: id, is_anonymous: isAnonymous } : {})]);
      return tx.query(statement, values);
    });
  }

  async function rpc(id, isAnonymous, name, values = []) {
    if (!/^[a-z_]+$/.test(name)) throw new Error('Invalid test function name');
    const sql = 'select public.manitto_' + name + '(' + values.map((_, i) => '$' + (i + 1)).join(',') + ') as value';
    return (await as(id, isAnonymous, sql, values)).rows[0].value;
  }

  return { pg, as, rpc };
}

export function activity(name = '가상 학급') {
  const students = ['모형가', '모형나', '모형다'].map((name, index) => ({ id: randomUUID(), name, no: index + 1 }));
  const pairs = Object.fromEntries(students.map((s, i) => [s.id, students[(i + 1) % students.length].id]));
  return { name, students, pairs };
}
