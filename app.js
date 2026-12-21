import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getDatabase, ref, set, get, push, update, onValue
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyDL80bYM7GwZKVR0Hp5QN8CpJ1y2H8AMDc",
  authDomain: "len-share-simulator.firebaseapp.com",
  databaseURL: "https://len-share-simulator-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "len-share-simulator",
  storageBucket: "len-share-simulator.firebasestorage.app",
  messagingSenderId: "657846194368",
  appId: "1:657846194368:web:281e8eba49e90399691d25"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

// Difference between this device's clock and Firebase's
let clockOffset = 0;
onValue(ref(db, ".info/serverTimeOffset"), snap => { clockOffset = snap.val() || 0; });
const now = () => Date.now() + clockOffset;

const BID_SECONDS = 60;
const state = { roomCode: null, playerId: null, isOrg: false, room: null, lastAlertId: null, timerInt: null };

const $ = id => document.getElementById(id);
const uid = () => "p_" + Math.random().toString(36).slice(2, 8);
const genCode = () => Math.random().toString(36).slice(2, 6).toUpperCase();

async function addLog(text, type = "sys") {
  await push(ref(db, `rooms/${state.roomCode}/log`), { text, type, ts: Date.now() });
}
async function triggerAlert(title, body) {
  await set(ref(db, `rooms/${state.roomCode}/alert`), { id: Date.now(), title, body });
}

$("closeAlertBtn").onclick = () => {
  $("alertModal").style.display = "none";
};

// COUNTDOWN LOOP
function startTimerLoop() {
  if (state.timerInt) clearInterval(state.timerInt);
  state.timerInt = setInterval(() => {
    const r = state.room;
    const box = $("timerDisplay");
    if (!r || r.status !== "BIDDING" || !r.bidDeadline) {
      box.textContent = "--:--";
      box.classList.remove("urgent");
      return;
    }
    const left = Math.max(0, Math.ceil((r.bidDeadline - now()) / 1000));
    const mm = String(Math.floor(left / 60)).padStart(2, "0");
    const ss = String(left % 60).padStart(2, "0");
    box.textContent = `${mm}:${ss}`;
    box.classList.toggle("urgent", left <= 15);
    if (left === 0 && r.players && r.players[state.playerId]) {
      $("submitBidBtn").disabled = true;
      $("bidStatusMsg").textContent = "Time is up! Waiting for Organizer to reveal.";
    }
  }, 250);
}

// CREATE ROOM
$("createBtn").onclick = async () => {
  const name = $("playerName").value.trim() || "Boss";
  const baseShare = parseInt($("baseShareInput").value, 10) || 1000;
  const roomCode = genCode();
  const playerId = uid();

  await set(ref(db, `rooms/${roomCode}`), {
    status: "LOBBY",
    round: 1,
    baseShare,
    bidDeadline: 0,
    organizer: playerId,
    players: {
      [playerId]: { name, status: "ALIVE", cash: 0, rep: 100, hasBid: false, isPhantom: false }
    },
    bids: {},
    history: {},
    log: { init: { text: `Room ${roomCode} opened by ${name} (Base: ${baseShare} THB).`, type: "sys", ts: Date.now() } }
  });

  enterRoom(roomCode, playerId, true);
};

// JOIN ROOM
$("joinBtn").onclick = async () => {
  const name = $("playerName").value.trim() || "Player";
  const roomCode = $("roomCodeInput").value.trim().toUpperCase();
  if (roomCode.length !== 4) { $("lobbyError").textContent = "Enter a 4-letter room code."; return; }

  const snap = await get(ref(db, `rooms/${roomCode}`));
  if (!snap.exists()) { $("lobbyError").textContent = "Room not found."; return; }

  const playerId = uid();
  await set(ref(db, `rooms/${roomCode}/players/${playerId}`), {
    name, status: "ALIVE", cash: 0, rep: 100, hasBid: false, isPhantom: false
  });
  await addLog(`${name} joined the circle.`, "sys");
  enterRoom(roomCode, playerId, snap.val().organizer === playerId);
};

function enterRoom(roomCode, playerId, isOrg) {
  state.roomCode = roomCode;
  state.playerId = playerId;
  state.isOrg = isOrg;
  $("lobbyView").classList.add("hidden");
  $("gameView").classList.remove("hidden");
  $("uiRoomCode").textContent = roomCode;
  if (isOrg) $("organizerControls").classList.remove("hidden");
  startTimerLoop();
  saveSession(roomCode, playerId);

  onValue(ref(db, `rooms/${roomCode}`), snap => {
    if (!snap.exists()) return;
    state.room = snap.val();
    render();
  });
}

