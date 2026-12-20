const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;
const MAP_N = 112;

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  const safeRel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.resolve(__dirname, safeRel);

  if (!filePath.startsWith(__dirname + path.sep) && filePath !== path.join(__dirname, 'index.html')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (urlPath === '/' || urlPath === '/index.html') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('index.html bulunamadi.');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime =
      ext === '.html' ? 'text/html; charset=utf-8' :
      ext === '.js' ? 'application/javascript; charset=utf-8' :
      ext === '.css' ? 'text/css; charset=utf-8' :
      ext === '.json' ? 'application/json; charset=utf-8' :
      'application/octet-stream';

    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server });
const rooms = new Map();
let nextClientId = 1;

function send(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room, payload, excludeId = null) {
  for (const p of room.players.values()) {
    if (p.id !== excludeId) {
      send(p.ws, payload);
    }
  }
}

function serializeRoom(room) {
  return {
    code: room.code,
    mode: room.mode,
    phase: room.phase,
    hostId: room.hostId,
    players: Array.from(room.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      ready: p.ready,
      alive: p.alive,
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: p.yaw,
      w: p.w
    }))
  };
}

function randomSpawn(index, total) {
  const angle = (index / Math.max(1, total)) * Math.PI * 2 + Math.random() * 0.6;
  const radius = 16 + Math.random() * 24;
  const cx = MAP_N / 2;
  const cz = MAP_N / 2;
  const x = Math.max(12, Math.min(MAP_N - 12, cx + Math.cos(angle) * radius));
  const z = Math.max(12, Math.min(MAP_N - 12, cz + Math.sin(angle) * radius));
  const yaw = Math.atan2(cx - x, cz - z);
  return {
    x: Number(x.toFixed(2)),
    y: 8,
    z: Number(z.toFixed(2)),
    yaw: Number(yaw.toFixed(2))
  };
}

function resetRoomToLobby(room) {
  room.phase = 'lobby';
  for (const p of room.players.values()) {
    p.ready = false;
    p.alive = true;
  }
  broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
}

function checkMatchWinner(room) {
  if (room.phase !== 'playing' || room.mode === 'dm') return;
  const alivePlayers = Array.from(room.players.values()).filter((p) => p.alive);
  if (room.players.size >= 2 && alivePlayers.length === 1) {
    const winner = alivePlayers[0];
    send(winner.ws, { type: 'match_win', winnerId: winner.id, winnerName: winner.name });
    resetRoomToLobby(room);
  } else if (alivePlayers.length === 0) {
    resetRoomToLobby(room);
  }
}

function cleanupPlayerFromRoom(ws) {
  const code = ws.roomCode;
  const pid = ws.clientId;
  ws.roomCode = null;
  if (!code || !rooms.has(code)) return;

  const room = rooms.get(code);
  const player = room.players.get(pid);
  if (!player) return;

  room.players.delete(pid);
  broadcastRoom(room, { type: 'peer_leave', id: pid });

  if (room.players.size === 0) {
    rooms.delete(code);
    return;
  }

  if (room.hostId === pid) {
    const nextHost = room.players.values().next().value;
    room.hostId = nextHost ? nextHost.id : null;
  }

  if (room.phase === 'playing') {
    checkMatchWinner(room);
  }

  broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
}

