import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { getBareApiRouteDeprecationHeaders, mountNextStyleApiRoutes } from '../src/routes/nextApiRouter.ts';

test('deprecation is a stable RFC 9745 structured date, independent of Sunset', () => {
  const headers = getBareApiRouteDeprecationHeaders('/api/documents', '2027-01-01');
  assert.equal(headers.Deprecation, '@1777889945');
  assert.match(headers.Deprecation!, /^@-?\d+$/);
  assert.equal(new Date(Number(headers.Deprecation!.slice(1)) * 1000).toISOString(), '2026-05-04T10:19:05.000Z');
  assert.equal(headers.Sunset, 'Fri, 01 Jan 2027 00:00:00 GMT');
  assert.equal(headers.Link, '</api/documents>; rel="canonical"');
});

test('invalid or earlier Sunset never publishes an invalid or contradictory date', () => {
  for (const sunset of ['not-a-date', '', '2026-05-01']) {
    const headers = getBareApiRouteDeprecationHeaders('/api/documents', sunset);
    assert.equal(headers.Deprecation, '@1777889945');
    assert.equal(headers.Sunset, undefined);
  }
});

test('HTTP aliases preserve canonical status, JSON, params, methods and HEAD', async t => {
  const apiDir = await mkdtemp(path.join(tmpdir(), 'agora-router-'));
  t.after(() => rm(apiDir, { recursive: true, force: true }));
  await mkdir(path.join(apiDir, 'items', '[id]'), { recursive: true });
  await writeFile(path.join(apiDir, 'items', '[id]', 'route.ts'), `
    export async function GET(request, { params }) {
      return Response.json({ id: (await params).id }, { status: 202, headers: { 'x-contract': 'kept' } });
    }
    export async function POST(request) {
      return Response.json(await request.json(), { status: 201 });
    }
  `);
  await mkdir(path.join(apiDir, 'retired'));
  await writeFile(path.join(apiDir, 'retired', 'route.ts'), `
    export function GET() {
      return Response.json({ error: 'Gone' }, { status: 410 });
    }
  `);
  const app = express();
  await mountNextStyleApiRoutes(app, apiDir);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  const canonical = await fetch(base + '/api/items/example');
  const bare = await fetch(base + '/items/example');
  assert.equal(canonical.status, 202);
  assert.equal(bare.status, canonical.status);
  assert.deepEqual(await bare.json(), await canonical.json());
  assert.equal(bare.headers.get('x-contract'), 'kept');
  assert.equal(canonical.headers.get('deprecation'), null);
  assert.equal(bare.headers.get('deprecation'), '@1777889945');
  assert.equal(bare.headers.get('link'), '</api/items/:id>; rel="canonical"');
  const head = await fetch(base + '/items/example', { method: 'HEAD' });
  assert.equal(head.status, 202);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('deprecation'), '@1777889945');
  for (const prefix of ['/api', '']) {
    const created = await fetch(base + prefix + '/items/example', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 7 })
    });
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { value: 7 });
    const retired = await fetch(base + prefix + '/retired');
    assert.equal(retired.status, 410);
    assert.deepEqual(await retired.json(), { error: 'Gone' });
    assert.equal(retired.headers.get('deprecation'), prefix ? null : '@1777889945');
  }
});
