import cors from 'cors';
import express from 'express';
import http from 'http';
import { Server } from 'socket.io';

const PORT = Number(process.env.PORT) || 3001;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_HP = 150;
const MAX_SHIELD = 100;
const RESPAWN_LOCKOUT_MS = 5000;
const REVIVE_DURATION_SEC = 6;
const REVIVE_MAX_DIST_M = 12;
const KNOCK_BLEED_PER_SEC = 3;
const AIRDROP_MAX_DIST_M = 14;
const AIRDROP_INTERVAL_SEC = 45;
const AIRDROP_DESCENT_MPS = 4;
const DEFAULT_MATCH_DURATION = 180;
const ROYALE_HIDE_SECONDS = 60;
const ROYALE_SQUADS = ['alpha', 'bravo', 'charlie', 'delta'];
const AIRDROP_LOOT_POOL = [
  { rewardType: 'armor', label: 'LVL-3 ARMOR + FULL HP' },
  { rewardType: 'weapon', weaponId: 'rail_sniper', label: 'LONGSHOT .50 SNIPER' },
  { rewardType: 'weapon', weaponId: 'rhino', label: 'M-134 VULCAN MINIGUN' },
  { rewardType: 'supply', label: 'MEDKIT + 2 NADES + BOOST' },
];
const ROYALE_PHASES = [
  { holdSec: 30, shrinkSec: 40, nextRatio: 0.6, dps: 4, label: 'PHASE 1' },
  { holdSec: 25, shrinkSec: 35, nextRatio: 0.3, dps: 8, label: 'PHASE 2' },
  { holdSec: 20, shrinkSec: 30, nextRatio: 0.12, dps: 14, label: 'PHASE 3' },
  { holdSec: 15, shrinkSec: 25, nextRatio: 0.0, dps: 22, label: 'FINAL ZONE' },
];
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
const lastShotAt = new Map(); // Anti-cheat server-side fire-rate limiter
const lastPosAt = new Map();  // Rate limit GPS/position packets per socket

const MAX_DAMAGE_BY_WEAPON = {
  viper: 65,
  onyx: 85,
  pulse_ar: 60,
  plasma_smg: 48,
  volt_shotgun: 135,
  phantom_burst: 120,
  rail_sniper: 215,
  rhino: 75,
};
const MIN_SHOT_MS_BY_WEAPON = {
  viper: 110,
  onyx: 170,
  pulse_ar: 65,
  plasma_smg: 45,
  volt_shotgun: 380,
  phantom_burst: 180,
  rail_sniper: 550,
  rhino: 40,
};
const MAX_RANGE_BY_WEAPON = {
  viper: 45,
  onyx: 45,
  pulse_ar: 85,
  plasma_smg: 48,
  volt_shotgun: 24,
  phantom_burst: 90,
  rail_sniper: 150,
  rhino: 70,
};
const OUTFIT_COLOR_IDS = ['red', 'blue', 'green', 'yellow', 'orange', 'pink', 'black', 'white'];

function pickUniqueOutfitColor(room, requested) {
  if (typeof requested === 'string' && OUTFIT_COLOR_IDS.includes(requested)) return requested;
  const used = new Set(room ? room.players.filter((p) => !p.isBot).map((p) => p.outfitColor) : []);
  return OUTFIT_COLOR_IDS.find((c) => !used.has(c)) || OUTFIT_COLOR_IDS[0];
}

function angleDeltaRad(a, b) {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

function getMaxPlayersForMode(mode) {
  if (mode === 'royale') return 16; // 4 squads × 4 players
  return mode === 'tdm' ? 6 : 4; // Teams 3v3 (6p), FFA & Overdrive (4p)
}

function clampArenaRadius(r) {
  const n = Number(r);
  if (!Number.isFinite(n)) return 100;
  return Math.max(50, Math.min(300, Math.round(n)));
}

function pickRandomNextCircle(center, radius, nextRadius, arenaRadius) {
  const maxOffset = Math.max(0, radius - nextRadius);
  const angle = Math.random() * Math.PI * 2;
  const dist = Math.random() * maxOffset * 0.72;
  let nx = center.x + Math.cos(angle) * dist;
  let nz = center.z + Math.sin(angle) * dist;
  // Keep next circle comfortably inside the outer 100m arena boundary
  const maxFromOrigin = Math.max(0, arenaRadius - nextRadius);
  const dOrigin = Math.hypot(nx, nz);
  if (dOrigin > maxFromOrigin && dOrigin > 0) {
    nx = (nx / dOrigin) * maxFromOrigin;
    nz = (nz / dOrigin) * maxFromOrigin;
  }
  return { x: Number(nx.toFixed(1)), z: Number(nz.toFixed(1)) };
}

function createInitialZoneState(arenaRadius, centerLat = null, centerLng = null) {
  const nextRadius = Number((arenaRadius * ROYALE_PHASES[0].nextRatio).toFixed(1));
  const nextCenter = pickRandomNextCircle({ x: 0, z: 0 }, arenaRadius, nextRadius, arenaRadius);
  return {
    arenaRadius,
    centerLat,
    centerLng,
    phase: 0, // 0 = 1-minute HIDE & POSITION phase
    phaseLabel: 'HIDE & POSITION',
    phaseTimeRemaining: ROYALE_HIDE_SECONDS,
    shrinking: false,
    damagePerSec: 0,
    currentCenter: { x: 0, z: 0 },
    currentRadius: arenaRadius,
    nextCenter,
    nextRadius,
    _startCenter: { x: 0, z: 0 },
    _startRadius: arenaRadius,
    _phaseTotalSec: ROYALE_HIDE_SECONDS,
  };
}

function serializeZone(z) {
  if (!z) return undefined;
  return {
    arenaRadius: z.arenaRadius,
    centerLat: z.centerLat,
    centerLng: z.centerLng,
    phase: z.phase,
    phaseLabel: z.phaseLabel,
    phaseTimeRemaining: Math.max(0, Math.ceil(z.phaseTimeRemaining)),
    shrinking: z.shrinking,
    damagePerSec: z.damagePerSec,
    currentCenter: { x: Number(z.currentCenter.x.toFixed(1)), z: Number(z.currentCenter.z.toFixed(1)) },
    currentRadius: Number(z.currentRadius.toFixed(1)),
    nextCenter: z.nextCenter,
    nextRadius: z.nextRadius,
  };
}

function generateRoomCode() {
  for (let tries = 0; tries < 50; tries++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(code)) return code;
  }
  return `X${Math.floor(100 + Math.random() * 900)}`;
}

