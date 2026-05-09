const WebSocket = require("ws");

const PORT = process.env.PORT || 8080;
const wss = new WebSocket.Server({ port: PORT });

// ── Game State ──────────────────────────────────────────────
let players = {};       // id → { ws, name, team, class, x, y, z, hp, highlighted }
let gameState = "lobby"; // lobby | active | ended
let roundTimer = 300;   // 5 minutes
let goldBlockHp = 1000;
let timerInterval = null;
let nextId = 1;

const ZOMBIE_CLASSES = ["Bomber","Rusher","Hunter","Cannoneer","Gravedigger","Snowballer","Gladiator"];
const CLASS_STATS = {
  Bomber:     { hp: 150, speed: 14 },
  Rusher:     { hp: 100, speed: 22 },
  Hunter:     { hp: 120, speed: 15 },
  Cannoneer:  { hp: 200, speed: 10 },
  Gravedigger:{ hp: 130, speed: 13 },
  Snowballer: { hp: 110, speed: 15 },
  Gladiator:  { hp: 350, speed: 12 },
  Human:      { hp: 100, speed: 16 },
};

// ── Helpers ──────────────────────────────────────────────────
function broadcast(data, excludeId = null) {
  const msg = JSON.stringify(data);
  for (const [id, p] of Object.entries(players)) {
    if (id !== excludeId && p.ws.readyState === WebSocket.OPEN)
      p.ws.send(msg);
  }
}

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN)
    ws.send(JSON.stringify(data));
}

function getPublicPlayers() {
  return Object.entries(players).map(([id, p]) => ({
    id, name: p.name, team: p.team, class: p.class,
    x: p.x, y: p.y, z: p.z, hp: p.hp, highlighted: p.highlighted
  }));
}

function pickRandomZombies(count) {
  const ids = Object.keys(players);
  const shuffled = ids.sort(() => Math.random() - 0.5);
  return shuffled.slice(0, Math.min(count, ids.length));
}

// ── Round Logic ───────────────────────────────────────────────
function startRound() {
  if (Object.keys(players).length < 2) return;
  gameState = "active";
  roundTimer = 300;
  goldBlockHp = 1000;

  // Assign 3 random zombies
  const zombieIds = pickRandomZombies(3);
  for (const [id, p] of Object.entries(players)) {
    if (zombieIds.includes(id)) {
      p.team = "zombie";
      p.class = ZOMBIE_CLASSES[Math.floor(Math.random() * ZOMBIE_CLASSES.length)];
      p.hp = CLASS_STATS[p.class].hp;
    } else {
      p.team = "human";
      p.class = "Human";
      p.hp = 100;
      p.highlighted = false;
    }
    send(p.ws, { type: "team_assigned", team: p.team, class: p.class, hp: p.hp });
  }

  broadcast({ type: "round_start", players: getPublicPlayers(), goldBlockHp });

  timerInterval = setInterval(() => {
    roundTimer--;

    // 1-minute mark → highlight all humans
    if (roundTimer === 240) {
      for (const p of Object.values(players)) {
        if (p.team === "human") p.highlighted = true;
      }
      broadcast({ type: "highlight_all_humans" });
    }

    broadcast({ type: "timer", value: roundTimer });

    if (roundTimer <= 0) endRound("humans");
  }, 1000);
}

function endRound(winner) {
  clearInterval(timerInterval);
  gameState = "ended";
  broadcast({ type: "round_end", winner });
  // Auto-restart lobby after 10s
  setTimeout(() => {
    gameState = "lobby";
    broadcast({ type: "lobby" });
  }, 10000);
}

function checkWinConditions() {
  const humans = Object.values(players).filter(p => p.team === "human");
  const zombies = Object.values(players).filter(p => p.team === "zombie");
  if (humans.length === 0) endRound("zombies");
  if (goldBlockHp <= 0) endRound("zombies");
  // Check last human → highlight
  if (humans.length === 1 && !humans[0].highlighted) {
    humans[0].highlighted = true;
    broadcast({ type: "highlight", id: Object.keys(players).find(id => players[id] === humans[0]) });
  }
}

// ── Connection Handler ────────────────────────────────────────
wss.on("connection", (ws) => {
  const id = String(nextId++);
  players[id] = { ws, name: "Player" + id, team: "human", class: "Human", x: 0, y: 1, z: 0, hp: 100, highlighted: false };

  console.log(`Player ${id} connected. Total: ${Object.keys(players).length}`);

  // Welcome
  send(ws, { type: "welcome", id, players: getPublicPlayers(), gameState, goldBlockHp });
  broadcast({ type: "player_joined", id, name: players[id].name }, id);

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const p = players[id];
    if (!p) return;

    switch (msg.type) {

      case "set_name":
        p.name = msg.name.slice(0, 20);
        broadcast({ type: "player_update", id, name: p.name });
        break;

      case "move":
        p.x = msg.x; p.y = msg.y; p.z = msg.z;
        broadcast({ type: "player_move", id, x: p.x, y: p.y, z: p.z }, id);
        break;

      case "start_game":
        if (gameState === "lobby") startRound();
        break;

      case "damage_player": {
        // attacker damages target
        const target = players[msg.targetId];
        if (!target || target.team === p.team) break;
        target.hp -= msg.amount;
        send(target.ws, { type: "take_damage", amount: msg.amount, from: id });
        broadcast({ type: "player_hp", id: msg.targetId, hp: target.hp });
        if (target.hp <= 0) {
          if (target.team === "human") {
            // Human dies → becomes zombie
            target.team = "zombie";
            target.class = ZOMBIE_CLASSES[Math.floor(Math.random() * ZOMBIE_CLASSES.length)];
            target.hp = CLASS_STATS[target.class].hp;
            send(target.ws, { type: "you_died", newTeam: "zombie", newClass: target.class });
            broadcast({ type: "player_turned", id: msg.targetId, class: target.class });
          } else {
            target.hp = CLASS_STATS[target.class].hp; // zombies respawn
            send(target.ws, { type: "respawn" });
          }
          checkWinConditions();
        }
        break;
      }

      case "damage_gold":
        if (p.team !== "zombie") break;
        goldBlockHp -= msg.amount;
        broadcast({ type: "gold_hp", hp: goldBlockHp });
        checkWinConditions();
        break;

      case "place_block":
        broadcast({ type: "block_placed", x: msg.x, y: msg.y, z: msg.z, blockType: msg.blockType });
        break;

      case "damage_block":
        broadcast({ type: "block_damaged", x: msg.x, y: msg.y, z: msg.z, amount: msg.amount });
        break;

      case "select_class":
        if (p.team === "zombie" && ZOMBIE_CLASSES.includes(msg.class)) {
          p.class = msg.class;
          p.hp = CLASS_STATS[msg.class].hp;
          send(ws, { type: "class_confirmed", class: p.class, hp: p.hp });
          broadcast({ type: "player_update", id, class: p.class });
        }
        break;

      case "chat":
        broadcast({ type: "chat", id, name: p.name, msg: msg.text.slice(0, 100) });
        break;
    }
  });

  ws.on("close", () => {
    delete players[id];
    broadcast({ type: "player_left", id });
    console.log(`Player ${id} left. Total: ${Object.keys(players).length}`);
    if (gameState === "active") checkWinConditions();
  });
});

console.log(`ZvH Server running on port ${PORT}`);
