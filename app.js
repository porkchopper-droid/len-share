import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getDatabase, ref, set, get, push, update, onValue, runTransaction, onDisconnect, serverTimestamp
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

// Game constants
const BID_SECONDS = 60;
const BRIBE = 300, LOAN = 1000, LOAN_REPAY = 1300, MIN_BID_REP = 50;
const OFFLINE_KICK_MS = 60000;  // organizer may drop a hand that has been offline this long
const TAKEOVER_MS = 30000;      // after the deadline, any player may trigger the reveal

const state = {
  roomCode: null, playerId: null, isOrg: false, room: null, lastAlertId: null,
  timerInt: null, unsubRoom: null, unsubConn: null, revealingRound: null,
  dismissed: new Set(), busy: new Set()
};

async function withGuard(key, fn) {
  if (state.busy.has(key)) return;
  state.busy.add(key);
  try {
    await fn();
  } finally {
    state.busy.delete(key);
  }
}

const $ = id => document.getElementById(id);
const uid = () => "p_" + Math.random().toString(36).slice(2, 8);
const genCode = () => Math.random().toString(36).slice(2, 6).toUpperCase();
const roomRef = () => ref(db, `rooms/${state.roomCode}`);
const playerRef = (id = state.playerId) => ref(db, `rooms/${state.roomCode}/players/${id}`);
const isGone = p => p.status === "FLED" || p.status === "BUSTED" || p.status === "ABANDONED";
const isLive = r => r.status === "BIDDING" || r.status === "REVEAL" || r.status === "REVEALING";
const inGame = p => p.status === "ALIVE" || p.status === "DEAD";

async function addLog(text, type = "sys") {
  await push(ref(db, `rooms/${state.roomCode}/log`), { text, type, ts: now() });
}
async function triggerAlert(title, body) {
  await set(ref(db, `rooms/${state.roomCode}/alert`), { id: now(), title, body });
}
async function endRoom(reason) {
  await update(roomRef(), { status: "ENDED", bidDeadline: 0, endReason: reason });
}

$("closeAlertBtn").onclick = () => {
  $("alertModal").style.display = "none";
};

// ASCII ART
const ART = {
  FLED: String.raw`
           |\
           | \          $ $ $
      _____|__\_____
      \  LAO-BOUND  /
 ~~~~~~\____________/~~~~~~~~~~~
  ~  ~  ~  ~  ~  ~  ~  ~  ~  ~
 THAILAND <--- MEKONG ---> LAOS`,
  BUSTED: String.raw`
 ||  ||  ||  ||  ||  ||  ||
 ||  ||  ||  ||  ||  ||  ||
 ||      NONG KHAI       ||
 ||      POLICE STN      ||
 ||  ||  ||  ||  ||  ||  ||
 ||  ||  ||  ||  ||  ||  ||
 ===========================`,
  ABANDONED: String.raw`
   +----------+
   |   EXIT   |  ---->  ...
   +----------+`,
  ENDED: String.raw`
 +----------------------------+
 |   G A M E      O V E R     |
 +----------------------------+`
};

// COUNTDOWN LOOP + AUTO REVEAL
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
      $("bidStatusMsg").textContent = "Time is up! Revealing...";
    }
    maybeAutoReveal(r);
  }, 250);
}

// Reveal as soon as every eligible hand has bid, or when time runs out.
// The organizer's client does it. If the organizer is offline, or 30s late, anyone may.
function maybeAutoReveal(r) {
  if (!r.players || !r.players[state.playerId]) return;
  if (r.status !== "BIDDING" || !r.bidDeadline || state.revealingRound === r.round) return;
  const left = r.bidDeadline - now();
  const orgOnline = r.players[r.organizer]?.online !== false;
  const mine = state.isOrg || !orgOnline;
  const voters = Object.values(r.players).filter(p =>
    p.status === "ALIVE" && !p.isPhantom && (p.rep ?? 100) >= MIN_BID_REP && p.online !== false);
  const allIn = voters.length > 0 && voters.every(p => p.hasBid);
  const due = left <= 0 ? (mine || left <= -TAKEOVER_MS) : (allIn && mine);
  if (due) revealBids();
}

