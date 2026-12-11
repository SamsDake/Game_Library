import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyChanges, changesBetween, commitUpdate, readRecord } from './sync-state.mjs';

const emptyBoard = { selectedIds: [], seeker: null, clues: [] };
const rules = { lists: { selectedIds: 'value', clues: 'id' } };
const isBoard = state => Array.isArray(state?.clues);

test('offline additions and removals preserve another device’s clues', () => {
  const oldClue = { id: 'old' };
  const start = { ...emptyBoard, clues: [oldClue] };
  const remote = { ...start, clues: [oldClue, { id: 'remote' }] };
  const editedOffline = { ...start, clues: [{ id: 'offline' }] };
  const changes = changesBetween(start, editedOffline, rules);
  const merged = applyChanges(remote, changes);
  assert.deepEqual(merged.clues.map(clue => clue.id), ['remote', 'offline']);
  assert.deepEqual(applyChanges(merged, changes), merged);
});

test('a restarted server reads old-format files and remembers acknowledged edits', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-sync-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'room.json');
  fs.writeFileSync(file, JSON.stringify(emptyBoard));
  const legacy = readRecord(fs, file, isBoard);
  assert.deepEqual(legacy.state, emptyBoard);
  const edited = { ...emptyBoard, clues: [{ id: 'one' }] };
  const update = { id: 'edit-one', changes: changesBetween(emptyBoard, edited, rules) };
  commitUpdate(fs, file, legacy, update, isBoard);
  const restored = readRecord(fs, file, isBoard);
  assert.deepEqual(restored.state, edited);
  assert.equal(commitUpdate(fs, file, restored, update, isBoard), restored);
  assert.equal(fs.existsSync(file + '.tmp'), false);
});

test('a stale edit cannot resurrect a previous Jetlag run', () => {
  const record = { state: { runId: 'new', phase: 'lobby' }, recent: [] };
  assert.throws(() => commitUpdate(null, null, record, {
    id: 'old-edit',
    match: { runId: 'old' },
    changes: [{ path: ['phase'], value: 'hunt' }],
  }, () => true), /game changed/);
});
