const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const rooms = new Map();
let nextId = 1;

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    const filePath = path.join(__dirname, 'index.html');
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('index.html okunamadı');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Bulunamadı');
});

const wss = new WebSocket.Server({ server });

function randomSpawn(index, total) {
  const angle = (index / Math.max(1, total)) * Math.PI * 2 + Math.random() * 0.5;
  const radius = 14 + Math.random() * 24;
  const x = Math.max(8, Math.min(104, 56 + Math.cos(angle) * radius));
  const z = Math.max(8, Math.min(104, 56 + Math.sin(angle) * radius));
  return {
    x: Number(x.toFixed(2)),
    y: 6,
    z: Number(z.toFixed(2)),
    yaw: Number((Math.random() * Math.PI * 2).toFixed(2))
  };
}

function serializeRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    mode: room.mode,
    phase: room.phase,
    players: Array.from(room.players.values()).map(p => ({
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

function broadcast(room, payload, excludeId = null) {
  const raw = JSON.stringify(payload);
  for (const p of room.players.values()) {
    if (p.id !== excludeId && p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(raw);
    }
  }
}

function cleanupPlayer(client, kicked = false) {
  const code = client.roomCode;
  if (!code || !rooms.has(code)) return;
  const room = rooms.get(code);
  room.players.delete(client.id);
  client.roomCode = null;
  client.ready = false;
  client.alive = true;

  if (kicked && client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(JSON.stringify({ type: 'kicked_from_lobby' }));
  }

  broadcast(room, { type: 'peer_leave', id: client.id });

  if (room.players.size === 0) {
    rooms.delete(code);
    return;
  }

  if (room.hostId === client.id) {
    const nextHost = room.players.values().next().value;
    room.hostId = nextHost ? nextHost.id : null;
  }

  if (room.phase === 'playing') {
    const aliveList = Array.from(room.players.values()).filter(p => p.alive);
    if (aliveList.length === 1) {
      const winner = aliveList[0];
      room.phase = 'lobby';
      room.players.forEach(p => { p.ready = false; p.alive = true; });
      if (winner.ws.readyState === WebSocket.OPEN) {
        winner.ws.send(JSON.stringify({ type: 'match_win' }));
      }
    } else if (aliveList.length === 0) {
      room.phase = 'lobby';
      room.players.forEach(p => { p.ready = false; p.alive = true; });
    }
  }

  broadcast(room, { type: 'lobby_update', room: serializeRoom(room) });
}

wss.on('connection', (ws) => {
  const client = {
    id: 'p_' + (nextId++),
    name: 'Asker',
    roomCode: null,
    ready: false,
    alive: true,
    x: 56,
    y: 6,
    z: 56,
    yaw: 0,
    w: 0,
    ws
  };

  ws.on('message', (rawMsg) => {
    let data;
    try {
      data = JSON.parse(rawMsg.toString());
    } catch (_) {
      return;
    }

    if (data.type === 'join_lobby') {
      if (client.roomCode) cleanupPlayer(client, false);
      const code = String(data.room || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);
      if (!code) {
        ws.send(JSON.stringify({ type: 'error', message: 'Geçerli bir oda kodu gir.' }));
        return;
      }

      let room = rooms.get(code);
      if (!room) {
        room = {
          code,
          hostId: client.id,
          mode: data.mode || 'br',
          phase: 'lobby',
          players: new Map()
        };
        rooms.set(code, room);
      } else if (room.players.size >= 8) {
        ws.send(JSON.stringify({ type: 'error', message: 'Oda dolu (maksimum 8 oyuncu).' }));
        return;
      }

      client.name = String(data.name || 'Asker').trim().slice(0, 16) || 'Asker';
      client.roomCode = code;
      client.ready = false;
      client.alive = true;

      const peers = Array.from(room.players.values()).map(p => ({
        id: p.id,
        name: p.name,
        x: p.x,
        y: p.y,
        z: p.z,
        yaw: p.yaw,
        w: p.w
      }));

      room.players.set(client.id, client);

      ws.send(JSON.stringify({
        type: 'joined',
        id: client.id,
        room: serializeRoom(room),
        peers
      }));

      broadcast(room, {
        type: 'peer_join',
        id: client.id,
        name: client.name,
        x: client.x,
        y: client.y,
        z: client.z,
        yaw: client.yaw,
        w: client.w
      }, client.id);

      broadcast(room, { type: 'lobby_update', room: serializeRoom(room) });
      return;
    }

    const room = client.roomCode ? rooms.get(client.roomCode) : null;
    if (!room) return;

    if (data.type === 'toggle_ready') {
      client.ready = !client.ready;
      broadcast(room, { type: 'lobby_update', room: serializeRoom(room) });
    } else if (data.type === 'kick_player') {
      if (room.hostId === client.id && data.targetId && data.targetId !== client.id) {
        const target = room.players.get(data.targetId);
        if (target) cleanupPlayer(target, true);
      }
    } else if (data.type === 'leave_lobby') {
      cleanupPlayer(client, false);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'left_lobby' }));
      }
    } else if (data.type === 'start_match') {
      if (room.hostId !== client.id) {
        ws.send(JSON.stringify({ type: 'error', message: 'Maçı yalnızca oda kurucusu başlatabilir.' }));
        return;
      }
      const list = Array.from(room.players.values());
      if (list.length < 2) {
        ws.send(JSON.stringify({ type: 'error', message: 'Maç için en az 2 oyuncu gerekli.' }));
        return;
      }
      if (!list.every(p => p.ready)) {
        ws.send(JSON.stringify({ type: 'error', message: 'Tüm oyuncular Hazır olmalıdır.' }));
        return;
      }

      room.mode = data.mode || room.mode || 'br';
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
        spawns[p.id] = sp;
      });

      const roomSnap = serializeRoom(room);
      for (const p of list) {
        if (p.ws.readyState === WebSocket.OPEN) {
          p.ws.send(JSON.stringify({
            type: 'match_start',
            mode: room.mode,
            spawn: spawns[p.id],
            spawns,
            room: roomSnap
          }));
        }
      }
    } else if (data.type === 'state') {
      if (typeof data.x === 'number') client.x = data.x;
      if (typeof data.y === 'number') client.y = data.y;
      if (typeof data.z === 'number') client.z = data.z;
      if (typeof data.yaw === 'number') client.yaw = data.yaw;
      if (typeof data.w === 'number') client.w = data.w;

      broadcast(room, {
        type: 'state',
        id: client.id,
        name: client.name,
        x: client.x,
        y: client.y,
        z: client.z,
        yaw: client.yaw,
        w: client.w
      }, client.id);
    } else if (data.type === 'hit') {
      const target = room.players.get(data.targetId);
      if (target && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(JSON.stringify({
          type: 'hit',
          targetId: target.id,
          dmg: Number(data.dmg) || 20,
          fromId: client.id,
          fromName: client.name
        }));
      }
    } else if (data.type === 'player_died') {
      client.alive = false;
      const killerName = String(data.killerName || 'Rakip').slice(0, 24);
      broadcast(room, {
        type: 'peer_eliminated',
        id: client.id,
        name: client.name,
        killerName
      }, client.id);

      const aliveList = Array.from(room.players.values()).filter(p => p.alive);
      if (aliveList.length === 1) {
        const winner = aliveList[0];
        room.phase = 'lobby';
        room.players.forEach(p => { p.ready = false; p.alive = true; });
        if (winner.ws.readyState === WebSocket.OPEN) {
          winner.ws.send(JSON.stringify({ type: 'match_win' }));
        }
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(JSON.stringify({
            type: 'eliminated_to_lobby',
            killerName,
            room: serializeRoom(room)
          }));
        }
        broadcast(room, { type: 'lobby_update', room: serializeRoom(room) });
      } else {
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(JSON.stringify({
            type: 'eliminated_to_lobby',
            killerName,
            room: serializeRoom(room)
          }));
        }
        broadcast(room, { type: 'lobby_update', room: serializeRoom(room) });
      }
    }
  });

  ws.on('close', () => cleanupPlayer(client, false));
});

server.listen(PORT, () => {
  console.log('BlokRoyale 3D sunucusu çalışıyor: http://localhost:' + PORT);
});
