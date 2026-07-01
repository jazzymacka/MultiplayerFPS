// server.js
// Authoritative multiplayer server for the arcade FPS.
// Run: npm install && npm start
// Env: PORT (set automatically by Render/Railway/etc)

import { WebSocketServer } from "ws";
import { randomUUID } from "crypto";
import { createServer } from "http";

const PORT = process.env.PORT || 8080;
const TICK_RATE = 25; // ticks per second - plenty for an arcade FPS, cheap on free-tier CPU
const TICK_MS = 1000 / TICK_RATE;

// ---- Constants pulled straight from the design doc ----
const STARTER_LOADOUT = { primary: "assault_rifle", secondary: "pistol", melee: "knife", misc: "frag_grenade" };
const KILL_POINTS = 10;
const ASSIST_POINTS = 3;
const KILL_CURRENCY = 50;
const ASSIST_CURRENCY = 20;
const MATCH_WIN_BONUS = 100;
const MATCH_COMPLETION_BONUS = 25;
const ZONE_TICK_SECONDS = 10; // currency payout interval for holding a zone
const ZONE_CURRENCY = 10;
const RESPAWN_INVULN_MS = 5000;
const SPAWN_POINTS = [
  { x: -90, z: -90 }, { x: 90, z: -90 }, { x: -90, z: 90 }, { x: 90, z: 90 },
  { x: 0, z: -90 }, { x: 0, z: 90 }, { x: -90, z: 0 }, { x: 90, z: 0 },
];

// ---- In-memory game state ----
// Swap this for Redis if you ever run multiple server instances.
const players = new Map(); // id -> player object
const zone = { ownerTeam: null, controlSeconds: 0, lastPayoutAt: 0 };
const teamScores = { red: 0, blue: 0 };
let matchStartTime = Date.now();

function randomSpawn() {
  const p = SPAWN_POINTS[Math.floor(Math.random() * SPAWN_POINTS.length)];
  return { x: p.x, y: 1, z: p.z };
}

function makePlayer(ws, username) {
  const id = randomUUID();
  const team = [...players.values()].filter(p => p.team === "red").length <=
               [...players.values()].filter(p => p.team === "blue").length ? "red" : "blue";
  return {
    id, ws, username: username || `Player${id.slice(0, 4)}`, team,
    position: randomSpawn(), rotation: { yaw: 0, pitch: 0 },
    health: 100, alive: true,
    invulnerableUntil: Date.now() + RESPAWN_INVULN_MS,
    loadout: { ...STARTER_LOADOUT },
    unlocked: new Set(Object.values(STARTER_LOADOUT)),
    stats: { kills: 0, deaths: 0, assists: 0, currencyEarned: 0 },
    currency: 0, // fetch real persisted balance from your DB on connect in production
    lastInputSeq: 0,
  };
}

function broadcast(msg, exceptId = null) {
  const data = JSON.stringify(msg);
  for (const p of players.values()) {
    if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(data);
  }
}

function sendTo(player, msg) {
  if (player.ws.readyState === 1) player.ws.send(JSON.stringify(msg));
}

// ---- Message handlers ----
function handleMessage(player, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }

  switch (msg.type) {
    case "input": {
      // Trust nothing but the input intent; server integrates movement itself
      // in a full implementation. This skeleton applies it directly for clarity -
      // replace with server-side physics/collision before shipping.
      if (!player.alive) return;
      player.position = msg.position ?? player.position;
      player.rotation = msg.rotation ?? player.rotation;
      player.lastInputSeq = msg.seq ?? player.lastInputSeq;
      break;
    }

    case "fire": {
      // Client reports "I fired and think I hit player X".
      // NEVER trust this directly - validate against server-known positions.
      if (!player.alive) return;
      const target = players.get(msg.targetId);
      if (!target || !target.alive) return;
      if (Date.now() < target.invulnerableUntil) return; // spawn protection

      const weaponDamage = resolveWeaponDamage(player.loadout.primary, msg.headshot);
      applyDamage(target, weaponDamage, player);
      break;
    }

    case "zone_check": {
      // Client can request current zone state; authoritative loop is source of truth.
      sendTo(player, { type: "zone_state", zone: publicZoneState() });
      break;
    }

    case "unlock_weapon": {
      const cost = WEAPON_COSTS[msg.weaponId];
      if (cost === undefined) return;
      if (player.unlocked.has(msg.weaponId)) return;
      if (player.currency < cost) {
        sendTo(player, { type: "unlock_failed", reason: "insufficient_funds" });
        return;
      }
      player.currency -= cost;
      player.unlocked.add(msg.weaponId);
      // TODO: persist to your database here (per-player, permanent unlock)
      sendTo(player, { type: "unlock_success", weaponId: msg.weaponId, currency: player.currency });
      break;
    }
  }
}

const WEAPON_COSTS = {
  smg: 500, sniper_rifle: 800, shotgun: 400, revolver: 600,
  machete: 300, bat: 300, flashbang: 200, proximity_landmine: 400, smoke_grenade: 300,
};

