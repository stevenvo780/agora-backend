/** Durable VPS document store. Firebase is retained only for Auth and RTDB.
 * Implements the document API used by Agora; it never opens a Firestore client.
 */
import { Pool, type PoolClient, type PoolConfig, type QueryResultRow } from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Timestamp, GeoPoint, type Firestore, type FieldPath } from 'firebase-admin/firestore';

type Data = Record<string, unknown>;
type Executor = Pool | PoolClient;
type Field = string | FieldPath;
type Filter = { field: Field; op: string; value: unknown };
type Order = { field: Field; direction: 'asc' | 'desc' };
type Row = QueryResultRow & { path: string; data: Data; create_time: Date; update_time: Date };
type Write = { ref: PgDocumentReference; kind: 'set' | 'update' | 'create' | 'delete'; data?: Data; merge?: boolean; mergeFields?: Field[] };
const DELETE = Symbol('delete');
const TAG = '__agora_type';

export const schemaSql = `
CREATE SCHEMA IF NOT EXISTS agora_native;
CREATE TABLE IF NOT EXISTS agora_native.documents (
  path text PRIMARY KEY,
  collection_path text NOT NULL,
  collection_id text NOT NULL,
  data jsonb NOT NULL,
  create_time timestamptz NOT NULL DEFAULT clock_timestamp(),
  update_time timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (jsonb_typeof(data) = 'object')
);
CREATE INDEX IF NOT EXISTS documents_collection_path ON agora_native.documents(collection_path, path);
CREATE INDEX IF NOT EXISTS documents_collection_id ON agora_native.documents(collection_id, path);
CREATE OR REPLACE FUNCTION agora_native.notify_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('agora_native_changes', md5(COALESCE(NEW.path, OLD.path)));
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS document_change ON agora_native.documents;
CREATE TRIGGER document_change AFTER INSERT OR UPDATE OR DELETE ON agora_native.documents
  FOR EACH ROW EXECUTE FUNCTION agora_native.notify_document_change();
`;

function fieldParts(field: Field): string[] {
  if (typeof field === 'string') return field.split('.');
  return [...(field as unknown as { segments: string[] }).segments];
}
const isName = (field: Field) => fieldParts(field).join('.') === '__name__';
function pathParts(path: string, document: boolean) {
  const parts = path.split('/');
  if (!path || parts.some(part => !part) || (parts.length % 2 === 0) !== document || path.length > 6000) {
    throw new Error('Invalid document or collection path');
  }
  return parts;
}
const own = (object: Data, key: string, value: unknown) => Object.defineProperty(object, key, {
  value, writable: true, enumerable: true, configurable: true
});
function getField(data: Data, parts: string[]): unknown {
  let value: unknown = data;
  for (const part of parts) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = (value as Data)[part];
  }
  return value;
}
function putField(data: Data, parts: string[], value: unknown): void {
  let parent = data;
  for (const part of parts.slice(0, -1)) {
    let next = Object.hasOwn(parent, part) ? parent[part] : undefined;
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      next = {};
      own(parent, part, next);
    }
    parent = next as Data;
  }
  const key = parts.at(-1)!;
  if (value === DELETE) delete parent[key];
  else own(parent, key, value);
}

