import { NextRequest, NextResponse } from '@/lib/http/next-server';
import { requireAuth } from '@/lib/server-auth';
import { adminDb } from '@/lib/firebase-admin';
import { invalidateAgentSettings, parseAgentSettings } from '@/lib/agora-ai/agentSettingsStore';

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const record = await adminDb.collection('users').doc(auth.uid).get();
  const value = record.data()?.agentSettings;
  const parsed = parseAgentSettings(value ?? {});
  return NextResponse.json({ settings: parsed.ok ? parsed.value : {} });
}

export async function PUT(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  let raw: unknown;
  try { raw = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return NextResponse.json({ error: 'Invalid settings' }, { status: 400 });
  const settings = { ...raw as Record<string, unknown> };
  for (const field of ['mainModel', 'auxModel']) if (settings[field] === '') delete settings[field];
  const parsed = parseAgentSettings(settings);
  if (!parsed.ok) return NextResponse.json({ error: 'Invalid settings' }, { status: 400 });
  // update replaces only this map; it cannot alter role, vault or other user fields.
  await adminDb.collection('users').doc(auth.uid).update({ agentSettings: parsed.value });
  invalidateAgentSettings(auth.uid);
  return NextResponse.json({ settings: parsed.value });
}