function resolveWeaponDamage(weaponId, headshot) {
  const base = { assault_rifle: 25, smg: 15, sniper_rifle: 80 }[weaponId] ?? 25;
  return headshot ? base * 1.5 : base;
}

function applyDamage(target, amount, attacker) {
  target.health -= amount;
  broadcast({ type: "damage", targetId: target.id, health: Math.max(target.health, 0), attackerId: attacker.id });

  if (target.health <= 0 && target.alive) {
    handleDeath(target, attacker);
  }
}

function handleDeath(target, attacker) {
  target.alive = false;
  target.stats.deaths += 1;
  attacker.stats.kills += 1;
  attacker.currency += KILL_CURRENCY;
  attacker.stats.currencyEarned += KILL_CURRENCY;
  teamScores[attacker.team] = (teamScores[attacker.team] ?? 0) + KILL_POINTS;

  broadcast({
    type: "kill_feed",
    killerId: attacker.id, killerName: attacker.username,
    victimId: target.id, victimName: target.username,
  });
  broadcast({ type: "scores", teamScores, stats: publicStats() });

  // Instant respawn per design doc: 0-0.5s delay
  setTimeout(() => respawn(target), Math.random() * 500);
}

function respawn(player) {
  player.health = 100;
  player.alive = true;
  player.position = randomSpawn();
  player.invulnerableUntil = Date.now() + RESPAWN_INVULN_MS;
  broadcast({ type: "respawn", playerId: player.id, position: player.position });
}

function publicZoneState() {
  return { owner: zone.ownerTeam, controlSeconds: zone.controlSeconds };
}

function publicStats() {
  const out = {};
  for (const p of players.values()) out[p.id] = p.stats;
  return out;
}

// ---- Authoritative tick loop ----
// This is where zone control, and (in a full build) movement validation
// and hit-scan raycasts against server-known positions, would run.
let lastZonePayout = Date.now();
function tick() {
  // Simplified zone-control example: whichever team has more living players
  // near the zone center "controls" it. Replace with real zone-volume checks.
  const zoneRadius = 15;
  const inZone = [...players.values()].filter(p =>
    p.alive && Math.hypot(p.position.x, p.position.z) < zoneRadius
  );
  const redIn = inZone.filter(p => p.team === "red").length;
  const blueIn = inZone.filter(p => p.team === "blue").length;

  if (redIn > 0 && blueIn === 0) zone.ownerTeam = "red";
  else if (blueIn > 0 && redIn === 0) zone.ownerTeam = "blue";
  // contested or empty -> ownership unchanged (matches "all enemies dead/out for 5 sec" spirit;
  // add a real 5s contest timer here before flipping ownership in production)

  if (zone.ownerTeam) {
    teamScores[zone.ownerTeam] += 1; // +1 point/sec while held
  }

  if (Date.now() - lastZonePayout > ZONE_TICK_SECONDS * 1000 && zone.ownerTeam) {
    for (const p of players.values()) {
      if (p.team === zone.ownerTeam) {
        p.currency += ZONE_CURRENCY;
        p.stats.currencyEarned += ZONE_CURRENCY;
      }
    }
    lastZonePayout = Date.now();
  }

  // Broadcast a state snapshot
  broadcast({
    type: "state",
    t: Date.now(),
    zone: publicZoneState(),
    teamScores,
    players: [...players.values()].map(p => ({
      id: p.id, position: p.position, rotation: p.rotation,
      health: p.health, alive: p.alive, team: p.team, username: p.username,
    })),
  });
}
setInterval(tick, TICK_MS);

// ---- Connection handling ----
// A plain http server handles normal GET requests (browser visits, host
// health checks, keep-warm pings) so you don't see "Upgrade Required" -
// that response only happens when something GETs a raw WebSocket port.
// The WebSocketServer attaches to this same server and only responds to
// real WebSocket upgrade requests.
const httpServer = createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end(`Arcade FPS server is running. Players online: ${players.size}`);
});
const wss = new WebSocketServer({ server: httpServer });
httpServer.listen(PORT, () => console.log(`Game server listening on :${PORT}`));

wss.on("connection", (ws) => {
  let player = null;

  ws.on("message", (raw) => {
    // First message from a client must be "join"
    if (!player) {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === "join") {
          player = makePlayer(ws, msg.username);
          players.set(player.id, player);
          sendTo(player, {
            type: "welcome",
            playerId: player.id,
            team: player.team,
            position: player.position,
            loadout: player.loadout,
            currency: player.currency,
          });
          broadcast({ type: "player_joined", id: player.id, username: player.username, team: player.team }, player.id);
        }
      } catch { /* ignore malformed first message */ }
      return;
    }
    handleMessage(player, raw);
  });

  ws.on("close", () => {
    if (player) {
      players.delete(player.id);
      broadcast({ type: "player_left", id: player.id });
    }
  });
});