export function encodeValue(value: unknown): unknown {
  if (typeof value === 'string' && (value.includes('\u0000') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value))) {
    return { [TAG]: 'utf16', value: Buffer.from(value, 'utf16le').toString('base64') };
  }
  if (value instanceof Timestamp) return { [TAG]: 'timestamp', seconds: value.seconds, nanoseconds: value.nanoseconds };
  if (value instanceof Date) return encodeValue(Timestamp.fromDate(value));
  if (value instanceof PgDocumentReference) return { [TAG]: 'reference', path: value.path };
  if (value instanceof GeoPoint) return { [TAG]: 'geopoint', latitude: value.latitude, longitude: value.longitude };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { [TAG]: 'bytes', value: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeValue(item)]));
  if (value === undefined) throw new Error('Undefined document value');
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Nonfinite document value');
  return value;
}
function decodeValue(value: unknown, db: PgDocumentStore): unknown {
  if (Array.isArray(value)) return value.map(item => decodeValue(item, db));
  if (!value || typeof value !== 'object') return value;
  const object = value as Data;
  if (object[TAG] === 'timestamp') return new Timestamp(Number(object.seconds), Number(object.nanoseconds));
  if (object[TAG] === 'reference') return db.doc(String(object.path));
  if (object[TAG] === 'bytes') return Buffer.from(String(object.value), 'base64');
  if (object[TAG] === 'utf16') return Buffer.from(String(object.value), 'base64').toString('utf16le');
  if (object[TAG] === 'geopoint') return new GeoPoint(Number(object.latitude), Number(object.longitude));
  return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, decodeValue(item, db)]));
}
function resolveValue(value: unknown, previous: unknown, timestamp: Timestamp): unknown {
  const transform = value && typeof value === 'object' ? Object.getPrototypeOf(value)?.constructor?.name ?? '' : '';
  if (transform === 'DeleteTransform') return DELETE;
  if (transform === 'ServerTimestampTransform') return encodeValue(timestamp);
  if (transform === 'NumericIncrementTransform') {
    const operand = Number((value as { operand: number }).operand);
    return (typeof previous === 'number' ? previous : 0) + operand;
  }
  if (transform === 'ArrayUnionTransform' || transform === 'ArrayRemoveTransform') {
    const elements = (value as { elements: unknown[] }).elements.map(encodeValue);
    const old = Array.isArray(previous) ? previous : [];
    const equal = isDeepStrictEqual;
    return transform === 'ArrayUnionTransform'
      ? [...old, ...elements.filter((item, index) => !old.some(v => equal(v, item)) && elements.findIndex(v => equal(v, item)) === index)]
      : old.filter(item => !elements.some(v => equal(v, item)));
  }
  if (Array.isArray(value)) return value.map(item => {
    const resolved = resolveValue(item, undefined, timestamp);
    if (resolved === DELETE) throw new Error('Delete transform in array');
    return resolved;
  });
  if (value && typeof value === 'object' && !(value instanceof Timestamp) && !(value instanceof Date)
      && !(value instanceof PgDocumentReference) && !(value instanceof GeoPoint) && !(value instanceof Uint8Array)) {
    const object: Data = {};
    for (const [key, item] of Object.entries(value)) {
      const resolved = resolveValue(item, previous && typeof previous === 'object' ? (previous as Data)[key] : undefined, timestamp);
      if (resolved !== DELETE) own(object, key, resolved);
    }
    return object;
  }
  return encodeValue(value);
}
function mergeMap(target: Data, update: Data, timestamp: Timestamp) {
  for (const [key, value] of Object.entries(update)) {
    const old = Object.hasOwn(target, key) ? target[key] : undefined;
    const plain = value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
    if (plain && Object.keys(value as Data).length > 0) {
      const nested = old && typeof old === 'object' && !Array.isArray(old) ? structuredClone(old) as Data : {};
      mergeMap(nested, value as Data, timestamp);
      own(target, key, nested);
    } else {
      const resolved = resolveValue(value, old, timestamp);
      if (resolved === DELETE) delete target[key];
      else own(target, key, resolved);
    }
  }
}
function storeError(message: string, code: number) { return Object.assign(new Error(message), { code }); }

export class PgDocumentSnapshot {
  readonly id: string;
  readonly exists: boolean;
  readonly createTime?: Timestamp;
  readonly updateTime?: Timestamp;
  readonly readTime = Timestamp.now();
  constructor(readonly ref: PgDocumentReference, private row?: Row, private selected?: Field[]) {
    this.id = ref.id;
    this.exists = Boolean(row);
    if (row) {
      this.createTime = Timestamp.fromDate(row.create_time);
      this.updateTime = Timestamp.fromDate(row.update_time);
    }
  }
  data(): Data | undefined {
    if (!this.row) return undefined;
    const decoded = decodeValue(this.row.data, this.ref.firestore) as Data;
    if (!this.selected) return decoded;
    const result: Data = {};
    for (const field of this.selected) {
      const value = getField(decoded, fieldParts(field));
      if (value !== undefined) putField(result, fieldParts(field), value);
    }
    return result;
  }
  get(field: Field) { return getField(this.data() ?? {}, fieldParts(field)); }
}
export class PgQuerySnapshot {
  readonly size: number;
  readonly empty: boolean;
  readonly readTime = Timestamp.now();
  constructor(readonly docs: PgDocumentSnapshot[]) { this.size = docs.length; this.empty = this.size === 0; }
  forEach(fn: (snapshot: PgDocumentSnapshot) => void) { this.docs.forEach(fn); }
}

