const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;
const DM_KILL_TARGET = 15;
const VALID_MODES = ['br_solo', 'br_duo', 'br_squad', 'dm', '1v1'];
const rooms = new Map();
const clientsById = new Map();
const accountsById = new Map();

function normalizeMode(rawMode, fallback = 'br_solo') {
  if (rawMode === 'br') return 'br_solo';
  if (typeof rawMode === 'string' && VALID_MODES.includes(rawMode)) return rawMode;
  return fallback;
}

function makeId() {
  return crypto.randomBytes(4).toString('hex');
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

function assignTeams(room) {
  if (!room) return;
  const mode = normalizeMode(room.mode);
  const teamSize = mode === 'br_squad' ? 4 : mode === 'br_duo' ? 2 : 1;
  const prefix = mode === 'br_squad' ? 'Manga' : mode === 'br_duo' ? 'Takım' : 'Solo';
  let idx = 0;
  for (const c of room.clients.values()) {
    if (teamSize === 1) {
      c.team = c.id;
      c.teamLabel = 'Solo';
    } else {
      const groupNum = Math.floor(idx / teamSize) + 1;
      c.team = `${prefix}_${groupNum}`;
      c.teamLabel = `${prefix} ${groupNum}`;
    }
    idx++;
  }
}

function serializeRoom(room) {
  const players = [];
  for (const [pid, c] of room.clients.entries()) {
    players.push({
      id: pid,
      playerId: c.playerId || '',
      name: c.name,
      team: c.team || pid,
      teamLabel: c.teamLabel || 'Solo',
      ready: !!c.ready,
      alive: c.alive !== false,
      kills: c.kills || 0,
      x: c.x,
      y: c.y,
      z: c.z,
      yaw: c.yaw || 0,
      w: c.w || 0,
      inCar: !!c.inCar,
      vehIdx: typeof c.vehIdx === 'number' ? c.vehIdx : -1,
      vehRot: typeof c.vehRot === 'number' ? c.vehRot : 0
    });
  }
  return {
    code: room.code,
    hostId: room.hostId,
    mode: normalizeMode(room.mode),
    phase: room.phase,
    players
  };
}

function buildSpawns(room) {
  assignTeams(room);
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
    c.z = z;
    c.yaw = yaw;
    c.inCar = false;
    c.vehIdx = -1;
    c.vehRot = 0;
    c.alive = true;
    c.kills = 0;
    c.lastAttackerId = null;
    c.lastTs = 0;
    spawns[pid] = { x, z, yaw, team: c.team, teamLabel: c.teamLabel };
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
    p.inCar = false;
    p.vehIdx = -1;
    p.lastAttackerId = null;
  }
  if (winnerClient) {
    sendJson(winnerClient.ws, {
      type: 'match_win',
      mode: normalizeMode(room.mode),
      team: winnerClient.team,
      teamLabel: winnerClient.teamLabel
    });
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
  const aliveTeams = new Set(aliveList.map((p) => p.team || p.id));

  if (aliveTeams.size === 1) {
    const winningTeam = aliveTeams.values().next().value;
    const winners = aliveList.filter((p) => (p.team || p.id) === winningTeam);
    for (const wClient of winners) {
      sendJson(wClient.ws, {
        type: 'match_win',
        mode: normalizeMode(room.mode),
        team: wClient.team,
        teamLabel: wClient.teamLabel
      });
    }
    room.phase = 'lobby';
    for (const p of room.clients.values()) {
      p.ready = false;
      p.alive = true;
      p.inCar = false;
      p.vehIdx = -1;
      p.lastAttackerId = null;
    }
    broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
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
  client.inCar = false;
  client.vehIdx = -1;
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

  assignTeams(room);
  checkMatchEndOnLeaveOrDeath(room);
  broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
}

function findClientByPlayerId(targetPlayerId) {
  const norm = String(targetPlayerId || '').trim().toUpperCase();
  if (!norm) return null;
  for (const c of clientsById.values()) {
    if (c && c.ws && c.ws.readyState === 1 && String(c.playerId || '').toUpperCase() === norm) {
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

const ROOT_DIR = path.resolve(__dirname);

function resolveSafePath(urlPath) {
  const cleanUrl = decodeURIComponent((urlPath || '/').split('?')[0]);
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

  const cutoff = Date.now() - 1000 * 60 * 60 * 24;
  for (const [accId, acc] of accountsById.entries()) {
    if (acc && typeof acc.updatedAt === 'number' && acc.updatedAt < cutoff) {
      accountsById.delete(accId);
    }
  }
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
    team: '',
    teamLabel: 'Solo',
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
    inCar: false,
    vehIdx: -1,
    vehRot: 0,
    lastTs: 0,
    lastStateAt: 0,
    lastHitAt: 0
  };
  client.team = client.id;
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
      const pidClean = String(msg.playerId).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 16);
      if (pidClean) client.playerId = pidClean;
    }
    if (msg.name) {
      client.name = String(msg.name).trim().slice(0, 16) || client.name;
    }

    if (msg.type === 'hello') {
      sendJson(ws, { type: 'hello_ack', id: client.id });
      return;
    }

    if (msg.type === 'account_sync') {
      const pid = client.playerId || makeId().toUpperCase();
      const existing = accountsById.get(pid) || { playerId: pid, history: [] };
      existing.name = client.name;
      existing.googlePlayLinked = !!msg.googlePlayLinked;
      existing.googleEmail = String(msg.googleEmail || '').slice(0, 64);
      existing.updatedAt = Date.now();
      accountsById.set(pid, existing);
      sendJson(ws, { type: 'account_synced', account: existing });
      return;
    }

    if (msg.type === 'match_record') {
      const pid = client.playerId || makeId().toUpperCase();
      const existing = accountsById.get(pid) || { playerId: pid, name: client.name, history: [] };
      if (msg.entry && typeof msg.entry === 'object') {
        existing.history.unshift({
          mode: normalizeMode(msg.entry.mode),
          win: !!msg.entry.win,
          kills: Math.max(0, Number(msg.entry.kills) || 0),
          duration: Math.max(0, Number(msg.entry.duration) || 0),
          at: Date.now()
        });
        existing.history = existing.history.slice(0, 25);
      }
      existing.updatedAt = Date.now();
      accountsById.set(pid, existing);
      return;
    }

    if (msg.type === 'invite_friend') {
      const targetId = String(msg.targetPlayerId || '').trim().toUpperCase();
      const roomCode = String(msg.room || client.roomCode || 'ODA101')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9-]/g, '')
        .slice(0, 12) || 'ODA101';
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
        mode: normalizeMode(msg.mode)
      });
      sendJson(ws, { type: 'invite_status', ok: true, message: `${target.name} (${targetId}) oyuncusuna davet gönderildi.` });
      return;
    }

    if (msg.type === 'join_lobby') {
      removeFromRoom(client, 'rejoin');
      const code = String(msg.room || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9-]/g, '')
        .slice(0, 12);
      if (!code) {
        sendJson(ws, { type: 'error', message: 'Geçersiz oda kodu.' });
        return;
      }

      let room = rooms.get(code);
      if (!room) {
        room = {
          code,
          hostId: client.id,
          mode: normalizeMode(msg.mode),
          phase: 'lobby',
          clients: new Map()
        };
        rooms.set(code, room);
      }

      if (room.clients.size >= MAX_PLAYERS) {
        sendJson(ws, { type: 'error', message: 'Oda dolu (maksimum 8 oyuncu).' });
        return;
      }

      client.name = String(msg.name || 'Asker').trim().slice(0, 16) || 'Asker';
      client.roomCode = code;
      client.ready = false;
      client.alive = room.phase !== 'playing';
      client.inCar = false;
      client.vehIdx = -1;
      client.kills = 0;
      client.lastAttackerId = null;
      room.clients.set(client.id, client);
      assignTeams(room);

      const peers = [];
      for (const [pid, c] of room.clients.entries()) {
        if (pid === client.id) continue;
        peers.push({
          id: pid,
          playerId: c.playerId || '',
          name: c.name,
          team: c.team,
          teamLabel: c.teamLabel,
          x: c.x,
          y: c.y,
          z: c.z,
          yaw: c.yaw,
          w: c.w,
          inCar: !!c.inCar,
          vehIdx: typeof c.vehIdx === 'number' ? c.vehIdx : -1,
          vehRot: typeof c.vehRot === 'number' ? c.vehRot : 0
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
          team: client.team,
          teamLabel: client.teamLabel,
          x: client.x,
          y: client.y,
          z: client.z,
          yaw: client.yaw,
          w: client.w,
          inCar: !!client.inCar,
          vehIdx: client.vehIdx,
          vehRot: client.vehRot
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
      if (msg.mode) room.mode = normalizeMode(msg.mode, room.mode);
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
    } else if (msg.type === 'leave_lobby') {
      sendJson(ws, { type: 'left_lobby' });
      removeFromRoom(client, 'leave');
    } else if (msg.type === 'state') {
      if (room.phase !== 'playing' || client.alive === false) return;
      const now = Date.now();
      if (now - client.lastStateAt < 15) return;
      client.lastStateAt = now;

      const x = Number(msg.x);
      const y = Number(msg.y);
      const z = Number(msg.z);
      const yaw = Number(msg.yaw);
      const w = Number(msg.w) || 0;
      const ts = Number(msg.ts) || now;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
      if (client.lastTs && ts < client.lastTs - 200) return;

      client.x = Math.max(0, Math.min(112, x));
      client.y = Math.max(-5, Math.min(80, y));
      client.z = Math.max(0, Math.min(112, z));
      client.yaw = Number.isFinite(yaw) ? yaw : client.yaw;
      client.w = Math.max(0, Math.min(5, w | 0));
      client.inCar = !!msg.inCar;
      client.vehIdx = typeof msg.vehIdx === 'number' && Number.isFinite(msg.vehIdx) ? (msg.vehIdx | 0) : -1;
      client.vehRot = typeof msg.vehRot === 'number' && Number.isFinite(msg.vehRot) ? msg.vehRot : client.yaw;
      client.lastTs = ts;

      broadcastRoom(
        room,
        {
          type: 'state',
          id: client.id,
          name: client.name,
          team: client.team,
          teamLabel: client.teamLabel,
          x: client.x,
          y: client.y,
          z: client.z,
          yaw: client.yaw,
          w: client.w,
          inCar: client.inCar,
          vehIdx: client.vehIdx,
          vehRot: client.vehRot,
          ts: client.lastTs
        },
        client.id
      );
    } else if (msg.type === 'veh_roadkill') {
      if (room.phase !== 'playing' || client.alive === false) return;
      const now = Date.now();
      if (now - client.lastHitAt < 80) return;
      client.lastHitAt = now;

      const target = room.clients.get(msg.targetId);
      if (!target || target.id === client.id || target.alive === false) return;
      if ((room.mode === 'br_duo' || room.mode === 'br_squad') && target.team && client.team && target.team === client.team) {
        return;
      }
      target.lastAttackerId = client.id;
      const dmg = Math.max(50, Math.min(200, Number(msg.dmg) || 120));
      sendJson(target.ws, {
        type: 'hit',
        targetId: target.id,
        fromId: client.id,
        fromName: `${client.name} (Araç)`,
        dmg,
        roadkill: true
      });
    } else if (msg.type === 'hit') {
      if (room.phase !== 'playing' || client.alive === false) return;
      const now = Date.now();
      if (now - client.lastHitAt < 35) return;
      client.lastHitAt = now;

      const target = room.clients.get(msg.targetId);
      if (!target || target.id === client.id || target.alive === false) return;
      if ((room.mode === 'br_duo' || room.mode === 'br_squad') && target.team && client.team && target.team === client.team) {
        return;
      }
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
        killerName: String(msg.killerName || 'Rakip').slice(0, 20)
      });

      client.lastAttackerId = null;
      client.inCar = false;
      client.vehIdx = -1;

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
