// === BLOKROYALE ÇOK OYUNCULU SUNUCU ===
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const os = require('os');

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  let file = req.url.split('?')[0];
  if (file === '/' || file === '') file = '/index.html';
  const filePath = path.join(__dirname, file);
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('404'); return; }
    const ext = path.extname(filePath);
    const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' }[ext] || 'text/plain';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server });
const rooms = new Map();
let nextId = 1;

function getOrCreateRoom(code) {
  if (!rooms.has(code)) {
    rooms.set(code, {
      code,
      players: new Map(),
      bots: [],
      config: { mode: 'br', maxPlayers: 15 }
    });
    console.log(`📦 Oda: ${code}`);
  }
  return rooms.get(code);
}

function broadcast(room, msg, excludeId = null) {
  const str = JSON.stringify(msg);
  for (const [id, p] of room.players) {
    if (id !== excludeId && p.ws.readyState === WebSocket.OPEN) p.ws.send(str);
  }
}

function spawnPos(dm) {
  if (dm) return { x: 56 + (Math.random() - 0.5) * 50, z: 56 + (Math.random() - 0.5) * 50 };
  return { x: 6 + Math.random() * 100, z: 6 + Math.random() * 100 };
}

setInterval(() => {
  for (const room of rooms.values()) {
    if (!room.bots.length || room.players.size === 0) continue;
    for (const b of room.bots) {
      if (b.dead) continue;
      if (b.tt === undefined || b.tt <= 0) {
        b.tt = 2 + Math.random() * 3;
        b.tx = 12 + Math.random() * 88;
        b.tz = 12 + Math.random() * 88;
      }
      b.tt -= 0.1;
      const dx = b.tx - b.x;
      const dz = b.tz - b.z;
      const dist = Math.hypot(dx, dz) || 1;
      if (dist > 0.6) {
        const sp = 0.35;
        b.x = Math.max(4, Math.min(108, b.x + (dx / dist) * sp));
        b.z = Math.max(4, Math.min(108, b.z + (dz / dist) * sp));
        b.yaw = Math.atan2(-dx, -dz);
      }
    }
    broadcast(room, {
      type: 'bots_pos',
      bots: room.bots.map(b => ({ id: b.id, x: b.x, y: b.y, z: b.z, yaw: b.yaw, hp: b.hp, dead: b.dead }))
    });
  }
}, 100);