export class PgQuery {
  protected filters: Filter[] = [];
  protected orders: Order[] = [];
  protected maximum?: number;
  protected last = false;
  protected selection?: Field[];
  protected lower?: { values: unknown[]; inclusive: boolean };
  protected upper?: { values: unknown[]; inclusive: boolean };
  constructor(readonly firestore: PgDocumentStore, readonly path: string, protected group = false) {}
  private copy(): PgQuery {
    const result = new PgQuery(this.firestore, this.path, this.group);
    result.filters = [...this.filters]; result.orders = [...this.orders]; result.maximum = this.maximum;
    result.last = this.last; result.selection = this.selection; result.lower = this.lower; result.upper = this.upper;
    return result;
  }
  where(field: Field, op: string, value: unknown) {
    if (!['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any'].includes(op)) throw new Error('Unsupported document query operator');
    const next = this.copy(); next.filters.push({ field, op, value }); return next;
  }
  orderBy(field: Field, direction: 'asc' | 'desc' = 'asc') {
    if (!['asc', 'desc'].includes(direction)) throw new Error('Invalid sort direction');
    const next = this.copy(); next.orders.push({ field, direction }); return next;
  }
  limit(maximum: number) {
    if (!Number.isInteger(maximum) || maximum < 1) throw new Error('Invalid query limit');
    const next = this.copy(); next.maximum = maximum; return next;
  }
  limitToLast(maximum: number) { const next = this.limit(maximum); next.last = true; return next; }
  select(...fields: Field[]) { const next = this.copy(); next.selection = fields; return next; }
  startAfter(...values: unknown[]) { const next = this.copy(); next.lower = { values, inclusive: false }; return next; }
  startAt(...values: unknown[]) { const next = this.copy(); next.lower = { values, inclusive: true }; return next; }
  endAt(...values: unknown[]) { const next = this.copy(); next.upper = { values, inclusive: true }; return next; }
  endBefore(...values: unknown[]) { const next = this.copy(); next.upper = { values, inclusive: false }; return next; }
  count() { return { get: async () => { const count = (await this.get()).size; return { data: () => ({ count }) }; } }; }
  async get(executor?: Executor): Promise<PgQuerySnapshot> {
    const args: unknown[] = [];
    const bind = (value: unknown) => { args.push(value); return '$' + args.length; };
    const fieldSql = (field: Field) => {
      if (isName(field)) return 'to_jsonb(path)';
      const raw = `(data #> ${bind(fieldParts(field))}::text[])`;
      return `(CASE WHEN ${raw}->>'${TAG}'='timestamp' THEN to_jsonb((${raw}->>'seconds')::numeric * 1000000000 + (${raw}->>'nanoseconds')::numeric) ELSE ${raw} END)`;
    };
    const valueSql = (value: unknown, field: Field) => {
      if (isName(field)) {
        const name = value instanceof PgDocumentReference ? value.path : String(value);
        return bind(JSON.stringify(!this.group && !name.includes('/') ? this.path + '/' + name : name)) + '::jsonb';
      }
      if (value instanceof Timestamp) {
        const nanos = (BigInt(value.seconds) * 1000000000n + BigInt(value.nanoseconds)).toString();
        return `to_jsonb(${bind(nanos)}::numeric)`;
      }
      return bind(JSON.stringify(encodeValue(value))) + '::jsonb';
    };
    const conditions = [(this.group ? 'collection_id' : 'collection_path') + '=' + bind(this.path)];
    for (const filter of this.filters) {
      const expression = fieldSql(filter.field);
      if (['in', 'not-in', 'array-contains-any'].includes(filter.op)) {
        if (!Array.isArray(filter.value) || filter.value.length < 1 || filter.value.length > 30) throw new Error('Invalid membership filter');
        const clauses = filter.value.map(value => filter.op === 'array-contains-any'
          ? `${expression} @> ${bind(JSON.stringify([encodeValue(value)]))}::jsonb`
          : `${expression} ${filter.op === 'not-in' ? '<>' : '='} ${valueSql(value, filter.field)}`);
        conditions.push('(' + clauses.join(filter.op === 'not-in' ? ' AND ' : ' OR ') + ')');
        if (filter.op === 'not-in') conditions.push(`${expression} <> 'null'::jsonb`);
      } else if (filter.op === 'array-contains') {
        conditions.push(`${expression} @> ${bind(JSON.stringify([encodeValue(filter.value)]))}::jsonb`);
      } else {
        const op = ({ '==': '=', '!=': '<>', '<': '<', '<=': '<=', '>': '>', '>=': '>=' } as Record<string, string>)[filter.op];
        conditions.push(`${expression} ${op} ${valueSql(filter.value, filter.field)}`);
        if (filter.op === '!=') conditions.push(`${expression} <> 'null'::jsonb`);
      }
    }
    const orders = [...this.orders];
    if (!orders.length) {
      const inequality = this.filters.find(filter => ['<', '<=', '>', '>=', '!=', 'not-in'].includes(filter.op));
      if (inequality && !isName(inequality.field)) orders.push({ field: inequality.field, direction: 'asc' });
    }
    if (!orders.some(order => isName(order.field))) orders.push({ field: '__name__', direction: orders.at(-1)?.direction ?? 'asc' });
    for (const order of orders) if (!isName(order.field)) conditions.push(fieldSql(order.field) + ' IS NOT NULL');
    for (const [cursor, lower] of [[this.lower, true], [this.upper, false]] as const) {
      if (!cursor) continue;
      const snapshot = cursor.values[0] instanceof PgDocumentSnapshot ? cursor.values[0] : undefined;
      const values = snapshot ? orders.map(order => isName(order.field) ? snapshot.ref.path : snapshot.get(order.field)) : cursor.values;
      if (values.length > orders.length || values.some(value => value === undefined)) throw new Error('Invalid query cursor');
      const alternatives: string[] = [];
      for (let i = 0; i < values.length; i++) {
        const parts: string[] = [];
        for (let j = 0; j < i; j++) parts.push(`${fieldSql(orders[j].field)} = ${valueSql(values[j], orders[j].field)}`);
        const ascending = orders[i].direction === 'asc';
        const comparator = lower === ascending ? '>' : '<';
        parts.push(`${fieldSql(orders[i].field)} ${comparator}${cursor.inclusive && i === values.length - 1 ? '=' : ''} ${valueSql(values[i], orders[i].field)}`);
        alternatives.push('(' + parts.join(' AND ') + ')');
      }
      conditions.push('(' + alternatives.join(' OR ') + ')');
    }
    const sort = orders.map(order => `${fieldSql(order.field)} ${(this.last ? order.direction === 'asc' ? 'desc' : 'asc' : order.direction).toUpperCase()}`);
    let projection = 'data';
    if (this.selection && this.selection.every(field => fieldParts(field).length === 1)) {
      projection = this.selection.length ? this.selection.map(field => {
        const key = bind(fieldParts(field)[0]);
        return `(CASE WHEN data ? ${key}::text THEN jsonb_build_object(${key}::text, data -> ${key}::text) ELSE '{}'::jsonb END)`;
      }).join(' || ') : "'{}'::jsonb";
    }
    const sql = `SELECT path,${projection} AS data,create_time,update_time FROM agora_native.documents WHERE ${conditions.join(' AND ')} ORDER BY ${sort.join(',')}${this.maximum ? ' LIMIT ' + bind(this.maximum) : ''}`;
    const result = await (executor ?? this.firestore.pool).query<Row>(sql, args);
    const rows = this.last ? result.rows.reverse() : result.rows;
    return new PgQuerySnapshot(rows.map(row => new PgDocumentSnapshot(this.firestore.doc(row.path), row, this.selection)));
  }
}
export class PgCollectionReference extends PgQuery {
  constructor(db: PgDocumentStore, path: string) { pathParts(path, false); super(db, path); }
  get id() { return this.path.split('/').at(-1)!; }
  get parent() { const parts = this.path.split('/'); return parts.length > 1 ? this.firestore.doc(parts.slice(0, -1).join('/')) : null; }
  doc(id = randomBytes(15).toString('base64url').slice(0, 20)) { return this.firestore.doc(this.path + '/' + id); }
  async add(data: Data) { const ref = this.doc(); await ref.create(data); return ref; }
}
export class PgDocumentReference {
  readonly id: string;
  constructor(readonly firestore: PgDocumentStore, readonly path: string) { this.id = pathParts(path, true).at(-1)!; }
  get parent() { return this.firestore.collection(this.path.split('/').slice(0, -1).join('/')); }
  collection(path: string) { return this.firestore.collection(this.path + '/' + path); }
  async get(executor?: Executor) {
    const result = await (executor ?? this.firestore.pool).query<Row>('SELECT path,data,create_time,update_time FROM agora_native.documents WHERE path=$1', [this.path]);
    return new PgDocumentSnapshot(this, result.rows[0]);
  }
  async set(data: Data, options: { merge?: boolean; mergeFields?: Field[] } = {}) {
    return this.firestore.write([{ ref: this, kind: 'set', data, ...options }]);
  }
  async create(data: Data) { return this.firestore.write([{ ref: this, kind: 'create', data }]); }
  async update(...args: unknown[]) {
    const data = updateData(args);
    return this.firestore.write([{ ref: this, kind: 'update', data }]);
  }
  async delete() { return this.firestore.write([{ ref: this, kind: 'delete' }]); }
  onSnapshot(next: (snapshot: PgDocumentSnapshot) => void, error?: (error: Error) => void) {
    return this.firestore.subscribe(this, next, error);
  }
  isEqual(other: PgDocumentReference) { return other instanceof PgDocumentReference && other.firestore === this.firestore && other.path === this.path; }
}
function updateData(args: unknown[]): Data {
  if (args.length === 1 && args[0] && typeof args[0] === 'object') return args[0] as Data;
  if (args.length % 2) throw new Error('Invalid update field/value pairs');
  const result: Data = {};
  for (let i = 0; i < args.length; i += 2) own(result, JSON.stringify(fieldParts(args[i] as Field)), args[i + 1]);
  return Object.assign(Object.create(null), result, { [PAIR_UPDATE]: true });
}
const PAIR_UPDATE = Symbol('field-pairs');

