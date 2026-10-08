import { NextRequest, NextResponse } from '@/lib/http/next-server';
import { requireAuth } from '@/lib/server-auth';
import { adminDb } from '@/lib/firebase-admin';
import { parseNotebook } from '@stevenvo780/st-lang/format/stnb';
import { FieldValue } from 'firebase-admin/firestore';

const validId = (id: string | null): id is string => Boolean(id && /^[A-Za-z0-9_-]{1,128}$/.test(id));

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const collection = adminDb.collection('users').doc(auth.uid).collection('notebooks');
  const id = new URL(req.url).searchParams.get('id');
  if (id !== null) {
    if (!validId(id)) return NextResponse.json({ error: 'Invalid notebook id' }, { status: 400 });
    const record = await collection.doc(id).get();
    if (!record.exists) return NextResponse.json({ error: 'Notebook not found' }, { status: 404 });
    return NextResponse.json({ notebook: record.data()?.notebook });
  }
  const records = await collection.orderBy('updatedAt', 'desc').get();
  return NextResponse.json({ notebooks: records.docs.map(record => {
    const data = record.data();
    return { id: record.id, title: data.title ?? 'Sin título', profile: data.profile ?? 'classical',
      createdAt: typeof data.createdAt === 'number' ? data.createdAt : 0,
      updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0 };
  }) });
}

async function save(req: NextRequest, create: boolean) {
  const auth = await requireAuth(req);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const text = await req.text();
  if (Buffer.byteLength(text) > 1024 * 1024) return NextResponse.json({ error: 'Notebook too large' }, { status: 413 });
  let input: { id?: string; notebook?: unknown };
  let notebook;
  try { input = JSON.parse(text); notebook = parseNotebook(JSON.stringify(input.notebook)); }
  catch { return NextResponse.json({ error: 'Invalid notebook' }, { status: 400 }); }
  if (!create && !validId(input.id ?? null)) return NextResponse.json({ error: 'Invalid notebook id' }, { status: 400 });
  const collection = adminDb.collection('users').doc(auth.uid).collection('notebooks');
  const ref = create ? collection.doc() : collection.doc(input.id!);
  const now = Date.now();
  const data = { notebook: JSON.parse(JSON.stringify(notebook)), title: notebook.metadata.title,
    profile: notebook.metadata.profile, updatedAt: now, ...(create ? { createdAt: now, _serverTs: FieldValue.serverTimestamp() } : {}) };
  if (create) await ref.create(data); else await ref.set(data, { merge: true });
  return NextResponse.json({ id: ref.id });
}

export const POST = (req: NextRequest) => save(req, true);
export const PUT = (req: NextRequest) => save(req, false);

export async function DELETE(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const id = new URL(req.url).searchParams.get('id');
  if (!validId(id)) return NextResponse.json({ error: 'Invalid notebook id' }, { status: 400 });
  await adminDb.collection('users').doc(auth.uid).collection('notebooks').doc(id).delete();
  return NextResponse.json({ deleted: true });
}