wss.on('connection', (ws) => {
  ws.clientId = 'p_' + nextClientId++;
  ws.playerName = 'Asker';
  ws.roomCode = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'join_lobby') {
      const code = String(msg.room || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9-]/g, '')
        .slice(0, 12);
      const name = String(msg.name || 'Asker').trim().slice(0, 16) || 'Asker';
      const mode = ['br', 'dm', '1v1'].includes(msg.mode) ? msg.mode : 'br';

      if (!code) {
        send(ws, { type: 'error', message: 'Geçerli bir oda kodu gir.' });
        return;
      }

      if (ws.roomCode) {
        cleanupPlayerFromRoom(ws);
      }

      let room = rooms.get(code);
      if (!room) {
        room = {
          code,
          mode,
          phase: 'lobby',
          hostId: ws.clientId,
          players: new Map()
        };
        rooms.set(code, room);
      } else if (room.players.size >= MAX_PLAYERS) {
        send(ws, { type: 'error', message: 'Oda dolu (maksimum ' + MAX_PLAYERS + ' oyuncu).' });
        return;
      }

      ws.playerName = name;
      ws.roomCode = code;

      const sp = randomSpawn(room.players.size, MAX_PLAYERS);
      const playerObj = {
        id: ws.clientId,
        ws,
        name,
        ready: false,
        alive: true,
        x: sp.x,
        y: sp.y,
        z: sp.z,
        yaw: sp.yaw,
        w: 0
      };

      const peers = Array.from(room.players.values()).map((p) => ({
        id: p.id,
        name: p.name,
        x: p.x,
        y: p.y,
        z: p.z,
        yaw: p.yaw,
        w: p.w
      }));

      room.players.set(ws.clientId, playerObj);

      send(ws, {
        type: 'joined',
        id: ws.clientId,
        room: serializeRoom(room),
        peers
      });

      broadcastRoom(
        room,
        {
          type: 'peer_join',
          id: ws.clientId,
          name,
          x: sp.x,
          y: sp.y,
          z: sp.z,
          yaw: sp.yaw,
          w: 0
        },
        ws.clientId
      );
      broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
      return;
    }

    const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
    if (!room) return;
    const me = room.players.get(ws.clientId);
    if (!me) return;

    if (msg.type === 'toggle_ready') {
      if (room.phase !== 'lobby') return;
      me.ready = !me.ready;
      broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
    } else if (msg.type === 'kick_player') {
      if (room.hostId !== ws.clientId || room.phase !== 'lobby') return;
      const target = room.players.get(msg.targetId);
      if (!target || target.id === ws.clientId) return;
      send(target.ws, { type: 'kicked_from_lobby' });
      cleanupPlayerFromRoom(target.ws);
    } else if (msg.type === 'leave_lobby') {
      cleanupPlayerFromRoom(ws);
      send(ws, { type: 'left_lobby' });
    } else if (msg.type === 'start_match') {
      if (room.hostId !== ws.clientId) {
        send(ws, { type: 'error', message: 'Maçı yalnızca oda kurucusu başlatabilir.' });
        return;
      }
      const list = Array.from(room.players.values());
      if (list.length < 2) {
        send(ws, { type: 'error', message: 'Maç başlatmak için en az 2 oyuncu gerekli.' });
        return;
      }
      if (!list.every((p) => p.ready)) {
        send(ws, { type: 'error', message: 'Tüm oyuncular Hazır olmalıdır.' });
        return;
      }

      if (['br', 'dm', '1v1'].includes(msg.mode)) {
        room.mode = msg.mode;
      }
      room.phase = 'playing';

      const spawns = {};
      list.forEach((p, idx) => {
        const sp = randomSpawn(idx, list.length);
        p.alive = true;
        p.ready = false;
        p.x = sp.x;
        p.y = sp.y;
        p.z = sp.z;
        p.yaw = sp.yaw;
        p.w = 0;
        spawns[p.id] = sp;
      });

      const roomSnapshot = serializeRoom(room);
      for (const p of list) {
        send(p.ws, {
          type: 'match_start',
          mode: room.mode,
          spawn: spawns[p.id],
          spawns,
          room: roomSnapshot
        });
      }
    } else if (msg.type === 'state') {
      if (room.phase !== 'playing' || !me.alive) return;
      if (typeof msg.x === 'number') me.x = msg.x;
      if (typeof msg.y === 'number') me.y = msg.y;
      if (typeof msg.z === 'number') me.z = msg.z;
      if (typeof msg.yaw === 'number') me.yaw = msg.yaw;
      if (typeof msg.w === 'number') me.w = msg.w;

      broadcastRoom(
        room,
        {
          type: 'state',
          id: me.id,
          name: me.name,
          x: me.x,
          y: me.y,
          z: me.z,
          yaw: me.yaw,
          w: me.w
        },
        me.id
      );
    } else if (msg.type === 'hit') {
      if (room.phase !== 'playing') return;
      const target = room.players.get(msg.targetId);
      if (!target || !target.alive || target.id === me.id) return;
      const dmg = Math.max(1, Math.min(200, Number(msg.dmg) || 20));
      send(target.ws, {
        type: 'hit',
        targetId: target.id,
        fromId: me.id,
        fromName: me.name,
        dmg
      });
    } else if (msg.type === 'player_died') {
      if (room.phase !== 'playing' || !me.alive) return;
      me.alive = false;
      const killerName = String(msg.killerName || 'Rakip').slice(0, 20);

      broadcastRoom(
        room,
        {
          type: 'peer_eliminated',
          id: me.id,
          name: me.name,
          killerName
        },
        me.id
      );

      send(ws, {
        type: 'eliminated_to_lobby',
        killerName,
        room: serializeRoom(room)
      });

      checkMatchWinner(room);
      broadcastRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
    }
  });

  ws.on('close', () => cleanupPlayerFromRoom(ws));
  ws.on('error', () => cleanupPlayerFromRoom(ws));
});

server.listen(PORT, () => {
  console.log('BlokRoyale sunucusu aktif: http://localhost:' + PORT);
});
