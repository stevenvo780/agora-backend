import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.env.AGORA_SOURCE_ROOT ?? fileURLToPath(new URL('../../', import.meta.url));
const source = (file: string) => readFileSync(resolve(root, file), 'utf8');

test('application persistence uses PostgreSQL without opening a Firestore client', () => {
  const admin = source('src/lib/firebase-admin.ts');
  assert.match(admin, /import\s*\{\s*createPostgresStore\s*\}\s*from\s*['"]\.\/postgres-store['"]/);
  assert.match(admin, /const\s+adminDb\s*=\s*createPostgresStore\(\)/);
  assert.doesNotMatch(admin, /\bgetFirestore\s*\(/);
  assert.match(source('src/lib/postgres-store.ts'), /Firestore fallback is disabled/);
});

test('both Docker stages disable optional CUDA download before npm ci', () => {
  const stages = source('Dockerfile').split(/^FROM /m).slice(1);
  assert.equal(stages.length, 2);
  for (const stage of stages) {
    const install = stage.indexOf('RUN npm ci ');
    assert.ok(install > 0, 'locked dependency installation required');
    const before = stage.slice(0, install);
    assert.match(before, /\bnpm_config_onnxruntime_node_install_cuda=skip\b/);
    assert.match(before, /\bONNXRUNTIME_NODE_INSTALL_CUDA=skip\b/);
    assert.doesNotMatch(stage, /RUN npm install\b/);
  }
});

test('native routes preserve authentication before accessing application data', () => {
  for (const path of ['src/app/api/notebooks/route.ts', 'src/app/api/agora-ai/settings/route.ts']) {
    const code = source(path);
    assert.match(code, /await requireAuth\(req\)/);
    assert.match(code, /if \(!auth\) return NextResponse\.json\(\{ error: 'Unauthorized' \}, \{ status: 401 \}\)/);
    assert.match(code, /collection\('users'\)\.doc\(auth.uid\)/);
  }
});