wss.on('connection', (ws) => {
  const client = { id: nextId++, ws, room: null, roomCode: null, name: 'Oyuncu', ready: false };

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    if (msg.type === 'join') {
      const code = String(msg.room || 'BR-1234').toUpperCase().slice(0, 8);
      const room = getOrCreateRoom(code);
      if (room.players.size >= room.config.maxPlayers) {
        ws.send(JSON.stringify({ type: 'error', msg: 'Oda dolu (15/15)' }));
        return;
      }
      client.room = room;
      client.roomCode = code;
      client.name = String(msg.name || 'Oyuncu').slice(0, 16);
      const sp = spawnPos(msg.mode === 'dm');
      const player = {
        id: client.id, name: client.name,
        x: sp.x, y: 6, z: sp.z, yaw: 0, pitch: 0,
        hp: 100, armor: 0, weapon: 0, dead: false, kills: 0, ws: client.ws
      };
      room.players.set(client.id, player);
      client.ready = true;

      ws.send(JSON.stringify({
        type: 'welcome', id: client.id, room: code,
        config: room.config,
        players: Array.from(room.players.values()).map(p => ({
          id: p.id, name: p.name, x: p.x, y: p.y, z: p.z,
          yaw: p.yaw, hp: p.hp, weapon: p.weapon, dead: p.dead, kills: p.kills
        })),
        bots: room.bots.map(b => ({
          id: b.id, x: b.x, y: b.y, z: b.z, yaw: b.yaw,
          hp: b.hp, weapon: b.weapon, dead: b.dead
        }))
      }));

      broadcast(room, {
        type: 'player_join', id: client.id, name: client.name,
        x: sp.x, y: 6, z: sp.z
      }, client.id);

      console.log(`👤 ${client.name} → Oda ${code} (${room.players.size}/${room.config.maxPlayers})`);
      return;
    }

    if (!client.ready || !client.room) return;
    const room = client.room;
    const player = room.players.get(client.id);
    if (!player) return;

    if (msg.type === 'pos') {
      player.x = msg.x; player.y = msg.y; player.z = msg.z;
      player.yaw = msg.yaw; player.pitch = msg.pitch;
      broadcast(room, {
        type: 'pos', id: client.id,
        x: msg.x, y: msg.y, z: msg.z, yaw: msg.yaw, pitch: msg.pitch
      }, client.id);
    }

    if (msg.type === 'shoot') {
      broadcast(room, {
        type: 'shoot', id: client.id, weapon: msg.weapon,
        origin: msg.origin, dir: msg.dir
      }, client.id);
    }

    if (msg.type === 'hit') {
      const dmg = Math.max(1, Math.min(200, Number(msg.damage) || 0));
      if (String(msg.targetId).startsWith('b')) {
        const bot = room.bots.find(b => b.id === msg.targetId);
        if (bot && !bot.dead) {
          bot.hp -= dmg;
          if (bot.hp <= 0) {
            bot.hp = 0;
            bot.dead = true;
            player.kills++;
            room.bots = room.bots.filter(b => b.id !== bot.id);
            broadcast(room, {
              type: 'bots',
              bots: room.bots.map(b => ({
                id: b.id, x: b.x, y: b.y, z: b.z, yaw: b.yaw,
                hp: b.hp, weapon: b.weapon, dead: b.dead
              }))
            });
          }
        }
        return;
      }

      const target = room.players.get(msg.targetId);
      if (target && !target.dead) {
        target.hp -= dmg;
        if (target.hp <= 0) {
          target.hp = 0;
          target.dead = true;
          player.kills++;
          broadcast(room, {
            type: 'death', id: target.id,
            killer: client.id, killerName: client.name
          });
          console.log(`💀 ${target.name} → ${client.name} (${player.kills} kill)`);
        }
        broadcast(room, { type: 'hp', id: target.id, hp: target.hp, damage: dmg });
      }
    }

    if (msg.type === 'respawn') {
      const sp = spawnPos(room.config.mode === 'dm');
      player.x = sp.x; player.y = 6; player.z = sp.z;
      player.hp = 100; player.armor = 0; player.dead = false;
      broadcast(room, {
        type: 'respawn', id: client.id,
        x: sp.x, y: 6, z: sp.z, hp: 100
      });
    }

    if (msg.type === 'bot_add') {
      const count = Math.min(Math.max(1, Number(msg.count) || 1), 20);
      for (let i = 0; i < count; i++) {
        const sp = spawnPos(msg.mode === 'dm');
        room.bots.push({
          id: 'b' + (Date.now() + '_' + i + '_' + Math.random().toString(36).slice(2, 6)),
          x: sp.x, y: 6, z: sp.z, tx: sp.x, tz: sp.z, tt: 2, yaw: 0,
          hp: 100, weapon: Math.floor(Math.random() * 4), dead: false
        });
      }
      broadcast(room, {
        type: 'bots', bots: room.bots.map(b => ({
          id: b.id, x: b.x, y: b.y, z: b.z, yaw: b.yaw,
          hp: b.hp, weapon: b.weapon, dead: b.dead
        }))
      });
      console.log(`🤖 Oda ${client.roomCode}: +${count} bot (toplam ${room.bots.length})`);
    }

    if (msg.type === 'bot_clear') {
      room.bots = [];
      broadcast(room, { type: 'bots', bots: [] });
      console.log(`🧹 Oda ${client.roomCode}: botlar temizlendi`);
    }

    if (msg.type === 'chat') {
      broadcast(room, {
        type: 'chat', id: client.id, name: client.name,
        text: String(msg.text || '').slice(0, 80)
      });
    }

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', t: msg.t }));
    }
  });

  ws.on('close', () => {
    if (client.room) {
      const room = client.room;
      const code = client.roomCode;
      room.players.delete(client.id);
      broadcast(room, { type: 'player_leave', id: client.id });
      console.log(`👋 ${client.name} ayrıldı (Oda ${code})`);
      if (room.players.size === 0 && room.bots.length === 0 && code) {
        rooms.delete(code);
        console.log(`🗑️ Boş oda silindi: ${code}`);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log('');
  console.log('╔════════════════════════════════════════╗');
  console.log('║   🎮 BLOKROYALE ÇOK OYUNCULU SUNUCU    ║');
  console.log('╠════════════════════════════════════════╣');
  console.log(`║   🌐 http://localhost:${PORT}              ║`);
  console.log('╚════════════════════════════════════════╝');
  console.log('');
  console.log('💡 Aynı Wi-Fi için:');
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`   http://${net.address}:${PORT}`);
      }
    }
  }
  console.log('');
});
