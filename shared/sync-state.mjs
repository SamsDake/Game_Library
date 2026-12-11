const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);

export function sameValue(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

export function changesBetween(before, after, { objects = [], lists = {}, prepend = [], omit = [] } = {}) {
  const changes = [];
  function compare(path, oldValue, newValue) {
    const key = path.join('.');
    if (omit.includes(key) || sameValue(oldValue, newValue)) return;
    const itemKey = lists[key];
    if (itemKey && Array.isArray(oldValue) && Array.isArray(newValue)) {
      const id = item => itemKey === 'value' ? item : item[itemKey];
      const oldItems = new Map(oldValue.map(item => [id(item), item]));
      const newItems = new Map(newValue.map(item => [id(item), item]));
      changes.push({
        path, itemKey,
        remove: [...oldItems.keys()].filter(id => !newItems.has(id)),
        put: [...newItems.values()].filter(item => !sameValue(oldItems.get(id(item)), item)),
        prepend: prepend.includes(key),
      });
    } else if (objects.includes(key) && oldValue && newValue) {
      for (const child of new Set([...Object.keys(oldValue), ...Object.keys(newValue)])) {
        compare([...path, child], oldValue[child], newValue[child]);
      }
    } else {
      changes.push(newValue === undefined ? { path, unset: true } : { path, value: newValue });
    }
  }
  for (const key of Object.keys(after)) {
    compare([key], before[key], after[key]);
  }
  return changes;
}

export function applyChanges(state, changes) {
  let next = state;
  for (const change of changes) {
    const { path, itemKey } = change;
    if (!Array.isArray(path) || !path.length || path.length > 2 ||
        path.some(key => typeof key !== 'string' || forbiddenKeys.has(key))) {
      throw new Error('Invalid state path');
    }
    const [root, child] = path;
    const parent = child === undefined ? next : next[root];
    if (!parent || typeof parent !== 'object' || Array.isArray(parent)) throw new Error('Invalid state object');
    const key = child ?? root;
    const updated = { ...parent };
    if (itemKey) {
      if (forbiddenKeys.has(itemKey) || !Array.isArray(parent[key])) throw new Error('Invalid state list');
      const id = item => itemKey === 'value' ? item : item[itemKey];
      const items = new Map(parent[key].map(item => [id(item), item]));
      for (const id of change.remove) items.delete(id);
      const added = [];
      for (const item of change.put) {
        const key = id(item);
        if (items.has(key)) items.set(key, item);
        else added.push(item);
      }
      updated[key] = change.prepend ? [...added, ...items.values()] : [...items.values(), ...added];
    } else if (change.unset) {
      delete updated[key];
    } else {
      updated[key] = change.value;
    }
    next = child === undefined ? updated : { ...next, [root]: updated };
  }
  return next;
}

export function readRecord(fs, file, isState) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (isState(data)) return { state: data, recent: [] };
    if (isState(data?.state) && Array.isArray(data.recent)) return data;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not read game state:', error.message);
  }
  return { state: null, recent: [] };
}

export function commitUpdate(fs, file, record, message, isState, resolveState = state => state) {
  if (typeof message.id !== 'string' || !message.id || message.id.length > 100) throw new Error('Invalid update ID');
  if (record.recent.includes(message.id)) return record;
  if (record.state && message.match && Object.entries(message.match)
    .some(([key, value]) => (record.state[key] ?? null) !== value)) throw new Error('The game changed while disconnected');
  const candidate = record.state ? applyChanges(record.state, message.changes) : message.seed;
  const state = resolveState(candidate, record.state);
  if (!isState(state)) throw new Error('Invalid game state');
  const next = { state, recent: [...record.recent.slice(-199), message.id] };
  const temporary = file + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(temporary, file);
  return next;
}