class PgWriteBatch {
  protected writes: Write[] = [];
  constructor(protected db: PgDocumentStore) {}
  set(ref: PgDocumentReference, data: Data, options: { merge?: boolean; mergeFields?: Field[] } = {}) { this.writes.push({ ref, kind: 'set', data, ...options }); return this; }
  create(ref: PgDocumentReference, data: Data) { this.writes.push({ ref, kind: 'create', data }); return this; }
  update(ref: PgDocumentReference, ...args: unknown[]) { this.writes.push({ ref, kind: 'update', data: updateData(args) }); return this; }
  delete(ref: PgDocumentReference) { this.writes.push({ ref, kind: 'delete' }); return this; }
  async commit() { const result = await this.db.write(this.writes); this.writes = []; return result; }
}
class PgTransaction extends PgWriteBatch {
  constructor(db: PgDocumentStore, private executor: Executor) { super(db); }
  get(reference: PgDocumentReference): Promise<PgDocumentSnapshot>;
  get(reference: PgQuery): Promise<PgQuerySnapshot>;
  get(reference: PgDocumentReference | PgQuery): Promise<PgDocumentSnapshot | PgQuerySnapshot> {
    if (this.writes.length) throw new Error('Transaction reads must precede writes');
    return reference.get(this.executor);
  }
  async flush() { return this.db.applyWrites(this.writes, this.executor); }
}
class PgBulkWriter extends PgWriteBatch {
  onWriteError(_callback: unknown) { /* Atomic serializable retries are performed by the store. */ }
  async close() { return this.commit(); }
  async flush() { return this.commit(); }
}

