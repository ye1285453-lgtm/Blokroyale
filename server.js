const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const N = 112;
const WL = 2;
const rooms = new Map();

function randomSpawnCoord() {
  for (let i = 0; i < 60; i++) {
    const x = Math.round((10 + Math.random() * (N - 20)) * 10) / 10;
    const z = Math.round((10 + Math.random() * (N - 20)) * 10) / 10;
    const h = 5 + 3.5 * Math.sin(x * 0.12) + 3.5 * Math.cos(z * 0.1);
    if (h > WL + 1.2) {
      return { x, y: Math.max(WL + 1.5, h + 1), z };
    }
  }
  return { x: 56, y: 7, z: 56 };
}

function getRoom(code) {
  if (!rooms.has(code)) {
    rooms.set(code, {
      code,
      phase: 'lobby', // 'lobby' | 'playing'
      mode: 'br',
      hostId: null,
      players: new Map()
    });
  }
  return rooms.get(code);
}

function serializeRoom(room) {
  return {
    code: room.code,
    phase: room.phase,
    mode: room.mode,
    hostId: room.hostId,
    players: Array.from(room.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      ready: !!p.ready,
      alive: p.alive !== false,
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: p.yaw,
      w: p.w
    }))
  };
}

function sendToRoom(room, payload, excludeId = null) {
  const raw = JSON.stringify(payload);
  for (const p of room.players.values()) {
    if (p.id !== excludeId && p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(raw);
    }
  }
}

function ensureHost(room) {
  if (!room.hostId || !room.players.has(room.hostId)) {
    const first = room.players.values().next().value;
    room.hostId = first ? first.id : null;
  }
}

