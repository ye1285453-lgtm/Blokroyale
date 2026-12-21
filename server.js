const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS = 8;
const DM_KILL_TARGET = 15;
const rooms = new Map();
const clientsById = new Map();
const accountsById = new Map();

const ROOT_DIR = path.resolve(__dirname);
const DATA_DIR = path.join(ROOT_DIR, 'data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');

function loadAccounts() {
  try {
    if (!fs.existsSync(ACCOUNTS_FILE)) return;
    const raw = fs.readFileSync(ACCOUNTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v === 'object') {
          accountsById.set(String(k), {
            playerId: String(v.playerId || k),
            name: String(v.name || 'Asker').slice(0, 16),
            googlePlayLinked: !!v.googlePlayLinked,
            googleEmail: String(v.googleEmail || '').slice(0, 64),
            history: Array.isArray(v.history) ? v.history.slice(0, 25) : [],
            updatedAt: Number(v.updatedAt) || Date.now()
          });
        }
      }
    }
  } catch (_) {}
}

let saveTimer = null;
function scheduleSaveAccounts() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const obj = Object.fromEntries(accountsById.entries());
      const tmp = ACCOUNTS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp, ACCOUNTS_FILE);
    } catch (_) {}
  }, 500);
}

loadAccounts();

function makeId() {
  return crypto.randomBytes(4).toString('hex');
}

function sanitizeCode(val, maxLen = 12) {
  return String(val || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, maxLen);
}

function sanitizeName(val) {
  return String(val || '').trim().slice(0, 16) || 'Asker';
}

function sendJson(ws, payload) {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (_) {}
}

function broadcastRoom(room, payload, excludeId = null) {
  if (!room) return;
  for (const [pid, client] of room.clients.entries()) {
    if (pid === excludeId) continue;
    sendJson(client.ws, payload);
  }
}

function serializeRoom(room) {
  const players = [];
  for (const [pid, c] of room.clients.entries()) {
    players.push({
      id: pid,
      playerId: c.playerId || '',
      name: c.name,
      ready: !!c.ready,
      alive: c.alive !== false,
      kills: c.kills || 0,
      x: c.x,
      y: c.y,
      z: c.z,
      yaw: c.yaw || 0,
      w: c.w || 0
    });
  }
  return {
    code: room.code,
    hostId: room.hostId,
    mode: room.mode,
    phase: room.phase,
    players
  };
}

function buildSpawns(room) {
  const spawns = {};
  const count = Math.max(1, room.clients.size);
  let i = 0;
  for (const [pid, c] of room.clients.entries()) {
    const angle = (i / count) * Math.PI * 2;
    const radius = room.mode === '1v1' ? 16 : 22;
    const x = Math.max(8, Math.min(104, 56 + Math.cos(angle) * radius));
    const z = Math.max(8, Math.min(104, 56 + Math.sin(angle) * radius));
    const yaw = Math.atan2(56 - x, 56 - z);
    c.x = x;
    c.y = 6;
    c.z = z;
    c.yaw = yaw;
    c.alive = true;
    c.kills = 0;
    c.lastAttackerId = null;
    c.lastTs = 0;
    spawns[pid] = { x, y: 6, z, yaw };
    i++;
  }
  return spawns;
}

function finishRoomMatch(room, winnerClient = null) {
  if (!room) return;
  room.phase = 'lobby';
  for (const p of room.clients.values()) {
    p.ready = false;
    p.alive = true;
    p.lastAttackerId = null;
  }
  if (winnerClient) {
    sendJson(winnerClient.ws, { type: 'match_win', mode: room.mode });
  }
  broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
}

function checkMatchEndOnLeaveOrDeath(room) {
  if (!room || room.phase !== 'playing') return;
  if (room.mode === 'dm') {
    const leader = Array.from(room.clients.values()).find((p) => (p.kills || 0) >= DM_KILL_TARGET);
    if (leader) finishRoomMatch(room, leader);
    return;
  }
  const aliveList = Array.from(room.clients.values()).filter((p) => p.alive !== false);
  if (aliveList.length === 1) {
    finishRoomMatch(room, aliveList[0]);
  } else if (aliveList.length === 0) {
    finishRoomMatch(room, null);
  }
}