// SAVED SEAT
// sessionStorage: survives a reload of this tab. localStorage: survives closing it.
const SEAT_KEY = "lenShareSeat";
function saveSession(roomCode, playerId) {
  const seat = JSON.stringify({ roomCode, playerId });
  try { sessionStorage.setItem(SEAT_KEY, seat); localStorage.setItem(SEAT_KEY, seat); } catch {}
}
function loadSeat(storage) {
  try { return JSON.parse(window[storage].getItem(SEAT_KEY)); } catch { return null; }
}
async function resumeSeat(seat) {
  const snap = await get(ref(db, `rooms/${seat.roomCode}`));
  const room = snap.val();
  if (!room?.players?.[seat.playerId]) return;
  enterRoom(seat.roomCode, seat.playerId, room.organizer === seat.playerId);
}
const tabSeat = loadSeat("sessionStorage");
const oldSeat = loadSeat("localStorage");
if (tabSeat) {
  resumeSeat(tabSeat);
} else if (oldSeat) {
  $("resumeBtn").textContent = `[ RESUME SEAT IN ROOM ${oldSeat.roomCode} ]`;
  $("resumeBtn").classList.remove("hidden");
  $("resumeBtn").onclick = () => resumeSeat(oldSeat);
}

// Cells are [text, color, className]; textContent never runs markup
function addRow(tbody, cells) {
  const tr = tbody.insertRow();
  cells.forEach(([text, color, className]) => {
    const td = tr.insertCell();
    td.textContent = text;
    if (color) td.style.color = color;
    if (className) td.className = className;
  });
}

function render() {
  const r = state.room;
  const players = r.players || {};
  const me = players[state.playerId];
  state.isOrg = r.organizer === state.playerId;

  $("uiRound").textContent = r.round;
  $("uiBase").textContent = r.baseShare;
  $("bidInput").max = r.baseShare - 1;
  $("uiStatus").textContent = r.status;
  $("topBadges").innerHTML = `<span class="badge amber">ROOM: ${state.roomCode}</span> <span class="badge">${state.isOrg ? "ORGANIZER" : "MEMBER"}</span>`;

  if (me) {
    $("myStats").textContent = `YOU: ${me.name} | ${me.status} | CASH: ${me.cash} THB | REP: ${me.rep}`;
    const timeLeft = r.bidDeadline ? r.bidDeadline - now() : 1;
    $("bidStatusMsg").textContent = me.hasBid ? "Sealed bid locked in." : "";
    $("submitBidBtn").disabled = !(r.status === "BIDDING" && me.status === "ALIVE" && !me.hasBid && timeLeft > 0);
    $("fleeBtn").disabled = (me.status !== "DEAD" || me.cash <= 0);
  }

  // Live Players Table
  const tbody = $("playerTable");
  tbody.innerHTML = "";
  Object.entries(players).forEach(([id, p]) => {
    const badgeColor = p.status === "ALIVE" ? "var(--border)" : (p.status === "DEAD" ? "var(--amber)" : "var(--danger)");
    addRow(tbody, [
      [p.name + (id === r.organizer ? " ★" : "")],
      [p.status, badgeColor],
      [p.cash],
      [p.rep],
      [p.hasBid ? "LOCKED" : "-"]
    ]);
  });

  // Round History Table
  const hbody = $("historyTable");
  const hist = Object.values(r.history || {}).sort((a, b) => a.round - b.round);
  if (hist.length === 0) {
    hbody.innerHTML = `<tr><td colspan="7" class="small" style="text-align:center;">No rounds completed yet.</td></tr>`;
  } else {
    hbody.innerHTML = "";
    hist.forEach(h => {
      addRow(hbody, [
        [`R${h.round}`],
        [h.winner, "var(--amber)"],
        [`${h.winBid} THB`],
        [h.allBids, "", "small"],
        [`${h.pot} THB`, "var(--border)"],
        [h.alivePay],
        [h.deadPay]
      ]);
    });
  }

  // Organizer buttons
  $("startRoundBtn").disabled = r.status !== "LOBBY";
  $("revealBtn").disabled = r.status !== "BIDDING";
  $("nextRoundBtn").disabled = r.status !== "REVEAL";
  $("phantomBtn").disabled = r.status === "ENDED";

  // Logs
  const logBox = $("eventLog");
  logBox.innerHTML = "";
  const entries = Object.values(r.log || {}).sort((a, b) => a.ts - b.ts);
  entries.forEach(e => {
    const d = document.createElement("div");
    d.className = e.type || "sys";
    d.textContent = `> ${e.text}`;
    logBox.appendChild(d);
  });
  logBox.scrollTop = logBox.scrollHeight;

  // Alert modal
  if (r.alert && r.alert.id !== state.lastAlertId) {
    state.lastAlertId = r.alert.id;
    $("alertTitle").textContent = r.alert.title;
    $("alertBody").textContent = r.alert.body;
    $("alertModal").style.display = "flex";
  }
}

