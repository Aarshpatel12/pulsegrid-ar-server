import cors from 'cors';
import express from 'express';
import http from 'http';
import { Server } from 'socket.io';

const PORT = Number(process.env.PORT) || 3001;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_HP = 150;
const MAX_SHIELD = 100;
const RESPAWN_LOCKOUT_MS = 5000;
const DEFAULT_MATCH_DURATION = 180;
const BOT_ID = '__TEST_BOT__';

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

const rooms = new Map();
const socketToRoom = new Map();

function getMaxPlayersForMode(mode) {
  return mode === 'tdm' ? 6 : 4; // Teams 3v3 (6p), FFA & Overdrive (4p)
}

function generateRoomCode() {
  for (let tries = 0; tries < 50; tries++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(code)) return code;
  }
  return `X${Math.floor(100 + Math.random() * 900)}`;
}

function createPlayer({ id, callsign, team, isHost = false, isBot = false, weaponId = 'viper' }) {
  return {
    id,
    callsign: String(callsign || 'OPERATOR').toUpperCase().slice(0, 14),
    team: team || 'none',
    isHost,
    isBot,
    ready: isHost || isBot,
    hp: MAX_HP,
    maxHp: MAX_HP,
    shield: MAX_SHIELD,
    maxShield: MAX_SHIELD,
    kills: 0,
    deaths: 0,
    score: 0,
    damageDealt: 0,
    headshots: 0,
    streak: 0,
    alive: true,
    respawnAt: 0,
    weaponId: weaponId || 'viper',
  };
}

function syncTestBot(room) {
  const existingIdx = room.players.findIndex((p) => p.id === BOT_ID);
  if (room.testBotEnabled) {
    const botTeam = room.mode === 'tdm' ? 'red' : 'none';
    const botWeapon = room.mode === 'overdrive' ? 'rhino' : 'viper';
    if (existingIdx === -1) {
      room.players.push(
        createPlayer({
          id: BOT_ID,
          callsign: room.mode === 'overdrive' ? 'APEX-BOT' : 'SIM-TARGET',
          team: botTeam,
          isHost: false,
          isBot: true,
          weaponId: botWeapon,
        })
      );
    } else {
      room.players[existingIdx].team = botTeam;
      room.players[existingIdx].weaponId = botWeapon;
    }
  } else if (existingIdx !== -1) {
    room.players.splice(existingIdx, 1);
  }
}

function serializeRoom(room) {
  return {
    code: room.code,
    mode: room.mode,
    status: room.status,
    hostId: room.hostId,
    matchDuration: room.matchDuration,
    timeRemaining: Math.max(0, room.timeRemaining),
    round: room.round ?? 0,
    autoReturnAt: room.autoReturnAt,
    testBotEnabled: room.testBotEnabled,
    maxPlayers: getMaxPlayersForMode(room.mode),
    players: room.players,
    teamScores: room.teamScores,
    winner: room.winner,
  };
}

function startFreshRound(room) {
  syncTestBot(room);
  room.status = 'playing';
  room.round = (room.round || 0) + 1;
  room.timeRemaining = room.matchDuration;
  room.autoReturnAt = undefined;
  room.teamScores = { blue: 0, red: 0 };
  room.winner = undefined;
  room.players.forEach((p) => {
    p.hp = MAX_HP;
    p.shield = MAX_SHIELD;
    p.kills = 0;
    p.deaths = 0;
    p.score = 0;
    p.damageDealt = 0;
    p.headshots = 0;
    p.streak = 0;
    p.alive = true;
    p.respawnAt = 0;
    if (room.mode === 'overdrive') p.weaponId = 'rhino';
  });
  io.to(room.code).emit('match_started', serializeRoom(room));
  broadcastRoom(room);
}