function createPlayer({ id, callsign, team, isHost = false, isBot = false, weaponId = 'viper', outfitColor = 'red' }) {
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
    knocked: false,
    knockHp: 0,
    revivingBy: null,
    reviveProgress: 0,
    respawnAt: 0,
    weaponId: weaponId || 'viper',
    outfitColor: OUTFIT_COLOR_IDS.includes(outfitColor) ? outfitColor : 'red',
    x: 0,
    z: 0,
    heading: 0,
    gpsAccuracy: undefined,
    outsideZone: false,
  };
}

function syncTestBot(room) {
  // Remove old bots from other modes cleanly when switching modes
  room.players = room.players.filter((p) => !p.isBot);
  if (!room.testBotEnabled) return;

  if (room.mode === 'royale') {
    const r = room.arenaRadius || 100;
    const bots = [
      { id: BOT_ID, callsign: 'BRV-BOT', team: 'bravo', x: r * 0.34, z: -r * 0.28 },
      { id: '__ROYALE_BOT_2__', callsign: 'CHL-BOT', team: 'charlie', x: -r * 0.32, z: r * 0.25 },
      { id: '__ROYALE_BOT_3__', callsign: 'DLT-BOT', team: 'delta', x: r * 0.14, z: r * 0.38 },
    ];
    for (const b of bots) {
      const p = createPlayer({
        id: b.id,
        callsign: b.callsign,
        team: b.team,
        isHost: false,
        isBot: true,
        weaponId: 'pulse_ar',
      });
      p.x = Number(b.x.toFixed(1));
      p.z = Number(b.z.toFixed(1));
      room.players.push(p);
    }
    return;
  }

  const botTeam = room.mode === 'tdm' ? 'red' : 'none';
  const botWeapon = room.mode === 'overdrive' ? 'rhino' : 'viper';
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
}

function serializeAirdrop(d) {
  return {
    id: d.id,
    x: Number(d.x.toFixed(1)),
    z: Number(d.z.toFixed(1)),
    altitude: Number(Math.max(0, d.altitude).toFixed(1)),
    looted: Boolean(d.looted),
    lootLabel: d.lootLabel,
    weaponId: d.weaponId,
  };
}