function removeFromRoom(client, reason = 'leave') {
  if (!client || !client.roomCode) return;
  const room = rooms.get(client.roomCode);
  const pid = client.id;
  client.roomCode = null;
  client.ready = false;
  client.alive = false;
  client.lastAttackerId = null;

  if (!room) return;
  room.clients.delete(pid);
  broadcastRoom(room, { type: 'peer_leave', id: pid, reason });

  if (room.clients.size === 0) {
    rooms.delete(room.code);
    return;
  }

  if (room.hostId === pid) {
    const nextHost = room.clients.keys().next().value;
    room.hostId = nextHost || null;
  }

  checkMatchEndOnLeaveOrDeath(room);
  broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
}

function findClientByPlayerId(targetPlayerId) {
  const norm = sanitizeCode(targetPlayerId, 16);
  if (!norm) return null;
  for (const c of clientsById.values()) {
    if (c && c.ws && c.ws.readyState === 1 && sanitizeCode(c.playerId, 16) === norm) {
      return c;
    }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function resolveSafePath(urlPath) {
  let cleanUrl;
  try {
    cleanUrl = decodeURIComponent((urlPath || '/').split('?')[0]);
  } catch (_) {
    return null;
  }
  const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
  const candidate = path.resolve(ROOT_DIR, rel);
  if (!candidate.startsWith(ROOT_DIR + path.sep) && candidate !== ROOT_DIR) {
    return null;
  }
  return candidate;
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: clientsById.size, accounts: accountsById.size }));
    return;
  }

  const filePath = resolveSafePath(urlPath);
  if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  const fallback = path.join(ROOT_DIR, 'index.html');
  if (fs.existsSync(fallback)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(fallback).pipe(res);
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server });

const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch (_) {}
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  });
}, 25000);

