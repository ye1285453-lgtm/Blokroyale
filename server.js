const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const rooms = new Map();

function getRoom(code) {
  if (!rooms.has(code)) {
    rooms.set(code, {
      code,
      phase: 'lobby', // 'lobby' | 'playing'
      mode: 'br',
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
    players: Array.from(room.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      ready: !!p.ready,
      alive: p.alive !== false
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

function checkLastSurvivorWin(room, killerId = null) {
  if (room.phase !== 'playing') return;
  const alivePlayers = Array.from(room.players.values()).filter((p) => p.alive !== false);
  if (room.players.size >= 2 && alivePlayers.length === 1) {
    const winner = alivePlayers[0];
    room.phase = 'lobby';
    for (const p of room.players.values()) {
      p.ready = false;
      p.alive = true;
    }
    if (winner.ws.readyState === WebSocket.OPEN) {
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
    }, winner.id);
  } else if (alivePlayers.length === 0) {
    room.phase = 'lobby';
    for (const p of room.players.values()) {
      p.ready = false;
      p.alive = true;
    }
    sendToRoom(room, {
      type: 'lobby_update',
      room: serializeRoom(room)
    });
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

  function leaveCurrentRoom() {
    if (!currentRoom) return;
    const room = currentRoom;
    currentRoom = null;
    room.players.delete(id);
    sendToRoom(room, { type: 'peer_leave', id });
    if (room.players.size === 0) {
      rooms.delete(room.code);
    } else {
      sendToRoom(room, { type: 'lobby_update', room: serializeRoom(room) });
      checkLastSurvivorWin(room, null);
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
      leaveCurrentRoom();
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
      const idx = room.players.size;
      const playerObj = {
        id,
        name,
        ready: false,
        alive: true,
        ws,
        x: 56 + idx * 2.4,
        y: 6,
        z: 56,
        yaw: 0,
        w: 0
      };
      room.players.set(id, playerObj);
      currentRoom = room;

      const existingPeers = Array.from(room.players.values())
        .filter((p) => p.id !== id)
        .map((p) => ({
          id: p.id,
          name: p.name,
          x: p.x,
          y: p.y,
          z: p.z,
          yaw: p.yaw,
          w: p.w || 0,
          alive: p.alive !== false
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
        w: 0,
        alive: true
      }, id);
      return;
    }

    if (!currentRoom) return;

    if (data.type === 'toggle_ready') {
      const me = currentRoom.players.get(id);
      if (me) me.ready = !me.ready;
      sendToRoom(currentRoom, { type: 'lobby_update', room: serializeRoom(currentRoom) });
    } else if (data.type === 'start_match') {
      if (currentRoom.players.size < 1) return;
      currentRoom.phase = 'playing';
      if (['br', 'dm', '1v1'].includes(data.mode)) {
        currentRoom.mode = data.mode;
      }
      const baseX = 56;
      const baseZ = 56;
      let idx = 0;
      for (const p of currentRoom.players.values()) {
        p.ready = false;
        p.alive = true;
        p.x = baseX + idx * 2.4;
        p.z = baseZ;
        p.y = 6;
        p.yaw = 0;
        idx++;
      }
      sendToRoom(currentRoom, {
        type: 'match_start',
        mode: currentRoom.mode,
        room: serializeRoom(currentRoom),
        spawn: { x: baseX, z: baseZ }
      });
    } else if (data.type === 'state') {
      const me = currentRoom.players.get(id);
      if (!me || me.alive === false) return;
      me.x = Number(data.x) || 56;
      me.y = Number(data.y) || 6;
      me.z = Number(data.z) || 56;
      me.yaw = Number(data.yaw) || 0;
      me.w = Number(data.w) || 0;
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
      const attacker = currentRoom.players.get(id);
      const target = currentRoom.players.get(data.targetId);
      if (!target || target.alive === false) return;
      if (target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(JSON.stringify({
          type: 'hit',
          fromId: id,
          fromName: (attacker && attacker.name) || 'Oyuncu',
          targetId: data.targetId,
          dmg: Number(data.dmg) || 20
        }));
      }
    } else if (data.type === 'player_died') {
      const me = currentRoom.players.get(id);
      if (me) {
        me.alive = false;
        me.ready = false;
      }
      sendToRoom(currentRoom, { type: 'peer_leave', id }, id);
      sendToRoom(currentRoom, {
        type: 'peer_eliminated',
        id,
        name: (me && me.name) || 'Oyuncu',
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
      checkLastSurvivorWin(currentRoom, id);
    } else if (data.type === 'leave_lobby') {
      leaveCurrentRoom();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'left_lobby' }));
      }
    }
  });

  ws.on('close', leaveCurrentRoom);
});

server.listen(PORT, () => {
  console.log('BLOKROYALE SUNUCUSU ÇALIŞIYOR - PORT:', PORT);
});
