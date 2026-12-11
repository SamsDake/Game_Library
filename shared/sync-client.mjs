import { applyChanges, changesBetween } from './sync-state.mjs';

export function connectGame({ url, state, pending = [], rules, onState, onStatus = () => {}, normalize = state => state }) {
  let socket;
  let retry;
  let closed = false;
  let ready = false;
  let sending = false;
  let current = state;
  let queue = pending;
  let needsSeed = false;

  function sendNext() {
    if (!ready || sending || socket?.readyState !== WebSocket.OPEN) return;
    if (!queue.length) return;
    sending = true;
    socket.send(JSON.stringify({ type: 'update', ...queue[0], ...(needsSeed ? { seed: current } : {}) }));
  }

  function connect() {
    if (closed || !url) return;
    onStatus('connecting');
    const connection = new WebSocket(url);
    socket = connection;
    connection.onopen = () => connection.send(JSON.stringify({ type: 'hello' }));
    connection.onmessage = event => {
      try {
        const message = JSON.parse(event.data);
        if (message.type !== 'snapshot') return;
        needsSeed = !message.state;
        if (message.ack === queue[0]?.id && queue.length) {
          queue = queue.slice(1);
          sending = false;
        }
        if (message.state) {
          current = normalize(queue.reduce((result, update) => applyChanges(result, update.changes), message.state));
        } else if (!queue.length && !message.error) {
          queue = [{ id: makeId(), changes: [] }];
        }
        ready = true;
        onState(current, queue, message.error);
        if (message.retry) {
          connection.close();
          return;
        }
        onStatus('connected');
        sendNext();
      } catch (error) {
        console.warn('Could not synchronize game state:', error);
        connection.close();
      }
    };
    connection.onclose = () => {
      ready = false;
      sending = false;
      if (closed) return;
      onStatus('disconnected');
      retry = setTimeout(connect, 3000);
    };
    connection.onerror = () => connection.close();
  }

  connect();
  return {
    update(next) {
      const match = rules?.guard ? { [rules.guard]: current[rules.guard] ?? null } : undefined;
      // A new game replaces every field, including edits from other devices this one hasn't seen.
      const replacing = match && (next[rules.guard] ?? null) !== match[rules.guard];
      const changes = changesBetween(replacing ? {} : current, next, rules);
      current = next;
      if (url && changes.length) queue = [...queue, { id: makeId(), changes, match }];
      sendNext();
      return queue;
    },
    close() {
      closed = true;
      clearTimeout(retry);
      if (socket) {
        socket.onmessage = null;
        socket.close();
      }
    },
  };
}

function makeId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