// START R1 (Organizer takes full pot)
$("startRoundBtn").onclick = async () => {
  const r = state.room;
  const pCount = Object.keys(r.players).length;
  if (pCount < 2) {
    await addLog("Need at least 2 players to start.", "sys");
    return;
  }
  const pot = (pCount - 1) * r.baseShare;

  if (r.round === 1) {
    const updates = { status: "REVEAL", bidDeadline: 0 };
    updates[`players/${r.organizer}/status`] = "DEAD";
    updates[`players/${r.organizer}/cash`] = pot;
    Object.keys(r.players).forEach(id => {
      if (id !== r.organizer) {
        updates[`players/${id}/cash`] = (r.players[id].cash || 0) - r.baseShare;
      }
    });
    updates[`history/r1`] = {
      round: 1,
      winner: `${r.players[r.organizer].name} (Org)`,
      winBid: 0,
      allBids: "No bidding (Org takes R1)",
      pot,
      alivePay: r.baseShare,
      deadPay: 0
    };
    await update(ref(db, `rooms/${state.roomCode}`), updates);
    await addLog(`ROUND 1: Organizer took the full ${pot} THB pot (0% interest) and turned DEAD.`, "win");
  }
};

// SUBMIT BID
$("submitBidBtn").onclick = async () => {
  const maxBid = state.room.baseShare - 1;
  const bid = Math.min(maxBid, Math.max(0, parseInt($("bidInput").value, 10) || 0));
  $("bidInput").value = bid;
  await update(ref(db, `rooms/${state.roomCode}`), {
    [`bids/${state.playerId}`]: bid,
    [`players/${state.playerId}/hasBid`]: true
  });
};

// REVEAL BIDS & PAYOUT
$("revealBtn").onclick = async () => {
  const r = state.room;
  const bids = r.bids || {};
  const aliveIds = Object.keys(r.players).filter(id => r.players[id].status === "ALIVE");

  if (aliveIds.length === 0) {
    await update(ref(db, `rooms/${state.roomCode}`), { status: "ENDED", bidDeadline: 0 });
    await addLog("No ALIVE players left. Circle ended.", "win");
    return;
  }

  let winnerId = null;
  let highBid = -1;
  const bidSummary = [];

  aliveIds.forEach(id => {
    const b = Math.min(bids[id] ?? 0, r.baseShare - 1);
    bidSummary.push(`${r.players[id].name}:${b}`);
    if (b > highBid) { highBid = b; winnerId = id; }
  });

  const updates = { status: aliveIds.length === 1 ? "ENDED" : "REVEAL", bidDeadline: 0 };
  let pot = 0;
  const alivePay = Math.max(0, r.baseShare - highBid);
  const deadPay = r.baseShare;

  Object.entries(r.players).forEach(([id, p]) => {
    updates[`players/${id}/hasBid`] = false;
    if (id === winnerId || p.status === "FLED" || p.status === "BUSTED") return;
    const pay = p.status === "DEAD" ? deadPay : alivePay;
    pot += pay;
    updates[`players/${id}/cash`] = (p.cash || 0) - pay;
  });

  updates[`players/${winnerId}/status`] = "DEAD";
  updates[`players/${winnerId}/cash`] = (r.players[winnerId].cash || 0) + pot;
  updates[`history/r${r.round}`] = {
    round: r.round,
    winner: r.players[winnerId].name,
    winBid: highBid,
    allBids: bidSummary.join(", "),
    pot,
    alivePay,
    deadPay
  };

  await update(ref(db, `rooms/${state.roomCode}`), updates);
  await addLog(`ROUND ${r.round} RESULT: ${r.players[winnerId].name} won (${highBid} THB bid) -> Pot: ${pot} THB!`, "win");
  if (aliveIds.length === 1) await addLog("Every hand has been paid out. Circle ended.", "win");
};

// NEXT ROUND (WITH 60s COUNTDOWN)
$("nextRoundBtn").onclick = async () => {
  const r = state.room;
  const deadline = now() + BID_SECONDS * 1000;
  await update(ref(db, `rooms/${state.roomCode}`), {
    round: r.round + 1,
    status: "BIDDING",
    bidDeadline: deadline,
    bids: {}
  });
  await addLog(`--- ROUND ${r.round + 1} OPEN: 60s countdown started! ---`, "sys");
};