// CREATE ROOM
$("createBtn").onclick = () => withGuard("create", async () => {
  const name = $("playerName").value.trim() || "Boss";
  const parsed = parseInt($("baseShareInput").value, 10);
  const baseShare = Math.max(100, Number.isFinite(parsed) ? parsed : 1000);
  $("baseShareInput").value = baseShare;
  const roomCode = genCode();
  const playerId = uid();

  await set(ref(db, `rooms/${roomCode}`), {
    status: "LOBBY",
    round: 1,
    circle: 0,
    baseShare,
    bidDeadline: 0,
    organizer: playerId,
    players: {
      [playerId]: { name, status: "ALIVE", cash: 0, rep: 100, hasBid: false, isPhantom: false, online: true }
    },
    bids: {},
    history: {},
    log: { init: { text: `Room ${roomCode} opened by ${name} (Base: ${baseShare} THB).`, type: "sys", ts: now() } }
  });

  enterRoom(roomCode, playerId, true);
});

// JOIN ROOM
$("joinBtn").onclick = () => withGuard("join", async () => {
  const name = $("playerName").value.trim() || "Player";
  const roomCode = $("roomCodeInput").value.trim().toUpperCase();
  if (roomCode.length !== 4) { $("lobbyError").textContent = "Enter a 4-letter room code."; return; }

  const snap = await get(ref(db, `rooms/${roomCode}`));
  if (!snap.exists()) { $("lobbyError").textContent = "Room not found."; return; }
  const room = snap.val();
  if (room.status !== "LOBBY") {
    $("lobbyError").textContent = room.status === "ENDED"
      ? "That circle has already ended."
      : "That circle is already in progress.";
    return;
  }

  const playerId = uid();
  await set(ref(db, `rooms/${roomCode}/players/${playerId}`), {
    name, status: "ALIVE", cash: 0, rep: 100, hasBid: false, isPhantom: false, online: true
  });
  state.roomCode = roomCode;
  await addLog(`${name} joined the circle.`, "sys");
  enterRoom(roomCode, playerId, room.organizer === playerId);
});

function enterRoom(roomCode, playerId, isOrg) {
  state.unsubRoom?.();
  state.unsubConn?.();
  state.roomCode = roomCode;
  state.playerId = playerId;
  state.isOrg = isOrg;
  $("lobbyError").textContent = "";
  $("lobbyView").classList.add("hidden");
  $("gameView").classList.remove("hidden");
  $("uiRoomCode").textContent = roomCode;
  if (isOrg) $("organizerControls").classList.remove("hidden");
  startTimerLoop();
  saveSession(roomCode, playerId);

  state.unsubRoom = onValue(roomRef(), snap => {
    if (!snap.exists()) { exitToLobby("That room was closed."); return; }
    state.room = snap.val();
    if (!state.room.players?.[state.playerId]) { exitToLobby("You are no longer in that circle."); return; }
    render();
  });

  // Presence: lets everyone see who dropped off
  state.unsubConn = onValue(ref(db, ".info/connected"), snap => {
    if (!snap.val() || !state.playerId) return;
    onDisconnect(playerRef()).update({ online: false, offlineAt: serverTimestamp() });
    update(playerRef(), { online: true, offlineAt: null });
  });
}

// LEAVE / EXIT
function exitToLobby(msg = "") {
  state.unsubRoom?.();
  state.unsubConn?.();
  if (state.timerInt) clearInterval(state.timerInt);
  clearSeat(state.playerId);
  Object.assign(state, {
    roomCode: null, playerId: null, isOrg: false, room: null, lastAlertId: null,
    timerInt: null, unsubRoom: null, unsubConn: null, revealingRound: null
  });
  state.dismissed.clear();
  state.busy.clear();
  $("gameView").classList.add("hidden");
  $("lobbyView").classList.remove("hidden");
  $("organizerControls").classList.add("hidden");
  $("endScreen").classList.add("hidden");
  $("alertModal").style.display = "none";
  $("resumeBtn").classList.add("hidden");
  $("lobbyError").textContent = msg;
  $("topBadges").innerHTML = `<span class="badge">OFFLINE / LOBBY</span>`;
}