function checkLastSurvivorWin(room) {
  if (room.phase !== 'playing') return;
  const alivePlayers = Array.from(room.players.values()).filter((p) => p.alive !== false);
  if (room.players.size >= 2 && alivePlayers.length <= 1) {
    const winner = alivePlayers[0] || null;
    room.phase = 'lobby';
    for (const p of room.players.values()) {
      p.ready = false;
      p.alive = true;
    }
    if (winner && winner.ws.readyState === WebSocket.OPEN) {
      winner.ws.send(JSON.stringify({
        type: 'match_win',
        room: serializeRoom(room),
        winnerId: winner.id,
        winnerName: winner.name
      }));
    }
    sendToRoom(room, {
      type: 'lobby_update',
      room: serializeRoom(room)
    }, winner ? winner.id : null);
  }
}

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  if (cleanUrl === '/' || cleanUrl === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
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

wss.on('connection', (ws) => {
  const id = Math.random().toString(36).slice(2, 9);
  let currentRoom = null;

  function leaveCurrentRoom(kicked = false) {
    if (!currentRoom) return;
    const room = currentRoom;
    currentRoom = null;
    room.players.delete(id);
    ensureHost(room);
    sendToRoom(room, { type: 'peer_leave', id });
    if (room.players.size === 0) {
      rooms.delete(room.code);
    } else {
      sendToRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
      checkLastSurvivorWin(room);
    }
    if (kicked && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'kicked_from_lobby' }));
    }
  }

  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }

    if (data.type === 'join_lobby') {
      leaveCurrentRoom(false);
      const code = String(data.room || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9-]/g, '')
        .slice(0, 12);
      const name = String(data.name || 'Asker').trim().slice(0, 16) || 'Asker';
      const mode = ['br', 'dm', '1v1'].includes(data.mode) ? data.mode : 'br';

      if (!code) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Lütfen geçerli bir oda kodu gir.' }));
        }
        return;
      }

      const room = getRoom(code);
      if (room.players.size === 0) {
        room.mode = mode;
      }
      const sp = randomSpawnCoord();
      const playerObj = {
        id,
        name,
        ready: false,
        alive: true,
        ws,
        x: sp.x,
        y: sp.y,
        z: sp.z,
        yaw: 0,
        w: 0
      };
      room.players.set(id, playerObj);
      ensureHost(room);
      currentRoom = room;

      const existingPeers = Array.from(room.players.values())
        .filter((p) => p.id !== id && p.alive !== false)
        .map((p) => ({
          id: p.id,
          name: p.name,
          x: p.x,
          y: p.y,
          z: p.z,
          yaw: p.yaw,
          w: p.w || 0
        }));

      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'joined',
          id,
          room: serializeRoom(room),
          peers: existingPeers
        }));
      }

      sendToRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
      sendToRoom(room, {
        type: 'peer_join',
        id,
        name,
        x: playerObj.x,
        y: playerObj.y,
        z: playerObj.z,
        yaw: 0,
        w: playerObj.w
      }, id);
      return;
    }

    if (!currentRoom) return;

    if (data.type === 'toggle_ready') {
      const me = currentRoom.players.get(id);
      if (me && currentRoom.phase === 'lobby') {
        me.ready = !me.ready;
        sendToRoom(currentRoom, { type: 'lobby_update', room: serializeRoom(currentRoom) });
      }
    } else if (data.type === 'kick_player') {
      if (currentRoom.hostId !== id) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Sadece oda kurucusu oyuncu atabilir.' }));
        }
        return;
      }
      const targetId = data.targetId;
      if (!targetId || targetId === id) return;
      const targetPlayer = currentRoom.players.get(targetId);
      if (!targetPlayer) return;

      currentRoom.players.delete(targetId);
      ensureHost(currentRoom);
      if (targetPlayer.ws.readyState === WebSocket.OPEN) {
        targetPlayer.ws.send(JSON.stringify({ type: 'kicked_from_lobby' }));
      }
      sendToRoom(currentRoom, { type: 'peer_leave', id: targetId });
      sendToRoom(currentRoom, { type: 'lobby_update', room: serializeRoom(currentRoom) });
      checkLastSurvivorWin(currentRoom);
    } else if (data.type === 'start_match') {
      if (currentRoom.hostId !== id) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Maçı sadece oda kurucusu başlatabilir.' }));
        }
        return;
      }
      const list = Array.from(currentRoom.players.values());
      if (list.length < 2) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Maç başlatmak için en az 2 oyuncu gerekli.' }));
        }
        return;
      }
      const allReady = list.every((p) => !!p.ready);
      if (!allReady) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Tüm oyuncular Hazır olmadan maç başlamaz!' }));
        }
        return;
      }

      currentRoom.phase = 'playing';
      if (['br', 'dm', '1v1'].includes(data.mode)) {
        currentRoom.mode = data.mode;
      }

      const spawns = {};
      for (const p of currentRoom.players.values()) {
        const sp = randomSpawnCoord();
        p.ready = false;
        p.alive = true;
        p.x = sp.x;
        p.y = sp.y;
        p.z = sp.z;
        p.yaw = Math.random() * Math.PI * 2;
        p.w = 0;
        spawns[p.id] = { x: p.x, y: p.y, z: p.z, yaw: p.yaw };
      }

      for (const p of currentRoom.players.values()) {
        if (p.ws.readyState === WebSocket.OPEN) {
          p.ws.send(JSON.stringify({
            type: 'match_start',
            mode: currentRoom.mode,
            room: serializeRoom(currentRoom),
            spawn: spawns[p.id],
            spawns
          }));
        }
      }
    } else if (data.type === 'state') {
      const me = currentRoom.players.get(id);
      if (!me || me.alive === false || currentRoom.phase !== 'playing') return;
      me.x = Number(data.x) || 56;
      me.y = Number(data.y) || 6;
      me.z = Number(data.z) || 56;
      me.yaw = Number(data.yaw) || 0;
      me.w = Number.isFinite(Number(data.w)) ? Number(data.w) : 0;
      sendToRoom(currentRoom, {
        type: 'state',
        id,
        name: me.name,
        x: me.x,
        y: me.y,
        z: me.z,
        yaw: me.yaw,
        w: me.w
      }, id);
    } else if (data.type === 'hit') {
      if (currentRoom.phase !== 'playing') return;
      const attacker = currentRoom.players.get(id);
      const target = currentRoom.players.get(data.targetId);
      if (!attacker || attacker.alive === false || !target || target.alive === false) return;
      const dmg = Math.max(1, Math.min(120, Number(data.dmg) || 20));
      if (target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(JSON.stringify({
          type: 'hit',
          fromId: id,
          fromName: attacker.name || 'Oyuncu',
          targetId: target.id,
          dmg
        }));
      }
    } else if (data.type === 'player_died') {
      const me = currentRoom.players.get(id);
      if (!me) return;
      me.alive = false;
      me.ready = false;
      sendToRoom(currentRoom, { type: 'peer_leave', id }, id);
      sendToRoom(currentRoom, {
        type: 'peer_eliminated',
        id,
        name: me.name || 'Oyuncu',
        killerName: data.killerName || 'Rakip'
      }, id);

      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'eliminated_to_lobby',
          room: serializeRoom(currentRoom),
          killerName: data.killerName || 'Rakip'
        }));
      }

      sendToRoom(currentRoom, { type: 'lobby_update', room: serializeRoom(currentRoom) });
      checkLastSurvivorWin(currentRoom);
    } else if (data.type === 'leave_lobby') {
      leaveCurrentRoom(false);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'left_lobby' }));
      }
    }
  });

  ws.on('close', () => leaveCurrentRoom(false));
});

server.listen(PORT, () => {
  console.log('BLOKROYALE SUNUCUSU ÇALIŞIYOR - PORT:', PORT);
});