function spawnAirdrop(room) {
  if (!room.zone) return;
  const active = (room.airdrops || []).filter((d) => !d.looted);
  if (active.length >= 2) return;
  const r = Math.max(8, room.zone.currentRadius * 0.65);
  const angle = Math.random() * Math.PI * 2;
  const dist = Math.random() * r;
  const x = room.zone.currentCenter.x + Math.cos(angle) * dist;
  const z = room.zone.currentCenter.z + Math.sin(angle) * dist;
  const pick = AIRDROP_LOOT_POOL[Math.floor(Math.random() * AIRDROP_LOOT_POOL.length)];
  const drop = {
    id: `drop-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    x,
    z,
    altitude: 60,
    looted: false,
    rewardType: pick.rewardType,
    weaponId: pick.weaponId,
    lootLabel: pick.label,
  };
  room.airdrops = [...active, drop];
  io.to(room.code).emit('kill_feed', {
    id: `drop-kf-${Date.now()}`,
    killer: 'COMMAND',
    victim: 'SUPPLY DROP INBOUND',
    weapon: 'AIRDROP',
    timestamp: Date.now(),
  });
}

function checkRoyaleMatchEnd(room) {
  if (room.mode !== 'royale' || room.status !== 'playing') return false;
  const standingSquads = new Set(room.players.filter((p) => p.alive && !p.knocked).map((p) => p.team));
  const anyAliveSquads = new Set(room.players.filter((p) => p.alive).map((p) => p.team));
  if (anyAliveSquads.size <= 1 || standingSquads.size === 0) {
    // Eliminate any remaining knocked players from losing squads
    const winTeam = standingSquads.size === 1 ? [...standingSquads][0] : null;
    if (winTeam) {
      room.players.forEach((p) => {
        if (p.alive && p.knocked && p.team !== winTeam) {
          p.alive = false;
          p.knocked = false;
        }
      });
    }
    room.status = 'ended';
    room.winner = computeWinner(room);
    room.autoReturnAt = Date.now() + 15000;
    io.to(room.code).emit('match_ended', serializeRoom(room));
    return true;
  }
  return false;
}

function serializeRoom(room) {
  const now = Date.now();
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
    arenaRadius: room.arenaRadius || 100,
    zone: room.mode === 'royale' ? serializeZone(room.zone) : undefined,
    airdrops: room.mode === 'royale' ? (room.airdrops || []).filter((d) => !d.looted).map(serializeAirdrop) : undefined,
    pings: room.mode === 'royale' ? (room.pings || []).filter((pg) => now - pg.createdAt < 18000) : undefined,
    players: room.players,
    teamScores: room.teamScores,
    winner: room.winner,
  };
}

function startFreshRound(room) {
  syncTestBot(room);
  room.status = 'playing';
  room.round = (room.round || 0) + 1;
  room.airdrops = [];
  room.pings = [];
  room._dropCooldownSec = 10;
  if (room.mode === 'royale') {
    const r = clampArenaRadius(room.arenaRadius || 100);
    room.arenaRadius = r;
    const prevLat = room.zone?.centerLat ?? room.arenaLat ?? null;
    const prevLng = room.zone?.centerLng ?? room.arenaLng ?? null;
    room.zone = createInitialZoneState(r, prevLat, prevLng);
    // Total match runtime = 60s hide + sum of hold/shrink phases (340s total)
    room.timeRemaining = ROYALE_HIDE_SECONDS + ROYALE_PHASES.reduce((sum, ph) => sum + ph.holdSec + ph.shrinkSec, 0);
  } else {
    room.zone = undefined;
    room.timeRemaining = room.matchDuration;
  }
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
    p.knocked = false;
    p.knockHp = 0;
    p.revivingBy = null;
    p.reviveProgress = 0;
    p.respawnAt = 0;
    p.outsideZone = false;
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
  room.airdrops = [];
  room.pings = [];
  room.players.forEach((p) => {
    p.hp = MAX_HP;
    p.shield = MAX_SHIELD;
    p.alive = true;
    p.knocked = false;
    p.knockHp = 0;
    p.revivingBy = null;
    p.reviveProgress = 0;
    p.respawnAt = 0;
  });
  io.to(room.code).emit('returned_to_lobby', serializeRoom(room));
  broadcastRoom(room);
}

function broadcastRoom(room) {
  io.to(room.code).emit('room_state', serializeRoom(room));
}

function assignTeamForJoin(room, requestedTeam) {
  if (room.mode === 'royale') {
    if (ROYALE_SQUADS.includes(requestedTeam)) return requestedTeam;
    const counts = Object.fromEntries(ROYALE_SQUADS.map((s) => [s, room.players.filter((p) => !p.isBot && p.team === s).length]));
    return ROYALE_SQUADS.reduce((best, s) => (counts[s] < counts[best] ? s : best), 'alpha');
  }
  if (room.mode !== 'tdm') return 'none';
  if (requestedTeam === 'blue' || requestedTeam === 'red') return requestedTeam;
  const blueCount = room.players.filter((p) => p.team === 'blue').length;
  const redCount = room.players.filter((p) => p.team === 'red').length;
  return blueCount <= redCount ? 'blue' : 'red';
}

function computeWinner(room) {
  if (room.mode === 'royale') {
    const alive = room.players.filter((p) => p.alive);
    const squads = [...new Set(alive.map((p) => p.team).filter((t) => ROYALE_SQUADS.includes(t)))];
    if (squads.length === 1) return { type: 'team', label: `SQUAD ${squads[0].toUpperCase()} VICTORY!` };
    if (alive.length === 1) return { type: 'player', label: `${alive[0].callsign} VICTORY!` };
    if (alive.length === 0) return { type: 'draw', label: 'ZONE CLAIMED ALL' };
  }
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
  if (m === 'royale') return 'royale';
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
    const arenaRadius = clampArenaRadius(payload.arenaRadius || 100);
    const hostPlayer = createPlayer({
      id: socket.id,
      callsign: payload.callsign || 'HOST',
      team: mode === 'tdm' ? 'blue' : mode === 'royale' ? 'alpha' : 'none',
      isHost: true,
      weaponId: mode === 'overdrive' ? 'rhino' : payload.weaponId || 'viper',
      outfitColor: pickUniqueOutfitColor(null, payload.outfitColor),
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
      arenaRadius,
      arenaLat: null,
      arenaLng: null,
      zone: mode === 'royale' ? createInitialZoneState(arenaRadius) : undefined,
      airdrops: [],
      pings: [],
      _dropCooldownSec: 10,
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
      outfitColor: pickUniqueOutfitColor(room, payload.outfitColor),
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
    if (typeof payload.outfitColor === 'string' && OUTFIT_COLOR_IDS.includes(payload.outfitColor)) {
      player.outfitColor = payload.outfitColor;
    }
    if (room.mode === 'tdm' && (payload.team === 'blue' || payload.team === 'red')) player.team = payload.team;
    if (room.mode === 'royale' && ROYALE_SQUADS.includes(payload.team)) player.team = payload.team;

    if (room.hostId === socket.id && room.status === 'lobby') {
      if (payload.mode === 'ffa' || payload.mode === 'tdm' || payload.mode === 'overdrive' || payload.mode === 'royale') {
        room.mode = payload.mode;
        room.players.forEach((p, idx) => {
          if (room.mode === 'overdrive') p.weaponId = 'rhino';
          if (p.isBot) return;
          if (room.mode === 'tdm') p.team = idx % 2 === 0 ? 'blue' : 'red';
          else if (room.mode === 'royale') p.team = ROYALE_SQUADS[idx % ROYALE_SQUADS.length];
          else p.team = 'none';
        });
        room.zone = room.mode === 'royale' ? createInitialZoneState(room.arenaRadius || 100, room.arenaLat, room.arenaLng) : undefined;
        syncTestBot(room);
      }
      if (payload.arenaRadius !== undefined) {
        room.arenaRadius = clampArenaRadius(payload.arenaRadius);
        if (room.mode === 'royale') {
          room.zone = createInitialZoneState(room.arenaRadius, room.arenaLat, room.arenaLng);
        }
      }
      if (typeof payload.testBotEnabled === 'boolean') {
        room.testBotEnabled = payload.testBotEnabled;
        syncTestBot(room);
      }
    }

    if (typeof ack === 'function') ack({ ok: true, room: serializeRoom(room) });
    broadcastRoom(room);
  });

  socket.on('set_arena_center', (payload = {}, ack) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room || room.hostId !== socket.id) return;
    const lat = Number(payload.lat);
    const lng = Number(payload.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    room.arenaLat = lat;
    room.arenaLng = lng;
    if (room.zone) {
      room.zone.centerLat = lat;
      room.zone.centerLng = lng;
    }
    if (typeof ack === 'function') ack({ ok: true, room: serializeRoom(room) });
    broadcastRoom(room);
  });

  socket.on('player_position', (payload = {}) => {
    const nowMs = Date.now();
    if (nowMs - (lastPosAt.get(socket.id) || 0) < 250) return;
    lastPosAt.set(socket.id, nowMs);
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room || room.mode !== 'royale') return;
    const p = room.players.find((pl) => pl.id === socket.id);
    if (!p) return;
    const maxTrack = (room.arenaRadius || 100) * 2.5;
    const x = Number(payload.x);
    const z = Number(payload.z);
    if (Number.isFinite(x) && Number.isFinite(z)) {
      p.x = Number(Math.max(-maxTrack, Math.min(maxTrack, x)).toFixed(1));
      p.z = Number(Math.max(-maxTrack, Math.min(maxTrack, z)).toFixed(1));
    }
    if (Number.isFinite(Number(payload.heading))) p.heading = Number(payload.heading);
    if (Number.isFinite(Number(payload.accuracy))) p.gpsAccuracy = Math.round(Number(payload.accuracy));
  });

  socket.on('skip_hide_phase', () => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room || room.hostId !== socket.id || room.mode !== 'royale' || room.status !== 'playing' || !room.zone) return;
    if (room.zone.phase === 0) {
      room.zone.phase = 1;
      room.zone.phaseLabel = `${ROYALE_PHASES[0].label} HOLD`;
      room.zone.phaseTimeRemaining = ROYALE_PHASES[0].holdSec;
      room.zone._phaseTotalSec = ROYALE_PHASES[0].holdSec;
      room.zone.shrinking = false;
      room.zone.damagePerSec = ROYALE_PHASES[0].dps;
      room._dropCooldownSec = 6;
      broadcastRoom(room);
    }
  });

  // Squad Revive Start/Cancel (PUBG-style 6s revive for knocked teammates!)
  socket.on('revive_start', (payload = {}, ack) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room || room.status !== 'playing') return;
    const reviver = room.players.find((p) => p.id === socket.id);
    const target = room.players.find((p) => p.id === payload.targetId);
    if (!reviver || !target || !reviver.alive || reviver.knocked || !target.alive || !target.knocked || reviver.id === target.id) {
      if (typeof ack === 'function') ack({ ok: false, error: 'INVALID_TARGET' });
      return;
    }
    if (reviver.team !== target.team || reviver.team === 'none') {
      if (typeof ack === 'function') ack({ ok: false, error: 'NOT_TEAMMATE' });
      return;
    }
    if (room.mode === 'royale' && typeof reviver.gpsAccuracy === 'number' && reviver.gpsAccuracy <= 20 && typeof target.gpsAccuracy === 'number' && target.gpsAccuracy <= 20) {
      const dist = Math.hypot((target.x || 0) - (reviver.x || 0), (target.z || 0) - (reviver.z || 0));
      if (dist > REVIVE_MAX_DIST_M) {
        if (typeof ack === 'function') ack({ ok: false, error: 'TOO_FAR' });
        return;
      }
    }
    target.revivingBy = reviver.id;
    target.reviveProgress = target.reviveProgress || 0;
    broadcastRoom(room);
    if (typeof ack === 'function') ack({ ok: true });
  });

  socket.on('revive_cancel', () => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room) return;
    let changed = false;
    room.players.forEach((p) => {
      if (p.revivingBy === socket.id) {
        p.revivingBy = null;
        p.reviveProgress = 0;
        changed = true;
      }
    });
    if (changed) broadcastRoom(room);
  });

  // Supply Airdrop Loot Claim
  socket.on('claim_airdrop', (payload = {}, ack) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room || room.mode !== 'royale' || room.status !== 'playing') {
      if (typeof ack === 'function') ack({ ok: false });
      return;
    }
    const p = room.players.find((pl) => pl.id === socket.id);
    const drop = (room.airdrops || []).find((d) => d.id === payload.crateId && !d.looted);
    if (!p || !p.alive || p.knocked || !drop || drop.altitude > 4) {
      if (typeof ack === 'function') ack({ ok: false, error: 'UNAVAILABLE' });
      return;
    }
    const dist = Math.hypot((p.x || 0) - drop.x, (p.z || 0) - drop.z);
    if (dist > AIRDROP_MAX_DIST_M) {
      if (typeof ack === 'function') ack({ ok: false, error: 'TOO_FAR' });
      return;
    }
    drop.looted = true;
    let weaponId = undefined;
    let healBonus = false;
    let grenadesBonus = 0;
    const coinsBonus = 75;
    if (drop.rewardType === 'armor') {
      p.hp = MAX_HP;
      p.shield = MAX_SHIELD;
    } else if (drop.rewardType === 'weapon' && drop.weaponId) {
      weaponId = drop.weaponId;
      p.weaponId = drop.weaponId;
      p.shield = Math.min(MAX_SHIELD, p.shield + 50);
    } else {
      healBonus = true;
      grenadesBonus = 2;
      p.hp = Math.min(MAX_HP, p.hp + 60);
    }
    p.score += 120;
    io.to(room.code).emit('kill_feed', {
      id: `loot-${Date.now()}`,
      killer: p.callsign,
      victim: drop.lootLabel,
      weapon: 'AIRDROP',
      team: p.team,
      timestamp: Date.now(),
    });
    const reward = { crateId: drop.id, label: drop.lootLabel, weaponId, healBonus, grenadesBonus, coinsBonus, hp: p.hp, shield: p.shield };
    io.to(p.id).emit('airdrop_claimed', reward);
    broadcastRoom(room);
    if (typeof ack === 'function') ack({ ok: true, reward });
  });

  // Squad Map Ping Marker
  socket.on('squad_ping', (payload = {}) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room || room.mode !== 'royale') return;
    const p = room.players.find((pl) => pl.id === socket.id);
    if (!p) return;
    const x = Number(payload.x);
    const z = Number(payload.z);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    room.pings = (room.pings || []).filter((pg) => pg.by !== p.callsign && Date.now() - pg.createdAt < 18000);
    room.pings.push({
      id: `pg-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      team: p.team,
      x: Number(x.toFixed(1)),
      z: Number(z.toFixed(1)),
      by: p.callsign,
      createdAt: Date.now(),
    });
    broadcastRoom(room);
  });

  // Server-synced Heal / Boost items (so teammates see live HP/Shield bars refill!)
  socket.on('use_heal', (payload = {}, ack) => {
    const code = socketToRoom.get(socket.id);
    const room = code ? rooms.get(code) : null;
    if (!room || room.status !== 'playing') return;
    const p = room.players.find((pl) => pl.id === socket.id);
    if (!p || !p.alive || p.knocked) {
      if (typeof ack === 'function') ack({ ok: false });
      return;
    }
    const kind = String(payload.kind || '');
    if (kind === 'bandage') p.hp = Math.min(120, p.hp + 35);
    else if (kind === 'medkit') p.hp = MAX_HP;
    else if (kind === 'drink') p.shield = Math.min(MAX_SHIELD, p.shield + 55);
    else {
      if (typeof ack === 'function') ack({ ok: false });
      return;
    }
    broadcastRoom(room);
    if (typeof ack === 'function') ack({ ok: true, hp: p.hp, shield: p.shield });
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
    if (!attacker || !attacker.alive || attacker.knocked) {
      if (typeof ack === 'function') ack({ ok: false, hit: false });
      return;
    }

    // Safety-lock all weapons during Zone Royale's 1-minute HIDE & POSITION phase!
    if (room.mode === 'royale' && room.zone && room.zone.phase === 0) {
      if (typeof ack === 'function') ack({ ok: false, hit: false, error: 'HIDE_PHASE' });
      return;
    }

    // Server-side anti-cheat fire-rate guard (prevents modified clients spamming instant-kill shots!)
    const wId = String(payload.weaponId || '');
    const nowMs = Date.now();
    const minInterval = MIN_SHOT_MS_BY_WEAPON[wId] ?? 55;
    if (nowMs - (lastShotAt.get(socket.id) || 0) < minInterval) {
      if (typeof ack === 'function') ack({ ok: false, hit: false, error: 'RATE_LIMITED' });
      return;
    }
    lastShotAt.set(socket.id, nowMs);

    // STRICT TARGET RESOLUTION: NEVER fall back to damaging a random enemies[0] player!
    // Prevents shooting bystanders/parents/strangers in the room from hitting real players.
    let target = null;
    if (payload.targetId) {
      target = room.players.find((p) => p.id === payload.targetId && p.id !== socket.id);
    } else if (payload.isBotTarget) {
      target = room.players.find((p) => p.isBot && p.alive) || room.players.find((p) => p.id === BOT_ID);
    }

    if (!target) {
      if (typeof ack === 'function') ack({ ok: false, hit: false, error: 'NO_TARGET_LOCK' });
      return;
    }
    if (!target.alive) {
      if (typeof ack === 'function') ack({ ok: false, hit: false, error: 'TARGET_ELIMINATED' });
      return;
    }
    if ((room.mode === 'tdm' || room.mode === 'royale') && attacker.team !== 'none' && target.team === attacker.team) {
      if (typeof ack === 'function') ack({ ok: false, hit: false, error: 'FRIENDLY_FIRE' });
      return;
    }

    // GPS Compass Bearing & Range Sanity Check (Zone Royale real-world matches)
    if (
      room.mode === 'royale' &&
      !target.isBot &&
      typeof attacker.gpsAccuracy === 'number' &&
      attacker.gpsAccuracy <= 30 &&
      typeof target.gpsAccuracy === 'number' &&
      target.gpsAccuracy <= 30
    ) {
      const dx = (target.x || 0) - (attacker.x || 0);
      const dz = (target.z || 0) - (attacker.z || 0);
      const gpsDist = Math.hypot(dx, dz);
      const maxRange = MAX_RANGE_BY_WEAPON[wId] ?? 85;
      if (gpsDist > maxRange) {
        if (typeof ack === 'function') ack({ ok: false, hit: false, error: 'OUT_OF_RANGE' });
        return;
      }
      if (gpsDist >= 8 && Number.isFinite(attacker.heading)) {
        const bearing = Math.atan2(dx, -dz);
        if (angleDeltaRad(attacker.heading, bearing) > 1.05) {
          if (typeof ack === 'function') ack({ ok: false, hit: false, error: 'WRONG_DIRECTION' });
          return;
        }
      }
    }

    const weaponCap = MAX_DAMAGE_BY_WEAPON[wId] ?? 180;
    const rawDamage = Math.max(5, Math.min(weaponCap, Number(payload.damage) || 25));
    const distance = Math.max(1, Math.min(60, Number(payload.distance) || 6));
    const headshot = Boolean(payload.headshot);
    const falloff = distance > 18 ? Math.max(0.65, 1 - (distance - 18) * 0.015) : 1;
    const finalDamage = Math.round(rawDamage * falloff * (headshot ? 1.5 : 1));

    const shielded = target.shield > 0 && !target.knocked;
    let remainingDmg = finalDamage;
    if (target.knocked) {
      target.knockHp = Math.max(0, (target.knockHp || 0) - Math.round(finalDamage * 0.9));
      if (target.knockHp <= 0) target.hp = 0;
    } else {
      if (target.shield > 0) {
        const absorbed = Math.min(target.shield, remainingDmg);
        target.shield -= absorbed;
        remainingDmg -= absorbed;
      }
      if (remainingDmg > 0) target.hp = Math.max(0, target.hp - remainingDmg);
    }

    attacker.damageDealt += finalDamage;
    attacker.score += headshot ? 15 : 10;

    let eliminated = false;
    let knockedNow = false;
    const isRoyale = room.mode === 'royale';
    const isTeamMode = room.mode === 'tdm' || isRoyale;
    const hasStandingMate =
      isTeamMode &&
      !target.isBot &&
      room.players.some((pl) => pl.id !== target.id && pl.team === target.team && pl.alive && !pl.knocked);

    if (target.hp <= 0 && target.alive) {
      if (!target.knocked && hasStandingMate) {
        // KNOCKED DOWN — teammate can revive within bleed-out timer!
        target.knocked = true;
        target.knockHp = 100;
        target.hp = 1;
        target.revivingBy = null;
        target.reviveProgress = 0;
        knockedNow = true;
        io.to(room.code).emit('kill_feed', {
          id: `knk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          killer: attacker.callsign,
          victim: `${target.callsign} (KNOCKED)`,
          weapon: String(payload.weaponName || payload.weaponId || 'LASER').toUpperCase(),
          headshot,
          team: attacker.team,
          timestamp: Date.now(),
        });
      } else {
        eliminated = true;
        target.alive = false;
        target.knocked = false;
        target.knockHp = 0;
        target.revivingBy = null;
        target.reviveProgress = 0;
        target.deaths += 1;
        target.streak = 0;
        target.respawnAt = isRoyale ? 0 : Date.now() + RESPAWN_LOCKOUT_MS;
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
    }

    if (!target.isBot) {
      io.to(target.id).emit('player_damaged', {
        attackerId: attacker.id,
        attackerCallsign: attacker.callsign,
        damage: finalDamage,
        hp: target.hp,
        shield: target.shield,
        headshot,
        knocked: target.knocked,
        knockHp: target.knockHp,
        eliminated,
        respawnSeconds: eliminated && !isRoyale ? RESPAWN_LOCKOUT_MS / 1000 : 0,
      });
    }

    if (isRoyale && (eliminated || knockedNow)) {
      checkRoyaleMatchEnd(room);
    }

    broadcastRoom(room);
    if (typeof ack === 'function') {
      ack({ ok: true, hit: true, shielded, knocked: knockedNow, eliminated, finalDamage, headshot });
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

  socket.on('leave_room', () => {
    lastShotAt.delete(socket.id);
    lastPosAt.delete(socket.id);
    leaveCurrentRoom(socket);
  });
  socket.on('disconnect', () => {
    lastShotAt.delete(socket.id);
    lastPosAt.delete(socket.id);
    leaveCurrentRoom(socket);
  });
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

    if (room.mode !== 'royale') {
      for (const p of room.players) {
        if (!p.alive && p.respawnAt > 0 && now >= p.respawnAt) {
          p.alive = true;
          p.knocked = false;
          p.knockHp = 0;
          p.revivingBy = null;
          p.reviveProgress = 0;
          p.hp = MAX_HP;
          p.shield = MAX_SHIELD;
          p.respawnAt = 0;
          changed = true;
          if (!p.isBot) io.to(p.id).emit('player_respawned', { hp: p.hp, shield: p.shield });
        }
      }
    }

    // Tick active revives & knocked bleed-out across ALL squad modes (TDM & Royale)!
    for (const p of room.players) {
      if (!p.alive || !p.knocked) continue;
      if (p.revivingBy) {
        const reviver = room.players.find((r) => r.id === p.revivingBy && r.alive && !r.knocked);
        if (!reviver) {
          p.revivingBy = null;
          p.reviveProgress = 0;
        } else {
          p.reviveProgress = Math.min(1, (p.reviveProgress || 0) + 1 / REVIVE_DURATION_SEC);
          if (p.reviveProgress >= 0.999) {
            p.knocked = false;
            p.knockHp = 0;
            p.hp = 55;
            p.revivingBy = null;
            p.reviveProgress = 0;
            if (!p.isBot) io.to(p.id).emit('player_respawned', { hp: p.hp, shield: p.shield });
            io.to(room.code).emit('kill_feed', {
              id: `rev-${Date.now()}-${p.id}`,
              killer: reviver.callsign,
              victim: `REVIVED ${p.callsign}`,
              weapon: 'REVIVE',
              team: p.team,
              timestamp: Date.now(),
            });
          }
          changed = true;
        }
      } else {
        p.knockHp = Math.max(0, (p.knockHp || 0) - KNOCK_BLEED_PER_SEC);
        changed = true;
        if (p.knockHp <= 0) {
          p.alive = false;
          p.knocked = false;
          p.deaths += 1;
          p.respawnAt = room.mode === 'royale' ? 0 : Date.now() + RESPAWN_LOCKOUT_MS;
          if (!p.isBot) {
            io.to(p.id).emit('player_damaged', {
              attackerId: '__BLEED__',
              attackerCallsign: 'BLED OUT',
              damage: 0,
              hp: 0,
              shield: p.shield,
              headshot: false,
              knocked: false,
              knockHp: 0,
              eliminated: true,
              respawnSeconds: room.mode === 'royale' ? 0 : RESPAWN_LOCKOUT_MS / 1000,
            });
          }
        }
      }
    }

    if (room.mode === 'royale' && room.zone) {
      // Advance Zone Royale 1-min Hide Phase & shrinking Blue Zone phases!
      const z = room.zone;
      z.phaseTimeRemaining = Math.max(0, z.phaseTimeRemaining - 1);
      if (z.phase === 0) {
        if (z.phaseTimeRemaining <= 0) {
          const ph = ROYALE_PHASES[0];
          z.phase = 1;
          z.shrinking = false;
          z.phaseLabel = `${ph.label} HOLD`;
          z.phaseTimeRemaining = ph.holdSec;
          z._phaseTotalSec = ph.holdSec;
          z.damagePerSec = ph.dps;
        }
      } else {
        const phIdx = Math.min(ROYALE_PHASES.length - 1, z.phase - 1);
        const ph = ROYALE_PHASES[phIdx];
        if (z.shrinking) {
          const progress = z._phaseTotalSec > 0 ? Math.min(1, 1 - z.phaseTimeRemaining / z._phaseTotalSec) : 1;
          z.currentCenter.x = z._startCenter.x + (z.nextCenter.x - z._startCenter.x) * progress;
          z.currentCenter.z = z._startCenter.z + (z.nextCenter.z - z._startCenter.z) * progress;
          z.currentRadius = z._startRadius + (z.nextRadius - z._startRadius) * progress;
          if (z.phaseTimeRemaining <= 0) {
            if (z.phase < ROYALE_PHASES.length) {
              z.phase += 1;
              const nextPh = ROYALE_PHASES[z.phase - 1];
              z.shrinking = false;
              z.phaseLabel = `${nextPh.label} HOLD`;
              z.phaseTimeRemaining = nextPh.holdSec;
              z._phaseTotalSec = nextPh.holdSec;
              z.damagePerSec = nextPh.dps;
              z.nextRadius = Number((z.arenaRadius * nextPh.nextRatio).toFixed(1));
              z.nextCenter = pickRandomNextCircle(z.currentCenter, z.currentRadius, z.nextRadius, z.arenaRadius);
            } else {
              z.currentRadius = 0;
              z.phaseLabel = 'FINAL COLLAPSE';
            }
          }
        } else if (z.phaseTimeRemaining <= 0) {
          z.shrinking = true;
          z.phaseLabel = `${ph.label} CLOSING`;
          z.phaseTimeRemaining = ph.shrinkSec;
          z._phaseTotalSec = ph.shrinkSec;
          z._startCenter = { x: z.currentCenter.x, z: z.currentCenter.z };
          z._startRadius = z.currentRadius;
        }
      }

      // Gently move alive AI squad bots toward the safe circle + apply Blue Zone / 100m boundary damage!
      let someoneEliminatedByZone = false;
      for (const p of room.players) {
        if (!p.alive) continue;
        if (p.isBot && z.phase >= 0) {
          const dNext = Math.hypot((p.x || 0) - z.nextCenter.x, (p.z || 0) - z.nextCenter.z);
          if (dNext > z.nextRadius * 0.78 && dNext > 0.5) {
            const step = Math.min(dNext, 2.2);
            p.x = Number(((p.x || 0) + ((z.nextCenter.x - (p.x || 0)) / dNext) * step).toFixed(1));
            p.z = Number(((p.z || 0) + ((z.nextCenter.z - (p.z || 0)) / dNext) * step).toFixed(1));
          }
        }
        const distSafe = Math.hypot((p.x || 0) - z.currentCenter.x, (p.z || 0) - z.currentCenter.z);
        const distArena = Math.hypot(p.x || 0, p.z || 0);
        const outArena = distArena > z.arenaRadius;
        const outBlue = z.phase > 0 && distSafe > z.currentRadius;
        p.outsideZone = outArena || outBlue;
        if (p.outsideZone && !p.isBot) {
          const dmg = outArena ? Math.max(z.damagePerSec, 12) : z.damagePerSec;
          if (dmg > 0) {
            p.hp = Math.max(0, p.hp - dmg);
            const elim = p.hp <= 0;
            if (elim) {
              p.alive = false;
              p.deaths += 1;
              someoneEliminatedByZone = true;
              io.to(room.code).emit('kill_feed', {
                id: `zone-${Date.now()}-${p.id}`,
                killer: outArena ? 'BOUNDARY' : 'BLUE ZONE',
                victim: p.callsign,
                weapon: 'STORM',
                timestamp: Date.now(),
              });
            }
            io.to(p.id).emit('player_damaged', {
              attackerId: '__ZONE__',
              attackerCallsign: outArena ? 'ARENA BOUNDARY' : 'BLUE ZONE',
              damage: dmg,
              hp: p.hp,
              shield: p.shield,
              headshot: false,
              eliminated: elim,
              respawnSeconds: 0,
            });
          }
        }
      }

      // Advance falling Supply Airdrops & spawn new crates inside the Safe Zone!
      if (z.phase > 0) {
        if (room.airdrops && room.airdrops.length > 0) {
          for (const drop of room.airdrops) {
            if (!drop.looted && drop.altitude > 0) {
              drop.altitude = Math.max(0, drop.altitude - AIRDROP_DESCENT_MPS);
              changed = true;
            }
          }
        }
        room._dropCooldownSec = (room._dropCooldownSec ?? 15) - 1;
        if (room._dropCooldownSec <= 0) {
          room._dropCooldownSec = AIRDROP_INTERVAL_SEC;
          spawnAirdrop(room);
          changed = true;
        }
      }
      if (room.pings && room.pings.length > 0) {
        const before = room.pings.length;
        room.pings = room.pings.filter((pg) => now - pg.createdAt < 18000);
        if (room.pings.length !== before) changed = true;
      }

      if (someoneEliminatedByZone && z.phase > 0 && checkRoyaleMatchEnd(room)) {
        broadcastRoom(room);
        continue;
      }
      changed = true;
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
