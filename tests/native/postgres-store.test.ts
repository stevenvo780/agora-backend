import test from 'node:test';
import assert from 'node:assert/strict';
import { FieldValue, FieldPath, Timestamp } from 'firebase-admin/firestore';
import { PgDocumentStore } from '../../src/lib/postgres-store';

const isolated = process.env.AGORA_NATIVE_TEST === 'true'
  && new URL(process.env.AGORA_POSTGRES_URL ?? 'postgres://localhost/none').pathname === '/agora_native_test';

test('VPS document store against isolated real PostgreSQL with verified TLS', { skip: !isolated }, async t => {
  const db = new PgDocumentStore();
  await db.pool.query('DELETE FROM agora_native.documents');
  try {
    await t.test('CRUD, missing documents, nested maps and exact nanosecond timestamps', async () => {
      const ref = db.collection('items').doc('a');
      assert.equal((await ref.get()).exists, false);
      const ts = new Timestamp(1760000000, 123456789);
      await ref.create({ name: 'a', time: ts, nested: { a: 1, b: 2 }, counter: 0 });
      await assert.rejects(ref.create({}), { code: 6 });
      await ref.set({ nested: { a: 3 } }, { merge: true });
      assert.deepEqual((await ref.get()).get('nested'), { a: 3, b: 2 });
      assert.equal(((await ref.get()).get('time') as Timestamp).nanoseconds, ts.nanoseconds);
      await ref.update({ 'nested.b': FieldValue.delete(), counter: FieldValue.increment(2), touched: FieldValue.serverTimestamp() });
      assert.deepEqual((await ref.get()).get('nested'), { a: 3 });
      assert.equal((await ref.get()).get('counter'), 2);
      assert.ok((await ref.get()).get('touched') instanceof Timestamp);
      await ref.update({ binaryText: 'a\0b', unicode: '🙂' });
      assert.equal((await ref.get()).get('binaryText'), 'a\0b');
      assert.equal((await ref.get()).get('unicode'), '🙂');
      await assert.rejects(db.doc('items/missing').update({ value: 1 }), { code: 5 });
    });
    await t.test('field paths, map union equality and prototype-safe fields', async () => {
      const ref = db.doc('items/keys');
      await ref.set(JSON.parse('{"constructor":null,"__proto__":{"owned":true},"memories":{"a.b":1},"list":[{"x":1,"y":2}]}'));
      assert.equal(({} as Record<string, unknown>).owned, undefined);
      await ref.update(new FieldPath('memories', 'a.b'), FieldValue.delete());
      await ref.update({ list: FieldValue.arrayUnion({ y: 2, x: 1 }) });
      assert.deepEqual((await ref.get()).get('memories'), {});
      assert.equal(((await ref.get()).get('list') as unknown[]).length, 1);
      await ref.update({ list: FieldValue.arrayRemove({ y: 2, x: 1 }) });
      assert.deepEqual((await ref.get()).get('list'), []);
    });
    await t.test('query filtering, ordering, membership and selection', async () => {
      const batch = db.batch();
      for (let i = 0; i < 5; i++) batch.set(db.doc('ordered/' + i), { n: i, nested: { v: i }, tags: ['x', String(i)] });
      await batch.commit();
      assert.deepEqual((await db.collection('ordered').where('n', '>=', 2).orderBy('n', 'desc').limit(2).get()).docs.map(d => d.id), ['4', '3']);
      assert.equal((await db.collection('ordered').where('tags', 'array-contains', 'x').count().get()).data().count, 5);
      assert.equal((await db.collection('ordered').where('n', 'in', [1, 3]).get()).size, 2);
      assert.equal((await db.collection('ordered').where('n', 'not-in', [1, 3]).get()).size, 3);
      assert.equal((await db.collection('ordered').where('tags', 'array-contains-any', ['1', '4']).get()).size, 2);
      assert.deepEqual((await db.collection('ordered').where('n', '==', 2).select('nested.v').get()).docs[0].data(), { nested: { v: 2 } });
    });
    await t.test('snapshot and explicit cursors preserve timestamp ties without rounding', async () => {
      const batch = db.batch();
      for (const id of ['a', 'b', 'c']) batch.set(db.doc('pages/' + id), { time: new Timestamp(1760000000, 123456789) });
      await batch.commit();
      const query = db.collection('pages').orderBy('time').orderBy('__name__');
      const first = await query.limit(1).get();
      assert.deepEqual((await query.startAfter(first.docs[0]).get()).docs.map(d => d.id), ['b', 'c']);
      assert.deepEqual((await query.startAfter(first.docs[0].get('time'), 'a').get()).docs.map(d => d.id), ['b', 'c']);
      assert.deepEqual((await query.endAt(first.docs[0]).get()).docs.map(d => d.id), ['a']);
      assert.deepEqual((await query.limitToLast(2).get()).docs.map(d => d.id), ['b', 'c']);
      assert.deepEqual((await db.collection('pages').orderBy('__name__', 'desc').startAfter('c').get()).docs.map(d => d.id), ['b', 'a']);
    });
    await t.test('collection groups, parents and batched lookups', async () => {
      await db.doc('parents/a/children/x').set({ name: 'x' });
      await db.doc('parents/b/children/y').set({ name: 'y' });
      const group = await db.collectionGroup('children').get();
      assert.equal(group.size, 2);
      assert.equal(group.docs[0].ref.parent.parent?.id, 'a');
      assert.equal((await db.getAll(db.doc('parents/a/children/x'), db.doc('parents/a/children/absent')))[1].exists, false);
    });
    await t.test('atomic rollback and concurrent increments without lost updates', async () => {
      const ref = db.doc('atomic/counter');
      await ref.set({ count: 0 });
      const failing = db.batch().update(ref, { count: 99 }).update(db.doc('atomic/absent'), { value: 1 });
      await assert.rejects(failing.commit(), { code: 5 });
      assert.equal((await ref.get()).get('count'), 0);
      await Promise.all(Array.from({ length: 20 }, () => ref.update({ count: FieldValue.increment(1) })));
      assert.equal((await ref.get()).get('count'), 20);
      await db.runTransaction(async tx => { const snap = await tx.get(ref); tx.update(ref, { count: Number(snap.get('count')) + 1 }); });
      assert.equal((await ref.get()).get('count'), 21);
      await assert.rejects(db.runTransaction(async tx => { tx.update(ref, { count: 22 }); await tx.get(ref); }), /reads must precede writes/);
    });
    await t.test('bulk writes and live updates use PostgreSQL notifications', async () => {
      const bulk = db.bulkWriter();
      bulk.set(db.doc('live/one'), { version: 1 }); bulk.set(db.doc('live/two'), { version: 2 });
      await bulk.close();
      const ref = db.doc('live/one');
      let unsubscribe = () => {};
      const received = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No native notification')), 8000);
        unsubscribe = ref.onSnapshot(snapshot => {
          if (snapshot.get('version') === 3) { clearTimeout(timer); resolve(); }
        }, reject);
      });
      await new Promise(resolve => setTimeout(resolve, 300));
      await ref.update({ version: 3 });
      await received; unsubscribe();
      await ref.delete();
      assert.equal((await ref.get()).exists, false);
    });
    await t.test('read-only SQL role and non-TLS clients cannot write or bypass encryption', async () => {
      const role = (await db.pool.query('SELECT rolsuper,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
      assert.deepEqual(role, { rolsuper: false, rolcreatedb: false, rolcreaterole: false });
      const ssl = (await db.pool.query('SELECT ssl,version FROM pg_stat_ssl WHERE pid=pg_backend_pid()')).rows[0];
      assert.equal(ssl.ssl, true); assert.equal(ssl.version, 'TLSv1.3');
      const insecure = new PgDocumentStore({ connectionString: process.env.AGORA_POSTGRES_URL, ssl: false });
      await assert.rejects(insecure.pool.query('SELECT 1'));
      await insecure.terminate();
    });
  } finally { await db.terminate(); }
});