async function leaveRoom() {
  const r = state.room;
  const me = r?.players?.[state.playerId];
  const roomCode = state.roomCode;
  if (!r || !me) { exitToLobby(); return; }

  const live = isLive(r) && inGame(me);
  const orgLeavingLive = state.isOrg && isLive(r);
  if (orgLeavingLive || live) {
    const msg = orgLeavingLive
      ? "You are the organizer. Leaving now ends the circle for everyone. Leave?"
      : "Leaving mid-game counts as quitting: your Rep goes to 0 and the organizer covers your share. Leave?";
    if (!confirm(msg)) return;
  }

  state.unsubRoom?.();
  state.unsubRoom = null;
  try {
    onDisconnect(playerRef()).cancel();
    if (orgLeavingLive) {
      if (inGame(me)) {
        await update(playerRef(), { status: "ABANDONED", rep: 0, online: false });
        await addLog(`${me.name} (Organizer) ABANDONED the circle with everyone's money.`, "chaos");
      } else {
        await update(playerRef(), { online: false });
        await addLog(`${me.name} (Organizer) left the circle. Game ended.`, "chaos");
      }
      await endRoom("organizer-left");
    } else if (live) {
      await update(playerRef(), { status: "ABANDONED", rep: 0, hasBid: false, online: false });
      await addLog(`${me.name} QUIT the circle and left the organizer holding the bag.`, "chaos");
      await triggerAlert("RAGE QUIT!", `${me.name} walked out. The organizer now covers their share every round.`);
    } else if (r.status === "LOBBY") {
      if (state.isOrg) {
        await set(roomRef(), null);
      } else {
        await set(playerRef(), null);
        await addLog(`${me.name} left the lobby.`, "sys");
      }
    } else {
      await update(playerRef(), { online: false });
    }
  } catch (e) { console.error(e); }
  state.roomCode = roomCode;
  exitToLobby();
}
$("leaveBtn").onclick = leaveRoom;
$("endLeaveBtn").onclick = leaveRoom;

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
function clearSeat(playerId) {
  for (const storage of ["sessionStorage", "localStorage"]) {
    const seat = loadSeat(storage);
    if (seat && (!playerId || seat.playerId === playerId)) {
      try { window[storage].removeItem(SEAT_KEY); } catch {}
    }
  }
}
async function resumeSeat(seat) {
  const snap = await get(ref(db, `rooms/${seat.roomCode}`));
  const room = snap.val();
  if (!room?.players?.[seat.playerId]) {
    clearSeat(seat.playerId);
    $("resumeBtn").classList.add("hidden");
    $("lobbyError").textContent = "That seat no longer exists.";
    return;
  }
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

// BANNER: what the people who ran have cost the circle
function renderBanner(r) {
  const box = $("fugitiveBanner");
  box.innerHTML = "";
  const lines = [];
  const players = Object.values(r.players);
  players.filter(p => p.status === "FLED").forEach(p =>
    lines.push(`${p.name} FLED TO LAOS with ${p.fledWith ?? 0} THB.`));
  players.filter(p => p.status === "ABANDONED").forEach(p =>
    lines.push(`${p.name} QUIT the circle.`));
  const goneCount = players.filter(p => !p.isPhantom && isGone(p)).length;
  const org = r.players[r.organizer];
  if (goneCount > 0 && org && !isGone(org) && r.status !== "ENDED") {
    lines.push(`The organizer covers ${goneCount * r.baseShare} THB every round for the missing hands.`);
  }
  box.classList.toggle("hidden", lines.length === 0);
  lines.forEach(t => {
    const d = document.createElement("div");
    d.textContent = `!! ${t}`;
    box.appendChild(d);
  });
}

// FULL-SCREEN SCREENS: fled, busted, dropped, game over
const END_TEXT = {
  complete: ["CIRCLE COMPLETE", "Every hand has been paid out."],
  empty: ["NOBODY LEFT", "No live hands remain. The circle collapsed."],
  "organizer-left": ["THE ORGANIZER BAILED", "The organizer walked out with the circle still running."]
};

function renderOverlay(r, me) {
  const box = $("endScreen");
  let kind = null;
  if (r.status === "ENDED") kind = "ENDED";
  else if (me && ["FLED", "BUSTED", "ABANDONED"].includes(me.status)) kind = me.status;
  const key = kind ? `${kind}:${r.circle || 0}` : null;
  if (!kind || state.dismissed.has(key)) { box.classList.add("hidden"); return; }

  $("endArt").textContent = (ART[kind] || "").replace(/^\n/, "");
  $("endViewBtn").onclick = () => { state.dismissed.add(key); box.classList.add("hidden"); };
  $("endNewBtn").classList.toggle("hidden", !(kind === "ENDED" && state.isOrg));
  $("endTableWrap").classList.toggle("hidden", kind !== "ENDED");

  const title = $("endTitle"), body = $("endBody");
  if (kind === "FLED") {
    title.textContent = "YOU ESCAPED TO LAOS";
    body.textContent = `You crossed the Mekong with ${me.fledWith ?? 0} THB. Rep: 0. You are out of the game. The border police can still raid before the next round opens.`;
  } else if (kind === "BUSTED") {
    title.textContent = "BUSTED AT THE BORDER";
    body.textContent = "The cash is gone and your Rep is 0. You are out of the game.";
  } else if (kind === "ABANDONED") {
    title.textContent = "YOU ARE OUT";
    body.textContent = "You quit, or you were dropped for being offline. The organizer covers your share.";
  } else {
    const [t, b] = END_TEXT[r.endReason] || END_TEXT.complete;
    title.textContent = t;
    body.textContent = b;
    const tbody = $("endTable");
    tbody.innerHTML = "";
    Object.entries(r.players)
      .filter(([, p]) => !p.isPhantom)
      .map(([id, p]) => ({ id, p, net: (p.cash || 0) - (p.debt || 0) }))
      .sort((a, b) => b.net - a.net)
      .forEach(({ id, p, net }) => {
        let verdict = net > 0 ? "walked away ahead" : (net < 0 ? "left in the red" : "broke even");
        if (p.status === "FLED") verdict = "FUGITIVE";
        if (p.status === "BUSTED") verdict = "JAILED";
        if (p.status === "ABANDONED") verdict = "QUIT";
        const color = net < 0 ? "var(--danger)" : "var(--amber)";
        addRow(tbody, [
          [p.name + (id === r.organizer ? " ★" : "")],
          [`${net} THB`, color],
          [verdict, color]
        ]);
      });
  }
  box.classList.remove("hidden");
}

function render() {
  const r = state.room;
  const players = r.players || {};
  const me = players[state.playerId];
  state.isOrg = r.organizer === state.playerId;

  $("uiRound").textContent = r.round;
  $("uiBase").textContent = r.baseShare;
  $("bidInput").max = Math.max(0, r.baseShare - 1);
  $("uiStatus").textContent = r.status;
  $("topBadges").innerHTML = `<span class="badge amber">ROOM: ${state.roomCode}</span> <span class="badge">${state.isOrg ? "ORGANIZER" : "MEMBER"}</span>`;

  if (me) {
    $("myStats").textContent = `YOU: ${me.name} | ${me.status} | CASH: ${me.cash} THB | REP: ${me.rep}`;
    const timeLeft = r.bidDeadline ? r.bidDeadline - now() : 1;
    $("bidStatusMsg").textContent = me.hasBid ? "Sealed bid locked in." : "";
    const lowRep = (me.rep ?? 100) < MIN_BID_REP;
    $("submitBidBtn").disabled = !(r.status === "BIDDING" && me.status === "ALIVE" && !me.hasBid && timeLeft > 0 && !lowRep);
    const live = isLive(r);
    const here = inGame(me);
    $("auditBtn").disabled = !(live && here);
    $("bribeBtn").disabled = !(live && here && !state.isOrg && me.bribedRound !== r.round && (me.rep ?? 100) < 100);
    $("policeBtn").disabled = !(live && here && !me.calledPolice);
    $("sharkBtn").disabled = !(live && me.status === "ALIVE" && !me.debt);
    const canChat = r.status !== "ENDED" && here;
    $("whisperBtn").disabled = !canChat;
    $("whisperInput").disabled = !canChat;
    if (lowRep && me.status === "ALIVE") $("myStats").textContent += " | REP TOO LOW TO BID";
    if (me.debt) $("myStats").textContent += ` | DEBT: ${me.debt} THB`;
    $("fleeBtn").disabled = (r.status === "ENDED" || me.status !== "DEAD" || me.cash <= 0);
  }

  // Live Players Table
  const tbody = $("playerTable");
  tbody.innerHTML = "";
  Object.entries(players).forEach(([id, p]) => {
    const badgeColor = p.status === "ALIVE" ? "var(--border)" : (p.status === "DEAD" ? "var(--amber)" : "var(--danger)");
    const offline = (!p.isPhantom && p.online === false && !isGone(p)) ? " [OFFLINE]" : "";
    addRow(tbody, [
      [p.name + (id === r.organizer ? " ★" : "") + offline],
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
  $("fakeBidBtn").disabled = r.status !== "BIDDING";
  $("kickBtn").disabled = !isLive(r);
  $("newCircleBtn").disabled = r.status !== "ENDED";

  renderBanner(r);
  renderOverlay(r, me);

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
    await update(roomRef(), updates);
    await addLog(`ROUND 1: Organizer took the full ${pot} THB pot (0% interest) and turned DEAD.`, "win");
  }
};

// SUBMIT BID
$("submitBidBtn").onclick = () => withGuard("bid", async () => {
  const r = state.room;
  const me = r?.players?.[state.playerId];
  if (!r || !me || r.status !== "BIDDING" || me.status !== "ALIVE" || me.hasBid) return;
  if ((me.rep ?? 100) < MIN_BID_REP) return;
  if (r.bidDeadline && r.bidDeadline <= now()) return;
  const maxBid = Math.max(0, r.baseShare - 1);
  const bid = Math.min(maxBid, Math.max(0, parseInt($("bidInput").value, 10) || 0));
  $("bidInput").value = bid;
  await update(roomRef(), {
    [`bids/${state.playerId}`]: bid,
    [`players/${state.playerId}/hasBid`]: true
  });
});

// REVEAL BIDS & PAYOUT
// A transaction on the status makes sure only one client does the payout.
async function revealBids() {
  state.revealingRound = state.room.round;
  const claim = await runTransaction(ref(db, `rooms/${state.roomCode}/status`),
    cur => (cur === "BIDDING" ? "REVEALING" : undefined));
  if (!claim.committed) return;
  try {
    await payoutRound();
  } catch (e) {
    console.error(e);
    await set(ref(db, `rooms/${state.roomCode}/status`), "BIDDING");
  }
}
$("revealBtn").onclick = revealBids;

async function payoutRound() {
  const r = (await get(roomRef())).val();
  const aliveIds = Object.keys(r.players).filter(id => r.players[id].status === "ALIVE");

  if (aliveIds.length === 0) {
    await endRoom("empty");
    await addLog("No ALIVE players left. Circle ended.", "win");
    return;
  }

  // Highest bid wins; ties are drawn at random
  const maxBid = Math.max(0, r.baseShare - 1);
  const bidOf = id => Math.min(Math.max(0, (r.bids || {})[id] ?? 0), maxBid);
  const highBid = Math.max(...aliveIds.map(bidOf));
  const top = aliveIds.filter(id => bidOf(id) === highBid);
  const bidSummary = aliveIds.map(id => `${r.players[id].name}:${bidOf(id)}`);
  const winnerId = top[Math.floor(Math.random() * top.length)];

  const last = aliveIds.length === 1;
  const updates = { status: last ? "ENDED" : "REVEAL", bidDeadline: 0 };
  if (last) updates.endReason = "complete";
  let pot = 0;
  const alivePay = Math.max(0, r.baseShare - highBid);
  const deadPay = r.baseShare;
  const cash = {};
  const add = (id, amount) => { cash[id] = (cash[id] ?? r.players[id].cash ?? 0) + amount; };

  Object.entries(r.players).forEach(([id, p]) => {
    if (id === winnerId) return;
    let payer = id;
    if (isGone(p)) {
      // The organizer covers hands that ran, unless the organizer ran too
      if (isGone(r.players[r.organizer])) return;
      payer = r.organizer;
    }
    const pay = p.status === "ALIVE" ? alivePay : deadPay;
    pot += pay;
    add(payer, -pay);
  });

  const winner = r.players[winnerId];
  updates[`players/${winnerId}/status`] = "DEAD";
  if (winner.isPhantom) {
    add(r.organizer, pot); // the ghost's pot goes to whoever invented it
  } else {
    add(winnerId, pot - (winner.debt || 0));
    updates[`players/${winnerId}/debt`] = 0;
  }
  Object.entries(cash).forEach(([id, v]) => { updates[`players/${id}/cash`] = v; });
  updates[`history/r${r.round}`] = {
    round: r.round,
    winner: winner.name,
    winBid: highBid,
    allBids: bidSummary.join(", "),
    pot,
    alivePay,
    deadPay
  };

  await update(roomRef(), updates);
  await addLog(`ROUND ${r.round} RESULT: ${winner.name} won (${highBid} THB bid) -> Pot: ${pot} THB!`, "win");
  if (last) await addLog("Every hand has been paid out. Circle ended.", "win");
}

// NEXT ROUND (WITH 60s COUNTDOWN)
$("nextRoundBtn").onclick = () => withGuard("nextRound", async () => {
  const r = state.room;
  if (!r || !state.isOrg || r.status !== "REVEAL") return;
  const anyAlive = Object.values(r.players).some(p => p.status === "ALIVE" && !p.isPhantom);
  if (!anyAlive) {
    await endRoom("empty");
    await addLog("No live hands left to bid. Circle ended.", "win");
    return;
  }
  const deadline = now() + BID_SECONDS * 1000;
  const updates = {
    round: r.round + 1,
    status: "BIDDING",
    bidDeadline: deadline,
    bids: {}
  };
  Object.entries(r.players).forEach(([id, p]) => { if (p.hasBid) updates[`players/${id}/hasBid`] = false; });
  await update(roomRef(), updates);
  await addLog(`--- ROUND ${r.round + 1} OPEN: 60s countdown started! ---`, "sys");
});

// ORGANIZER: DROP HANDS THAT WENT OFFLINE
$("kickBtn").onclick = () => withGuard("kick", async () => {
  const r = state.room;
  if (!r || !state.isOrg || !isLive(r)) return;
  const t = now();
  const stale = Object.entries(r.players).filter(([id, p]) =>
    !p.isPhantom && id !== r.organizer && inGame(p) && p.online === false &&
    p.offlineAt && t - p.offlineAt > OFFLINE_KICK_MS);
  if (stale.length === 0) {
    await addLog("Nobody has been offline for over 60 seconds.", "sys");
    return;
  }
  const u = {};
  stale.forEach(([id]) => {
    u[`${id}/status`] = "ABANDONED";
    u[`${id}/rep`] = 0;
    u[`${id}/hasBid`] = false;
  });
  await update(ref(db, `rooms/${state.roomCode}/players`), u);
  await addLog(`${stale.map(([, p]) => p.name).join(", ")} dropped off the grid and left the circle. The organizer covers their share.`, "chaos");
});

// ORGANIZER: NEW CIRCLE (same room, same people, clean slate)
$("newCircleBtn").onclick = () => withGuard("newCircle", async () => {
  const r = state.room;
  if (!r || !state.isOrg || r.status !== "ENDED") return;
  const u = {};
  Object.entries(r.players).forEach(([id, p]) => {
    if (p.isPhantom || p.status === "ABANDONED") { u[`players/${id}`] = null; return; }
    u[`players/${id}/status`] = "ALIVE";
    u[`players/${id}/cash`] = 0;
    u[`players/${id}/rep`] = 100;
    u[`players/${id}/hasBid`] = false;
    ["debt", "bribedRound", "calledPolice", "fledWith", "fledRound"].forEach(k => { u[`players/${id}/${k}`] = null; });
  });
  Object.assign(u, {
    status: "LOBBY", round: 1, bidDeadline: 0, bids: null, history: null, alert: null, endReason: null,
    circle: (r.circle || 0) + 1,
    log: { init: { text: `New circle opened (Base: ${r.baseShare} THB).`, type: "sys", ts: now() } }
  });
  await update(roomRef(), u);
});
$("endNewBtn").onclick = () => $("newCircleBtn").onclick();

// Shared helper: remove phantom hands, zero organizer Rep, and fine organizer baseShare per ghost
function applyPhantomPenalty(r, ghosts, callerId, addCash, u) {
  const names = ghosts.map(([, p]) => p.name).join(", ");
  const fine = ghosts.length * r.baseShare;
  const org = r.players[r.organizer];
  ghosts.forEach(([id]) => { u[id] = null; });
  if (org) u[`${r.organizer}/rep`] = 0;

  const victims = Object.entries(r.players).filter(([id, p]) => !p.isPhantom && inGame(p) && id !== r.organizer);
  const orgBustedNow = u[`${r.organizer}/status`] === "BUSTED";
  if (org && !orgBustedNow && victims.length > 0) {
    const share = Math.floor(fine / victims.length);
    const rest = fine - share * victims.length;
    const remTarget = victims.some(([id]) => id === callerId) ? callerId : victims[0][0];
    addCash(r.organizer, -fine);
    victims.forEach(([id]) => {
      addCash(id, share + (id === remTarget ? rest : 0));
    });
    return { names, fine, split: true };
  }
  if (org && !orgBustedNow) addCash(r.organizer, -fine);
  return { names, fine: orgBustedNow ? 0 : fine, split: false };
}

// CHAOS: FLEE TO LAOS
$("fleeBtn").onclick = () => withGuard("flee", async () => {
  const r = state.room;
  const me = r?.players?.[state.playerId];
  if (!r || !me || r.status === "ENDED" || me.status !== "DEAD" || (me.cash || 0) <= 0) return;
  const caught = Math.random() < Math.max(0.1, (100 - (me.rep ?? 100)) / 100); // low Rep, worse odds
  if (caught) {
    await update(playerRef(), { status: "BUSTED", cash: 0, rep: 0 });
    await addLog(`${me.name} tried to FLEE TO LAOS... BUSTED at Nong Khai! Lost all cash.`, "chaos");
    await triggerAlert("BORDER BUST!", `${me.name} tried to flee across the Mekong with ${me.cash} THB and got caught by police!`);
  } else {
    await update(playerRef(), { status: "FLED", rep: 0, fledWith: me.cash, fledRound: r.round });
    await addLog(`${me.name} FLED TO LAOS with ${me.cash} THB! Circle is short a payer.`, "chaos");
    await triggerAlert("ESCAPED TO LAOS!", `${me.name} crossed the Mekong with ${me.cash} THB! The circle is in trouble!`);
  }
});

// CHAOS: PHANTOM PLAYER (ORG)
$("phantomBtn").onclick = () => withGuard("phantom", async () => {
  const r = state.room;
  if (!r || !state.isOrg || r.status === "ENDED") return;
  const fakeId = "ghost_" + Math.random().toString(36).slice(2, 6);
  const fakeNames = ["Uncle_Fake", "Ghost_Noi", "Phantom_Ek", "Shadow_Bea"];
  const name = fakeNames[Math.floor(Math.random() * fakeNames.length)];
  await set(ref(db, `rooms/${state.roomCode}/players/${fakeId}`), {
    name, status: "ALIVE", cash: 0, rep: 50, hasBid: false, isPhantom: true
  });
  await addLog(`${name} joined the circle.`, "sys");
});

// CHAOS: FAKE BID RUMOR (ORG)
$("fakeBidBtn").onclick = () => withGuard("fakeBid", async () => {
  const r = state.room;
  if (!r || !state.isOrg || r.status !== "BIDDING") return;
  const fakeAmount = Math.floor(Math.random() * 250 + 150);
  await addLog(`[RUMOR] Organizer whispers: "Someone just privately bid ~${fakeAmount} THB..."`, "chaos");
});

// CHAOS: AUDIT LEDGER
$("auditBtn").onclick = () => withGuard("audit", async () => {
  const r = state.room;
  const me = r?.players?.[state.playerId];
  if (!r || !me || !isLive(r) || !inGame(me)) return;
  const ghosts = Object.entries(r.players).filter(([_, p]) => p.isPhantom);
  if (ghosts.length > 0) {
    const u = {};
    const cash = {};
    const addCash = (id, delta) => { cash[id] = (cash[id] ?? r.players[id]?.cash ?? 0) + delta; };
    const { names, fine, split } = applyPhantomPenalty(r, ghosts, state.playerId, addCash, u);
    Object.entries(cash).forEach(([id, v]) => { u[`${id}/cash`] = v; });
    await update(ref(db, `rooms/${state.roomCode}/players`), u);
    const fineText = split
      ? ` Organizer fined ${fine} THB (split among members) and Rep dropped to 0.`
      : ` Organizer fined ${fine} THB and Rep dropped to 0.`;
    await addLog(`AUDIT SUCCESS! Phantom player(s) exposed: ${names}.${fineText}`, "chaos");
    await triggerAlert("AUDIT EXPOSED FRAUD!", `Caught phantom player(s): ${names}!${fineText}`);
  } else {
    await update(playerRef(), {
      rep: Math.max(0, (me.rep ?? 100) - 20)
    });
    await addLog(`${me.name} called an audit... CLEAN LEDGER (-20 Rep).`, "sys");
  }
});

// BRIBE: paid to the organizer, once per round
$("bribeBtn").onclick = () => withGuard("bribe", async () => {
  const r = state.room;
  const me = r?.players?.[state.playerId];
  if (!r || !me || !isLive(r) || !inGame(me) || state.isOrg) return;
  if (me.bribedRound === r.round || (me.rep ?? 100) >= 100) return;
  await update(ref(db, `rooms/${state.roomCode}/players`), {
    [`${state.playerId}/cash`]: (me.cash || 0) - BRIBE,
    [`${state.playerId}/rep`]: Math.min(100, (me.rep ?? 100) + 25),
    [`${state.playerId}/bribedRound`]: r.round,
    [`${r.organizer}/cash`]: (r.players[r.organizer].cash || 0) + BRIBE
  });
  await addLog(`${me.name} slipped ${BRIBE} THB to the organizer (+25 Rep).`, "win");
});

// CALL POLICE: once per player.
// A fugitive can only be caught in the round they fled; their cash is split among the hands still in.
// Phantoms are removed, the organizer's Rep drops to 0, and they are fined baseShare per phantom.
$("policeBtn").onclick = () => withGuard("police", async () => {
  const r = state.room;
  const me = r?.players?.[state.playerId];
  if (!r || !me || !isLive(r) || !inGame(me) || me.calledPolice) return;
  const entries = Object.entries(r.players);
  const fugitives = entries.filter(([_, p]) => p.status === "FLED" && p.fledRound === r.round);
  const ghosts = entries.filter(([_, p]) => p.isPhantom);
  const lateFugitives = entries.some(([_, p]) => p.status === "FLED");

  if (fugitives.length === 0 && ghosts.length === 0) {
    if (lateFugitives) {
      await update(playerRef(), { calledPolice: true });
      await addLog(`${me.name} called the police, but the fugitives are already deep in Laos. Call wasted.`, "sys");
    } else {
      await update(playerRef(), { calledPolice: true, rep: Math.max(0, (me.rep ?? 100) - 30) });
      await addLog(`${me.name} called the cops on a clean circle (-30 Rep).`, "sys");
    }
    return;
  }

  const u = { [`${state.playerId}/calledPolice`]: true };
  const cash = {};
  const addCash = (id, delta) => { cash[id] = (cash[id] ?? r.players[id]?.cash ?? 0) + delta; };
  const logs = [];
  const alerts = [];

  if (fugitives.length > 0) {
    const seized = fugitives.reduce((sum, [_, p]) => sum + Math.max(0, p.cash || 0), 0);
    const receivers = entries.filter(([_, p]) => !p.isPhantom && inGame(p));
    const caught = [];
    fugitives.forEach(([id, p]) => {
      u[`${id}/status`] = "BUSTED";
      u[`${id}/cash`] = 0;
      u[`${id}/rep`] = 0;
      caught.push(p.name);
    });
    if (receivers.length > 0) {
      const share = Math.floor(seized / receivers.length);
      const rest = seized - share * receivers.length;
      receivers.forEach(([id]) => {
        addCash(id, share + (id === state.playerId ? rest : 0));
      });
    }
    logs.push(`POLICE RAID! ${caught.join(", ")} caught at the border. ${seized} THB seized and split among the remaining hands.`);
    alerts.push(`${caught.join(", ")} caught with the loot (${seized} THB split among players left).`);
  }

  if (ghosts.length > 0) {
    const { names, fine, split } = applyPhantomPenalty(r, ghosts, state.playerId, addCash, u);
    const fineText = fine > 0
      ? ` Organizer fined ${fine} THB${split ? " (split among members)" : ""} and Rep is now 0.`
      : " Organizer's Rep is now 0.";
    logs.push(`POLICE found phantom hand(s): ${names}.${fineText}`);
    alerts.push(`Officers exposed phantom hand(s): ${names}.${fineText}`);
  }

  Object.entries(cash).forEach(([id, v]) => { u[`${id}/cash`] = v; });
  await update(ref(db, `rooms/${state.roomCode}/players`), u);
  for (const msg of logs) await addLog(msg, "chaos");
  await triggerAlert(fugitives.length > 0 ? "BORDER RAID!" : "POLICE RAID!", alerts.join(" "));
});

// LOAN SHARK: one debt at a time, taken out of your next pot
$("sharkBtn").onclick = () => withGuard("shark", async () => {
  const r = state.room;
  const me = r?.players?.[state.playerId];
  if (!r || !me || !isLive(r) || me.status !== "ALIVE" || me.debt) return;
  await update(playerRef(), {
    cash: (me.cash || 0) + LOAN,
    debt: LOAN_REPAY,
    rep: Math.max(0, (me.rep ?? 100) - 30)
  });
  await addLog(`${me.name} borrowed ${LOAN} THB from a Loan Shark. Owes ${LOAN_REPAY} (-30 Rep).`, "chaos");
});

// WHISPER / BLUFF
$("whisperBtn").onclick = () => withGuard("whisper", async () => {
  const r = state.room;
  const me = r?.players?.[state.playerId];
  if (!r || !me || r.status === "ENDED" || !inGame(me)) return;
  const msg = $("whisperInput").value.trim();
  if (!msg) return;
  await addLog(`[${me.name}]: "${msg}"`, "sys");
  $("whisperInput").value = "";
});