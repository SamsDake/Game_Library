// Jet Lag deduction board — sync server
// Holds one game state per room, broadcasts changes to all connected clients,
// and persists state to disk so rooms survive a server restart.
//
// Deploy on VPS:
//   npm install
//   node server.js          (or: PORT=3001 node server.js)
//   pm2 start server.js     (recommended for production)

const http = require('http');
const { WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');
const { readRecord, commitUpdate } = require('../../shared/sync-state.mjs');

const PORT = process.env.PORT || 3001;
const STATE_DIR = path.join(__dirname, 'state');

if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server });

// rooms: Map<roomId, { clients: Set<ws>, state: object|null }>
const rooms = new Map();

function isBoard(state) {
  return Array.isArray(state?.selectedIds) && Array.isArray(state.clues);
}

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    const file = path.join(STATE_DIR, `${roomId}.json`);
    rooms.set(roomId, { clients: new Set(), file, record: readRecord(fs, file, isBoard) });
  }
  return rooms.get(roomId);
}

wss.on('connection', (ws, req) => {
  const match = req.url?.match(/^\/room\/([a-zA-Z0-9_-]{2,32})$/);
  if (!match) {
    ws.close(4000, 'bad-room');
    return;
  }

  const roomId = match[1];
  const room = getRoom(roomId);
  room.clients.add(ws);
  console.log(`[room ${roomId}] client connected (${room.clients.size} total)`);

  const send = (client, ack, error, retry) => {
    if (client.readyState === 1) client.send(JSON.stringify({
      type: 'snapshot', state: room.record.state, ack, error, retry,
    }));
  };

  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message?.type === 'hello') {
      send(ws);
    } else if (message?.type === 'update') {
      try {
        room.record = commitUpdate(fs, room.file, room.record, message, isBoard);
        for (const client of room.clients) send(client, client === ws ? message.id : undefined);
      } catch (error) {
        console.warn(`[room ${roomId}] update failed:`, error.message);
        const retry = !!error.code;
        send(ws, retry ? undefined : message.id, 'Could not save this board edit.', retry);
      }
    }
  });

  ws.on('close', () => {
    room.clients.delete(ws);
    if (!room.clients.size) rooms.delete(roomId);
    console.log(`[room ${roomId}] client disconnected (${room.clients.size} remaining)`);
  });

  ws.on('error', (err) => {
    console.error(`[room ${roomId}] ws error:`, err.message);
  });
});

server.listen(PORT, () => {
  console.log(`Jetlag sync server listening on port ${PORT}`);
  console.log(`State directory: ${STATE_DIR}`);
});