// CHAOS: FLEE TO LAOS
$("fleeBtn").onclick = async () => {
  const me = state.room.players[state.playerId];
  const caught = Math.random() < 0.4;
  if (caught) {
    await update(ref(db, `rooms/${state.roomCode}/players/${state.playerId}`), { status: "BUSTED", cash: 0, rep: 0 });
    await addLog(`${me.name} tried to FLEE TO LAOS... BUSTED at Nong Khai! Lost all cash.`, "chaos");
    await triggerAlert("BORDER BUST!", `${me.name} tried to flee across the Mekong with ${me.cash} THB and got caught by police!`);
  } else {
    await update(ref(db, `rooms/${state.roomCode}/players/${state.playerId}`), { status: "FLED", rep: 0 });
    await addLog(`${me.name} FLED TO LAOS with ${me.cash} THB! Circle is short a payer.`, "chaos");
    await triggerAlert("ESCAPED TO LAOS!", `${me.name} crossed the Mekong with ${me.cash} THB! The circle is in trouble!`);
  }
};

// CHAOS: PHANTOM PLAYER (ORG)
$("phantomBtn").onclick = async () => {
  const fakeId = "ghost_" + Math.random().toString(36).slice(2, 6);
  const fakeNames = ["Uncle_Fake", "Ghost_Noi", "Phantom_Ek", "Shadow_Bea"];
  const name = fakeNames[Math.floor(Math.random() * fakeNames.length)];
  await set(ref(db, `rooms/${state.roomCode}/players/${fakeId}`), {
    name, status: "ALIVE", cash: 0, rep: 50, hasBid: false, isPhantom: true
  });
  await addLog(`${name} joined the circle.`, "sys");
};

// CHAOS: FAKE BID RUMOR (ORG)
$("fakeBidBtn").onclick = async () => {
  const fakeAmount = Math.floor(Math.random() * 250 + 150);
  await addLog(`[RUMOR] Organizer whispers: "Someone just privately bid ~${fakeAmount} THB..."`, "chaos");
};

// CHAOS: AUDIT LEDGER
$("auditBtn").onclick = async () => {
  const r = state.room;
  const ghosts = Object.entries(r.players).filter(([_, p]) => p.isPhantom);
  if (ghosts.length > 0) {
    const names = ghosts.map(([_, p]) => p.name).join(", ");
    await update(ref(db, `rooms/${state.roomCode}/players/${r.organizer}`), { rep: 0 });
    await addLog(`AUDIT SUCCESS! Phantom player(s) exposed: ${names}. Organizer busted!`, "chaos");
    await triggerAlert("AUDIT EXPOSED FRAUD!", `Caught phantom player(s): ${names}! The Organizer's Rep is now 0.`);
  } else {
    await update(ref(db, `rooms/${state.roomCode}/players/${state.playerId}`), {
      rep: Math.max(0, (r.players[state.playerId].rep ?? 100) - 20)
    });
    await addLog(`${r.players[state.playerId].name} called an audit... CLEAN LEDGER (-20 Rep).`, "sys");
  }
};

// CHAOS: BRIBE ORGANIZER
$("bribeBtn").onclick = async () => {
  const me = state.room.players[state.playerId];
  await update(ref(db, `rooms/${state.roomCode}/players/${state.playerId}`), {
    cash: (me.cash || 0) - 300,
    rep: Math.min(100, (me.rep || 0) + 25)
  });
  await addLog(`${me.name} slipped 300 THB under the table to buy goodwill (+25 Rep).`, "win");
};

// CHAOS: CALL POLICE
$("policeBtn").onclick = async () => {
  const r = state.room;
  const criminals = Object.values(r.players).filter(p => p.status === "FLED" || p.isPhantom);
  if (criminals.length > 0) {
    const names = criminals.map(c => c.name).join(", ");
    await addLog(`POLICE RAID! Warrants issued for: ${names}!`, "chaos");
    await triggerAlert("POLICE RAID!", `Officers froze the ledger and flagged: ${names}!`);
  } else {
    await update(ref(db, `rooms/${state.roomCode}/players/${state.playerId}`), {
      rep: Math.max(0, (r.players[state.playerId].rep ?? 100) - 30)
    });
    await addLog(`${r.players[state.playerId].name} called the cops on a clean circle (-30 Rep).`, "sys");
  }
};

// CHAOS: LOAN SHARK
$("sharkBtn").onclick = async () => {
  const me = state.room.players[state.playerId];
  await update(ref(db, `rooms/${state.roomCode}/players/${state.playerId}`), {
    cash: (me.cash || 0) + 1000,
    rep: Math.max(0, (me.rep || 0) - 30)
  });
  await addLog(`${me.name} borrowed 1,000 THB from a Loan Shark (+1000 THB, -30 Rep).`, "chaos");
};

// WHISPER / BLUFF
$("whisperBtn").onclick = async () => {
  const msg = $("whisperInput").value.trim();
  if (!msg) return;
  const me = state.room.players[state.playerId];
  await addLog(`[${me.name}]: "${msg}"`, "sys");
  $("whisperInput").value = "";
};