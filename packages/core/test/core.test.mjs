import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MarkSet, ZorvDoc, ZorvList, ZorvMap } from '../dist/index.js';

const wasmBytes = new Uint8Array(
  readFileSync(fileURLToPath(new URL('../dist/wasm/crdt_engine.wasm', import.meta.url))),
);

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function assertRejectsCleanly(bytes, label) {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(
      withTimeout(ZorvDoc.create(1n, { wasmBytes: bytes }), 1000, label),
      (error) => {
        assert.ok(!/timed out after/.test(error.message), `${label} hung: ${error.message}`);
        assert.ok(
          error instanceof WebAssembly.CompileError,
          `expected WebAssembly.CompileError, got ${error.constructor.name}: ${error.message}`,
        );
        return true;
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, [], `${label} produced unhandled rejections`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

test('ZorvDoc.create instantiates a WASM view with non-zero byteOffset inside a larger buffer', async () => {
  const prefix = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]);
  const suffix = new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0x99]);
  const padded = new Uint8Array(prefix.byteLength + wasmBytes.byteLength + suffix.byteLength);
  padded.set(prefix, 0);
  padded.set(wasmBytes, prefix.byteLength);
  padded.set(suffix, prefix.byteLength + wasmBytes.byteLength);
  const view = padded.subarray(prefix.byteLength, prefix.byteLength + wasmBytes.byteLength);
  assert.equal(view.byteOffset, prefix.byteLength);
  assert.ok(view.byteLength < view.buffer.byteLength);

  const doc = await withTimeout(
    ZorvDoc.create(1n, { wasmBytes: view }),
    1000,
    'embedded wasm view',
  );
  try {
    doc.insert(0, 'hello view');
    assert.equal(doc.getText(), 'hello view');
  } finally {
    doc.destroy();
  }
});

test('ZorvDoc.create instantiates a standard full WASM Uint8Array', async () => {
  const full = new Uint8Array(wasmBytes);
  assert.equal(full.byteOffset, 0);
  assert.equal(full.byteLength, full.buffer.byteLength);

  const doc = await withTimeout(
    ZorvDoc.create(2n, { wasmBytes: full }),
    1000,
    'full wasm bytes',
  );
  try {
    doc.insert(0, 'hello full');
    assert.equal(doc.getText(), 'hello full');
  } finally {
    doc.destroy();
  }
});

test('ZorvDoc.create rejects cleanly for truncated WASM bytes', async () => {
  await assertRejectsCleanly(wasmBytes.subarray(0, 16), 'truncated wasm bytes');
});

test('ZorvDoc.create rejects cleanly for a view of invalid bytes inside a larger buffer', async () => {
  const backing = new Uint8Array(wasmBytes.byteLength + 32);
  backing.set(wasmBytes, 0);
  backing.fill(0xff, wasmBytes.byteLength);
  const invalidView = backing.subarray(wasmBytes.byteLength);
  assert.notEqual(invalidView.byteOffset, 0);
  assert.ok(invalidView.byteLength < invalidView.buffer.byteLength);

  await assertRejectsCleanly(invalidView, 'invalid wasm view');
});

test('ZorvDoc insert, delete, delta sync, undo/redo, undo serialize, and compactSnapshotAt', async () => {
  const p1 = await ZorvDoc.create(1n);
  const p2 = await ZorvDoc.create(2n);

  const d1 = p1.insert(0, 'hello world');
  assert.equal(p1.getText(), 'hello world');
  assert.equal(p2.applyDelta(d1) > 0, true);
  assert.equal(p2.getText(), 'hello world');

  const d2 = p1.delete(5, 6);
  assert.equal(p1.getText(), 'hello');
  p2.applyDelta(d2);
  assert.equal(p2.getText(), 'hello');

  const stats = p1.getStats();
  assert.equal(stats.activeChars, 5);
  assert.equal(stats.tombstoneChars, 6);

  const undoBlob = p1.serializeUndo();
  const p1Reload = await ZorvDoc.create(1n);
  p1Reload.applyDelta(p1.encodeDelta());
  assert.equal(p1Reload.deserializeUndo(undoBlob), true);

  const u = p1Reload.undo();
  p2.applyDelta(u);
  assert.equal(p1Reload.getText(), 'hello world');
  assert.equal(p2.getText(), 'hello world');

  const r = p1Reload.redo();
  p2.applyDelta(r);
  assert.equal(p1Reload.getText(), 'hello');
  assert.equal(p2.getText(), 'hello');

  const snap = p1Reload.compactSnapshotAt(p1Reload.getStateVector());
  const p3 = await ZorvDoc.create(3n);
  assert.equal(p3.applyCompactSnapshot(snap), true);
  assert.equal(p3.getText(), 'hello');
  assert.equal(p3.getStats().tombstoneChars, 0);

  p1.destroy();
  p1Reload.destroy();
  p2.destroy();
  p3.destroy();
});

test('ZorvMap, ZorvList, and MarkSet WASM wrappers', async () => {
  const m1 = await ZorvMap.create(1n);
  const m2 = await ZorvMap.create(2n);
  m1.set('k', 'v1');
  m2.set('k', 'v2');
  assert.equal(m1.applyDelta(m2.encodeDelta()), true);
  assert.equal(m1.get('k'), 'v2');

  const l1 = await ZorvList.create(1n);
  const l2 = await ZorvList.create(2n);
  l1.insert(0, 'a');
  l1.insert(1, 'b');
  assert.equal(l2.applyDelta(l1.encodeDelta()), true);
  assert.equal(l2.size(), 2);
  assert.equal(l2.get(1), 'b');

  const doc = await ZorvDoc.create(1n);
  doc.insert(0, 'abcdef');
  const ms1 = await MarkSet.create(1n);
  ms1.addMark({ clientId: 1n, clock: 1 }, { clientId: 1n, clock: 4 }, 'bold', 'true');
  const marks = ms1.getMarksAt(doc, 2);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].attr, 'bold');

  const ms2 = await MarkSet.create(2n);
  assert.equal(ms2.decode(ms1.encode()), true);
  assert.equal(ms2.getMarksAt(doc, 2).length, 1);

  ms1.destroy();
  ms2.destroy();
  doc.destroy();
  l1.destroy();
  l2.destroy();
  m1.destroy();
  m2.destroy();
});