wss.on('close', () => clearInterval(heartbeat));

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const client = {
    id: makeId(),
    playerId: '',
    ws,
    name: 'Asker',
    roomCode: null,
    ready: false,
    alive: false,
    kills: 0,
    lastAttackerId: null,
    x: 56,
    y: 6,
    z: 56,
    yaw: 0,
    w: 0,
    lastTs: 0,
    lastStateAt: 0,
    lastHitAt: 0
  };
  clientsById.set(client.id, client);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.playerId) {
      const pidClean = sanitizeCode(msg.playerId, 16);
      if (pidClean) client.playerId = pidClean;
    }
    if (msg.name) {
      client.name = sanitizeName(msg.name);
    }

    if (msg.type === 'hello') {
      sendJson(ws, { type: 'hello_ack', id: client.id });
      return;
    }

    if (msg.type === 'account_sync') {
      const pid = client.playerId || makeId().toUpperCase();
      client.playerId = pid;
      const existing = accountsById.get(pid) || { playerId: pid, history: [] };
      existing.name = client.name;
      existing.googlePlayLinked = !!msg.googlePlayLinked;
      existing.googleEmail = String(msg.googleEmail || '').slice(0, 64);
      existing.updatedAt = Date.now();
      accountsById.set(pid, existing);
      scheduleSaveAccounts();
      sendJson(ws, { type: 'account_synced', account: existing });
      return;
    }

    if (msg.type === 'match_record') {
      const pid = client.playerId || makeId().toUpperCase();
      client.playerId = pid;
      const existing = accountsById.get(pid) || { playerId: pid, name: client.name, history: [] };
      if (msg.entry && typeof msg.entry === 'object') {
        existing.history.unshift({
          mode: String(msg.entry.mode || 'br').slice(0, 12),
          win: !!msg.entry.win,
          kills: Math.max(0, Number(msg.entry.kills) || 0),
          duration: Math.max(0, Number(msg.entry.duration) || 0),
          at: Date.now()
        });
        existing.history = existing.history.slice(0, 25);
      }
      accountsById.set(pid, existing);
      scheduleSaveAccounts();
      return;
    }

    if (msg.type === 'invite_friend') {
      const targetId = sanitizeCode(msg.targetPlayerId, 16);
      const roomCode = sanitizeCode(msg.room || client.roomCode || 'ODA101', 12) || 'ODA101';
      const target = findClientByPlayerId(targetId);
      if (!target) {
        sendJson(ws, { type: 'invite_status', ok: false, message: 'Oyuncu şu an çevrimiçi değil veya ID bulunamadı.' });
        return;
      }
      sendJson(target.ws, {
        type: 'friend_invite',
        fromName: client.name,
        fromPlayerId: client.playerId || '',
        room: roomCode,
        mode: ['br', 'dm', '1v1'].includes(msg.mode) ? msg.mode : 'br'
      });
      sendJson(ws, { type: 'invite_status', ok: true, message: `${target.name} (${targetId}) oyuncusuna davet gönderildi.` });
      return;
    }

    if (msg.type === 'join_lobby') {
      removeFromRoom(client, 'rejoin');
      const code = sanitizeCode(msg.room, 12);
      if (!code) {
        sendJson(ws, { type: 'error', message: 'Geçersiz oda kodu.' });
        return;
      }

      let room = rooms.get(code);
      if (!room) {
        room = {
          code,
          hostId: client.id,
          mode: ['br', 'dm', '1v1'].includes(msg.mode) ? msg.mode : 'br',
          phase: 'lobby',
          clients: new Map()
        };
        rooms.set(code, room);
      }

      if (room.clients.size >= MAX_PLAYERS) {
        sendJson(ws, { type: 'error', message: 'Oda dolu (maksimum 8 oyuncu).' });
        return;
      }

      client.name = sanitizeName(msg.name);
      client.roomCode = code;
      client.ready = false;
      client.alive = room.phase !== 'playing';
      client.kills = 0;
      client.lastAttackerId = null;
      room.clients.set(client.id, client);

      const peers = [];
      for (const [pid, c] of room.clients.entries()) {
        if (pid === client.id) continue;
        peers.push({
          id: pid,
          playerId: c.playerId || '',
          name: c.name,
          x: c.x,
          y: c.y,
          z: c.z,
          yaw: c.yaw,
          w: c.w
        });
      }

      sendJson(ws, {
        type: 'joined',
        id: client.id,
        room: serializeRoom(room),
        peers
      });

      broadcastRoom(
        room,
        {
          type: 'peer_join',
          id: client.id,
          playerId: client.playerId || '',
          name: client.name,
          x: client.x,
          y: client.y,
          z: client.z,
          yaw: client.yaw,
          w: client.w
        },
        client.id
      );
      broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
      return;
    }

    const room = client.roomCode ? rooms.get(client.roomCode) : null;
    if (!room) return;

    if (msg.type === 'toggle_ready') {
      client.ready = !client.ready;
      broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
    } else if (msg.type === 'start_match') {
      if (room.hostId !== client.id) {
        sendJson(ws, { type: 'error', message: 'Maçı yalnızca oda kurucusu başlatabilir.' });
        return;
      }
      const readyCount = Array.from(room.clients.values()).filter((p) => p.ready).length;
      if (room.clients.size < 2 || readyCount < 2) {
        sendJson(ws, { type: 'error', message: 'En az 2 hazır oyuncu gerekli.' });
        return;
      }
      if (['br', 'dm', '1v1'].includes(msg.mode)) room.mode = msg.mode;
      room.phase = 'playing';
      const spawns = buildSpawns(room);
      const roomSnapshot = serializeRoom(room);
      for (const [pid, c] of room.clients.entries()) {
        sendJson(c.ws, {
          type: 'match_start',
          mode: room.mode,
          spawn: spawns[pid],
          spawns,
          room: roomSnapshot
        });
      }
    } else if (msg.type === 'kick_player') {
      if (room.hostId !== client.id || room.phase !== 'lobby') return;
      const target = room.clients.get(msg.targetId);
      if (target && target.id !== client.id) {
        sendJson(target.ws, { type: 'kicked_from_lobby' });
        removeFromRoom(target, 'kicked');
      }
    } else if (msg.type === 'leave_lobby' || msg.type === 'return_to_lobby') {
      sendJson(ws, { type: 'left_lobby' });
      removeFromRoom(client, 'leave');
    } else if (msg.type === 'state') {
      if (room.phase !== 'playing' || client.alive === false) return;
      const now = Date.now();
      if (now - client.lastStateAt < 30) return;
      client.lastStateAt = now;

      const x = Number(msg.x);
      const y = Number(msg.y);
      const z = Number(msg.z);
      const yaw = Number(msg.yaw);
      const w = Number(msg.w) || 0;
      const ts = Number(msg.ts) || now;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
      if (client.lastTs && ts < client.lastTs - 150) return;

      client.x = Math.max(0, Math.min(112, x));
      client.y = Math.max(-5, Math.min(80, y));
      client.z = Math.max(0, Math.min(112, z));
      client.yaw = Number.isFinite(yaw) ? yaw : client.yaw;
      client.w = Math.max(0, Math.min(5, w | 0));
      client.lastTs = ts;

      broadcastRoom(
        room,
        {
          type: 'state',
          id: client.id,
          name: client.name,
          x: client.x,
          y: client.y,
          z: client.z,
          yaw: client.yaw,
          w: client.w,
          ts: client.lastTs
        },
        client.id
      );
    } else if (msg.type === 'hit') {
      if (room.phase !== 'playing' || client.alive === false) return;
      const now = Date.now();
      if (now - client.lastHitAt < 45) return;
      client.lastHitAt = now;

      const target = room.clients.get(msg.targetId);
      if (!target || target.id === client.id || target.alive === false) return;
      target.lastAttackerId = client.id;
      const dmg = Math.max(1, Math.min(150, Number(msg.dmg) || 20));
      sendJson(target.ws, {
        type: 'hit',
        targetId: target.id,
        fromId: client.id,
        fromName: client.name,
        dmg
      });
    } else if (msg.type === 'player_died') {
      if (room.phase !== 'playing' || client.alive === false) return;
      const killerCandidateId = (msg.killerId && room.clients.has(msg.killerId) && msg.killerId !== client.id)
        ? msg.killerId
        : client.lastAttackerId;

      if (killerCandidateId && room.clients.has(killerCandidateId) && killerCandidateId !== client.id) {
        const killer = room.clients.get(killerCandidateId);
        killer.kills = (killer.kills || 0) + 1;
      }

      broadcastRoom(room, {
        type: 'peer_eliminated',
        id: client.id,
        name: client.name,
        killerId: killerCandidateId || null,
        killerName: String(msg.killerName || 'Rakip').slice(0, 20)
      });

      client.lastAttackerId = null;

      if (room.mode === 'dm') {
        client.alive = true;
        checkMatchEndOnLeaveOrDeath(room);
        if (room.phase === 'playing') {
          broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
        }
        return;
      }

      client.alive = false;
      client.ready = false;
      checkMatchEndOnLeaveOrDeath(room);
      if (room.phase === 'playing') {
        broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
      }
    }
  });

  ws.on('close', () => {
    clientsById.delete(client.id);
    removeFromRoom(client, 'disconnect');
  });
  ws.on('error', () => {
    clientsById.delete(client.id);
    removeFromRoom(client, 'error');
  });
});

server.listen(PORT, () => {
  console.log(`BlokRoyale 3D sunucusu çalışıyor: http://localhost:${PORT}`);
});