export class PgDocumentStore {
  private instance?: Pool;
  private listener?: PoolClient;
  private listening?: Promise<void>;
  private subscriptions = new Map<string, Set<() => void>>();
  constructor(private config?: PoolConfig) {}
  get pool() {
    if (!this.instance) {
      const connectionString = this.config?.connectionString ?? process.env.AGORA_POSTGRES_URL;
      if (!connectionString && !this.config?.host) throw new Error('AGORA_POSTGRES_URL is required; Firestore fallback is disabled');
      this.instance = new Pool({ max: 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
        statement_timeout: 15000, application_name: 'agora-vps-datastore', connectionString,
        ssl: process.env.AGORA_POSTGRES_CA ? { ca: process.env.AGORA_POSTGRES_CA, rejectUnauthorized: true, servername: 'agora-store.elenxos.com' } : undefined,
        ...this.config });
      this.instance.on('error', () => { console.error('[vps-store] idle connection failed'); });
    }
    return this.instance;
  }
  collection(path: string) { return new PgCollectionReference(this, path); }
  doc(path: string) { return new PgDocumentReference(this, path); }
  collectionGroup(id: string) { if (!id || id.includes('/')) throw new Error('Invalid collection group'); return new PgQuery(this, id, true); }
  async getAll(...refs: PgDocumentReference[]) { return Promise.all(refs.map(ref => ref.get())); }
  batch() { return new PgWriteBatch(this); }
  bulkWriter() { return new PgBulkWriter(this); }
  async runTransaction<T>(callback: (tx: PgTransaction) => Promise<T>): Promise<T> {
    return this.transact(async client => { const tx = new PgTransaction(this, client); const result = await callback(tx); await tx.flush(); return result; });
  }
  private async transact<T>(callback: (client: PoolClient) => Promise<T>, isolation: 'SERIALIZABLE' | 'READ COMMITTED' = 'SERIALIZABLE'): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL ' + isolation);
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        const code = (error as { code?: string }).code;
        if (!['40001', '40P01'].includes(code ?? '') || attempt >= 7) throw error;
      } finally { client.release(); }
    }
  }
  async write(writes: Write[]) { return this.transact(client => this.applyWrites(writes, client), 'READ COMMITTED'); }
  async applyWrites(writes: Write[], executor: Executor) {
    const timestamp = Timestamp.now();
    const results = [];
    // Locks are ordered to keep batches touching the same documents from deadlocking.
    for (const path of [...new Set(writes.map(write => write.ref.path))].sort()) {
      await executor.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [path]);
    }
    for (const write of writes) {
      if (write.ref.firestore !== this) throw new Error('Document belongs to another store');
      const path = write.ref.path;
      if (write.kind === 'delete') {
        await executor.query('DELETE FROM agora_native.documents WHERE path=$1', [path]);
        results.push({ writeTime: timestamp }); continue;
      }
      const previous = await executor.query<Row>('SELECT path,data,create_time,update_time FROM agora_native.documents WHERE path=$1 FOR UPDATE', [path]);
      const old = previous.rows[0]?.data;
      if (!old && write.kind === 'update') throw storeError('Document not found', 5);
      if (old && write.kind === 'create') throw storeError('Document already exists', 6);
      let data: Data;
      if (write.kind === 'update') {
        data = structuredClone(old!);
        const pairUpdate = Boolean((write.data as unknown as Record<symbol, boolean>)[PAIR_UPDATE]);
        for (const [field, value] of Object.entries(write.data!)) {
          const parts = pairUpdate ? JSON.parse(field) as string[] : field.split('.');
          putField(data, parts, resolveValue(value, getField(data, parts), timestamp));
        }
      } else if (write.mergeFields) {
        data = structuredClone(old ?? {});
        for (const field of write.mergeFields) {
          const parts = fieldParts(field); const value = getField(write.data!, parts);
          if (value === undefined) throw new Error('Merge field missing from data');
          putField(data, parts, resolveValue(value, getField(data, parts), timestamp));
        }
      } else if (write.merge) { data = structuredClone(old ?? {}); mergeMap(data, write.data!, timestamp); }
      else data = resolveValue(write.data!, old, timestamp) as Data;
      const parts = path.split('/');
      const result = await executor.query<{ update_time: Date }>(`INSERT INTO agora_native.documents(path,collection_path,collection_id,data)
        VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(path) DO UPDATE SET data=EXCLUDED.data,update_time=clock_timestamp()
        RETURNING update_time`, [path, parts.slice(0, -1).join('/'), parts.at(-2), JSON.stringify(data)]);
      results.push({ writeTime: Timestamp.fromDate(result.rows[0].update_time) });
    }
    return results;
  }
  subscribe(ref: PgDocumentReference, next: (snapshot: PgDocumentSnapshot) => void, error?: (error: Error) => void) {
    let active = true;
    const hash = createHash('md5').update(ref.path).digest('hex');
    const emit = () => { if (active) void ref.get().then(snapshot => { if (active) next(snapshot); }).catch(cause => { if (active) error?.(cause as Error); }); };
    const callbacks = this.subscriptions.get(hash) ?? new Set<() => void>();
    callbacks.add(emit); this.subscriptions.set(hash, callbacks);
    if (!this.listening) this.listening = (async () => {
      this.listener = await this.pool.connect();
      this.listener.on('notification', notification => { if (notification.payload) this.subscriptions.get(notification.payload)?.forEach(callback => callback()); });
      this.listener.on('error', () => { this.listening = undefined; error?.(new Error('VPS live connection failed')); });
      await this.listener.query('LISTEN agora_native_changes');
    })().catch(cause => { this.listening = undefined; throw cause; });
    void this.listening.then(emit).catch(cause => { if (active) error?.(cause as Error); });
    return () => { active = false; callbacks.delete(emit); if (!callbacks.size) this.subscriptions.delete(hash); };
  }
  async terminate() {
    if (this.listener) { await this.listener.query('UNLISTEN *').catch(() => undefined); this.listener.release(); this.listener = undefined; }
    if (this.instance) await this.instance.end();
  }
}

export function createPostgresStore(config?: PoolConfig): Firestore {
  return new PgDocumentStore(config) as unknown as Firestore;
}