function sendRoomToLobby(room) {
  room.status = 'lobby';
  room.timeRemaining = room.matchDuration;
  room.autoReturnAt = undefined;
  room.winner = undefined;
  room.players.forEach((p) => {
    p.hp = MAX_HP;
    p.shield = MAX_SHIELD;
    p.alive = true;
    p.respawnAt = 0;
  });
  io.to(room.code).emit('returned_to_lobby', serializeRoom(room));
  broadcastRoom(room);
}

function broadcastRoom(room) {
  io.to(room.code).emit('room_state', serializeRoom(room));
}

function assignTeamForJoin(room, requestedTeam) {
  if (room.mode !== 'tdm') return 'none';
  if (requestedTeam === 'blue' || requestedTeam === 'red') return requestedTeam;
  const blueCount = room.players.filter((p) => p.team === 'blue').length;
  const redCount = room.players.filter((p) => p.team === 'red').length;
  return blueCount <= redCount ? 'blue' : 'red';
}

function computeWinner(room) {
  if (room.mode === 'tdm') {
    if (room.teamScores.blue > room.teamScores.red) return { type: 'team', label: 'BLUE TEAM VICTORY' };
    if (room.teamScores.red > room.teamScores.blue) return { type: 'team', label: 'RED TEAM VICTORY' };
    return { type: 'draw', label: 'TEAM DRAW' };
  }
  const sorted = [...room.players].sort((a, b) => b.score - a.score || b.kills - a.kills);
  if (sorted.length === 0) return { type: 'draw', label: 'NO WINNER' };
  if (sorted.length > 1 && sorted[0].score === sorted[1].score && sorted[0].kills === sorted[1].kills) {
    return { type: 'draw', label: 'TIE MATCH' };
  }
  return { type: 'player', label: `${sorted[0].callsign} WINS` };
}

function leaveCurrentRoom(socket) {
  const code = socketToRoom.get(socket.id);
  if (!code) return;
  socket.leave(code);
  socketToRoom.delete(socket.id);

  const room = rooms.get(code);
  if (!room) return;
  room.players = room.players.filter((p) => p.id !== socket.id);
  const humanPlayers = room.players.filter((p) => !p.isBot);

  if (humanPlayers.length === 0) {
    rooms.delete(code);
    return;
  }
  if (room.hostId === socket.id) {
    room.hostId = humanPlayers[0].id;
    humanPlayers[0].isHost = true;
    humanPlayers[0].ready = true;
  }
  broadcastRoom(room);
}

function normalizeMode(m) {
  if (m === 'tdm') return 'tdm';
  if (m === 'overdrive') return 'overdrive';
  return 'ffa';
}

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', activeRooms: rooms.size, uptimeSec: Math.round(process.uptime()) });
});

app.get('/api/room/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase().trim();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found' });
  res.json({ ok: true, room: serializeRoom(room) });
});

