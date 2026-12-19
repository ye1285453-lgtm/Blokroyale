const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const app = express();
app.use(express.static(__dirname));
app.get('/health', (_req, res) => res.json({ ok: true, game: 'BlokRoyale 3D' }));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const rooms = new Map();
let nextId = 1;

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
function broadcast(room, data, except = null) {
  for (const p of room.players.values()) if (p.ws !== except) send(p.ws, data);
}
function getRoom(code) {
  if (!rooms.has(code)) rooms.set(code, { players: new Map(), bots: [] });
  return rooms.get(code);
}
function cleanName(value) {
  return String(value || 'Asker').replace(/[<>\"']/g, '').trim().slice(0, 16) || 'Asker';
}
function leave(ws) {
  const p = ws.player;
  if (!p) return;
  const room = rooms.get(p.room);
  if (room) {
    room.players.delete(p.id);
    broadcast(room, { type: 'player_leave', id: p.id });
    if (room.players.size === 0 && room.bots.length === 0) rooms.delete(p.room);
  }
  ws.player = null;
}

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'join') {
      if (ws.player) leave(ws);
      const roomCode = String(msg.room || 'BR-1234').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 8) || 'BR-1234';
      const room = getRoom(roomCode);
      if (room.players.size >= 15) return send(ws, { type: 'error', msg: 'Oda dolu (15 oyuncu).' });
      const id = String(nextId++);
      const player = {
        id, ws, room: roomCode, name: cleanName(msg.name),
        x: 56 + Math.random() * 4, y: 6, z: 56 + Math.random() * 4,
        yaw: 0, pitch: 0, hp: 100
      };
      ws.player = player;
      const existing = [...room.players.values()].map(({ ws: _ws, ...safe }) => safe);
      room.players.set(id, player);
      send(ws, {
        type: 'welcome', id, room: roomCode,
        players: [...existing, { id, name: player.name, x: player.x, y: player.y, z: player.z, yaw: 0, hp: 100 }],
        bots: room.bots
      });
      broadcast(room, { type: 'player_join', id, name: player.name, x: player.x, y: player.y, z: player.z, yaw: 0 }, ws);
      return;
    }

    const p = ws.player;
    if (!p) return;
    const room = rooms.get(p.room);
    if (!room) return;

    if (msg.type === 'pos') {
      for (const key of ['x', 'y', 'z', 'yaw', 'pitch']) {
        if (Number.isFinite(msg[key])) p[key] = Math.max(-10000, Math.min(10000, msg[key]));
      }
      broadcast(room, { type: 'pos', id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch }, ws);
    } else if (msg.type === 'shoot') {
      if (msg.origin && msg.dir && ['x','y','z'].every(k => Number.isFinite(msg.origin[k]) && Number.isFinite(msg.dir[k]))) {
        broadcast(room, { type: 'shoot', id: p.id, weapon: Number(msg.weapon) || 0, origin: msg.origin, dir: msg.dir }, ws);
      }
    } else if (msg.type === 'ping') {
      send(ws, { type: 'pong', t: msg.t });
    } else if (msg.type === 'chat') {
      const text = String(msg.text || '').replace(/[<>]/g, '').trim().slice(0, 180);
      if (text) broadcast(room, { type: 'chat', id: p.id, name: p.name, text });
    } else if (msg.type === 'bot_add') {
      const count = Math.max(1, Math.min(5, Number(msg.count) || 1));
      for (let i = 0; i < count && room.bots.length < 15; i++) {
        room.bots.push({ id: 'bot-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), x: 45 + Math.random() * 22, y: 6, z: 45 + Math.random() * 22, yaw: Math.random() * Math.PI * 2 });
      }
      broadcast(room, { type: 'bots', bots: room.bots });
    } else if (msg.type === 'bot_clear') {
      room.bots = [];
      broadcast(room, { type: 'bots', bots: [] });
    } else if (msg.type === 'respawn') {
      p.x = 50 + Math.random() * 12; p.y = 6; p.z = 50 + Math.random() * 12; p.hp = 100;
      broadcast(room, { type: 'respawn', id: p.id, x: p.x, y: p.y, z: p.z, hp: 100 });
    } else if (msg.type === 'death_ack') {
      broadcast(room, { type: 'death', id: p.id });
    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log(`BlokRoyale server running on ${PORT}`));