io.on('connection', (socket) => {
  socket.on('create_room', (payload = {}, ack) => {
    leaveCurrentRoom(socket);
    const code = generateRoomCode();
    const mode = normalizeMode(payload.mode);
    const duration = Math.max(60, Math.min(600, Number(payload.matchDuration) || DEFAULT_MATCH_DURATION));
    const hostPlayer = createPlayer({
      id: socket.id,
      callsign: payload.callsign || 'HOST',
      team: mode === 'tdm' ? 'blue' : 'none',
      isHost: true,
      weaponId: mode === 'overdrive' ? 'rhino' : payload.weaponId || 'viper',
    });

    const room = {
      code,
      mode,
      status: 'lobby',
      hostId: socket.id,
      matchDuration: duration,
      timeRemaining: duration,
      round: 0,
      autoReturnAt: undefined,
      testBotEnabled: Boolean(payload.testBotEnabled),
      players: [hostPlayer],
      teamScores: { blue: 0, red: 0 },
      winner: undefined,
    };

    syncTestBot(room);
    rooms.set(code, room);
    socketToRoom.set(socket.id, code);
    socket.join(code);

    if (typeof ack === 'function') ack({ ok: true, room: serializeRoom(room) });
    broadcastRoom(room);
  });

  socket.on('join_room', (payload = {}, ack) => {
    const code = String(payload.code || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) {
      if (typeof ack === 'function') ack({ ok: false, error: `Room "${code}" not found` });
      return;
    }
    const maxP = getMaxPlayersForMode(room.mode);
    if (room.players.filter((p) => !p.isBot).length >= maxP) {
      if (typeof ack === 'function') ack({ ok: false, error: `Room is full (max ${maxP} players for ${room.mode.toUpperCase()})` });
      return;
    }

    leaveCurrentRoom(socket);
    const player = createPlayer({
      id: socket.id,
      callsign: payload.callsign || 'OPERATIVE',
      team: assignTeamForJoin(room, payload.team),
      isHost: false,
      weaponId: room.mode === 'overdrive' ? 'rhino' : payload.weaponId || 'viper',
    });
    room.players.push(player);
    socketToRoom.set(socket.id, code);
    socket.join(code);

    if (typeof ack === 'function') ack({ ok: true, room: serializeRoom(room) });
    broadcastRoom(room);
  });

  socket.on('update_lobby', (payload = {}, ack) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room) return;
    const player = room.players.find((p) => p.id === socket.id);
    if (!player) return;

    if (typeof payload.weaponId === 'string' && room.mode !== 'overdrive') player.weaponId = payload.weaponId;
    if (typeof payload.ready === 'boolean') player.ready = payload.ready;
    if (room.mode === 'tdm' && (payload.team === 'blue' || payload.team === 'red')) player.team = payload.team;

    if (room.hostId === socket.id && room.status === 'lobby') {
      if (payload.mode === 'ffa' || payload.mode === 'tdm' || payload.mode === 'overdrive') {
        room.mode = payload.mode;
        room.players.forEach((p, idx) => {
          if (room.mode === 'overdrive') p.weaponId = 'rhino';
          if (p.isBot) p.team = room.mode === 'tdm' ? 'red' : 'none';
          else p.team = room.mode === 'tdm' ? (idx % 2 === 0 ? 'blue' : 'red') : 'none';
        });
      }
      if (typeof payload.testBotEnabled === 'boolean') {
        room.testBotEnabled = payload.testBotEnabled;
        syncTestBot(room);
      }
    }

    if (typeof ack === 'function') ack({ ok: true, room: serializeRoom(room) });
    broadcastRoom(room);
  });

  socket.on('start_match', (_payload, ack) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Room not found' });
      return;
    }
    startFreshRound(room);
    if (typeof ack === 'function') ack({ ok: true, room: serializeRoom(room) });
  });

  // 1-click restart inside the exact same reusable room (callable by anyone in the room!)
  socket.on('restart_match', (_payload, ack) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Room not found' });
      return;
    }
    startFreshRound(room);
    if (typeof ack === 'function') ack({ ok: true, room: serializeRoom(room) });
  });

  socket.on('player_shot', (payload = {}, ack) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room || room.status !== 'playing') {
      if (typeof ack === 'function') ack({ ok: false, hit: false });
      return;
    }

    const attacker = room.players.find((p) => p.id === socket.id);
    if (!attacker || !attacker.alive) {
      if (typeof ack === 'function') ack({ ok: false, hit: false });
      return;
    }

    let target = null;
    if (payload.isBotTarget || payload.targetId === BOT_ID) {
      target = room.players.find((p) => p.id === BOT_ID);
    } else if (payload.targetId) {
      target = room.players.find((p) => p.id === payload.targetId && p.id !== socket.id);
    }
    if (!target) {
      const enemies = room.players.filter((p) => {
        if (p.id === socket.id || !p.alive) return false;
        if (room.mode === 'tdm' && attacker.team !== 'none' && p.team === attacker.team) return false;
        return true;
      });
      target = enemies[0] || null;
    }

    if (!target || !target.alive) {
      if (typeof ack === 'function') ack({ ok: false, hit: false });
      return;
    }

    if (room.mode === 'tdm' && attacker.team !== 'none' && target.team === attacker.team) {
      if (typeof ack === 'function') ack({ ok: false, hit: false });
      return;
    }

    const rawDamage = Math.max(5, Math.min(220, Number(payload.damage) || 25));
    const distance = Math.max(1, Math.min(60, Number(payload.distance) || 6));
    const headshot = Boolean(payload.headshot);
    const falloff = distance > 18 ? Math.max(0.65, 1 - (distance - 18) * 0.015) : 1;
    const finalDamage = Math.round(rawDamage * falloff * (headshot ? 1.5 : 1));

    const shielded = target.shield > 0;
    let remainingDmg = finalDamage;
    if (target.shield > 0) {
      const absorbed = Math.min(target.shield, remainingDmg);
      target.shield -= absorbed;
      remainingDmg -= absorbed;
    }
    if (remainingDmg > 0) target.hp = Math.max(0, target.hp - remainingDmg);

    attacker.damageDealt += finalDamage;
    attacker.score += headshot ? 15 : 10;

    let eliminated = false;
    if (target.hp <= 0 && target.alive) {
      eliminated = true;
      target.alive = false;
      target.deaths += 1;
      target.streak = 0;
      target.respawnAt = Date.now() + RESPAWN_LOCKOUT_MS;
      attacker.kills += 1;
      attacker.streak += 1;
      if (headshot) attacker.headshots += 1;
      attacker.score += headshot ? 150 : 100;

      if (room.mode === 'tdm' && (attacker.team === 'blue' || attacker.team === 'red')) {
        room.teamScores[attacker.team] += 1;
      }

      io.to(room.code).emit('kill_feed', {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        killer: attacker.callsign,
        victim: target.callsign,
        weapon: String(payload.weaponName || payload.weaponId || 'LASER').toUpperCase(),
        headshot,
        team: attacker.team,
        timestamp: Date.now(),
      });
    }

    if (!target.isBot) {
      io.to(target.id).emit('player_damaged', {
        attackerId: attacker.id,
        attackerCallsign: attacker.callsign,
        damage: finalDamage,
        hp: target.hp,
        shield: target.shield,
        headshot,
        eliminated,
        respawnSeconds: eliminated ? RESPAWN_LOCKOUT_MS / 1000 : 0,
      });
    }

    broadcastRoom(room);
    if (typeof ack === 'function') {
      ack({ ok: true, hit: true, shielded, eliminated, finalDamage, headshot });
    }
  });

  // Bring ALL players back into the same room lobby without destroying it!
  socket.on('rematch', () => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room) return;
    sendRoomToLobby(room);
  });

  socket.on('return_to_lobby', () => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room) return;
    sendRoomToLobby(room);
  });

  socket.on('leave_room', () => leaveCurrentRoom(socket));
  socket.on('disconnect', () => leaveCurrentRoom(socket));
});

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    // Automatically return everyone back into the SAME room lobby 15s after match end!
    if (room.status === 'ended' && room.autoReturnAt && now >= room.autoReturnAt) {
      sendRoomToLobby(room);
      continue;
    }
    if (room.status !== 'playing') continue;
    let changed = false;

    for (const p of room.players) {
      if (!p.alive && p.respawnAt > 0 && now >= p.respawnAt) {
        p.alive = true;
        p.hp = MAX_HP;
        p.shield = MAX_SHIELD;
        p.respawnAt = 0;
        changed = true;
        if (!p.isBot) io.to(p.id).emit('player_respawned', { hp: p.hp, shield: p.shield });
      }
    }

    room.timeRemaining = Math.max(0, room.timeRemaining - 1);
    changed = true;

    if (room.timeRemaining <= 0) {
      room.status = 'ended';
      room.winner = computeWinner(room);
      room.autoReturnAt = Date.now() + 15000;
      io.to(room.code).emit('match_ended', serializeRoom(room));
    }

    if (changed) broadcastRoom(room);
  }
}, 1000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[PulseGrid AR Server] listening on http://localhost:${PORT}`);
});
