/**
 * "אמא של מישהו" - Multiplayer Browser Game
 *
 * NETWORKING APPROACH:
 * This game uses PeerJS (WebRTC wrapper) for peer-to-peer communication.
 * - PeerJS provides free signaling servers, so no custom backend is needed
 * - One player becomes the "host" (room creator) and maintains authoritative game state
 * - Other players connect as "clients" and send actions to the host
 * - Host broadcasts state updates to all connected clients
 * - Room code is a shortened version of the host's PeerJS ID
 *
 * LIMITATIONS:
 * - If host disconnects, the room ends (no host migration)
 * - No persistence - refreshing loses your session
 * - Relies on PeerJS public servers for signaling (may have reliability issues)
 * - One client must always be connected to host (star topology, not mesh)
 *
 * TRADE-OFFS:
 * - Simple architecture over complex peer mesh
 * - Host authority prevents desync but creates single point of failure
 * - Acceptable for casual party game with friends
 */

// ==================== CONSTANTS ====================
const MIN_PLAYERS = 3;
const ROOM_CODE_LENGTH = 6;
const TOAST_DURATION = 3000;

// Message types for network protocol
const MSG = {
  // Lobby messages
  JOIN: "JOIN",
  PLAYER_LIST: "PLAYER_LIST",
  READY_TOGGLE: "READY_TOGGLE",
  GAME_START: "GAME_START",
  PLAYER_LEFT: "PLAYER_LEFT",

  // Game messages
  SECRET_CHOICE: "SECRET_CHOICE",
  CHOICE_MADE: "CHOICE_MADE",
  ASK_QUESTION: "ASK_QUESTION",
  PENDING_QUESTION: "PENDING_QUESTION",
  ANSWER: "ANSWER",
  QUESTION_ANSWERED: "QUESTION_ANSWERED",
  GUESS: "GUESS",
  GUESS_RESULT: "GUESS_RESULT",
  ROUND_END: "ROUND_END",
  NEW_ROUND: "NEW_ROUND",
  BACK_TO_LOBBY: "BACK_TO_LOBBY",

  // Sync
  STATE_SYNC: "STATE_SYNC",
  ERROR: "ERROR",
};

// ==================== STATE ====================
const state = {
  // Current screen: 'join', 'lobby', 'game', 'explosion', 'success'
  screen: "join",

  // Player identity
  me: {
    id: null,
    name: "",
    isReady: false,
  },

  // Room state
  room: {
    isHost: false,
    code: "",
    players: [], // { id, name, isReady }
  },

  // Round state
  round: {
    active: false,
    chooserId: null,
    targetPlayerId: null,
    choiceMade: false,
    questions: [], // { id, text, answer, matchingPlayerIds, associationPercent, askerId }
    candidates: [], // player IDs still possible
    pendingQuestion: null, // { text, askerId }
    currentAnswer: null, // 'yes' or 'no' - temporary during answering
    skippedPlayers: [], // player IDs who made wrong guesses
    guessInProgress: false,
    selectedGuessTarget: null,
  },

  // UI state
  ui: {
    selectedChoiceTarget: null,
    selectedTaggedPlayers: [],
    selectedGuessTarget: null,
  },
};

// ==================== NETWORKING ====================
let peer = null;
let hostConnection = null; // Client's connection to host
let clientConnections = {}; // Host's connections to clients (id -> connection)

/**
 * Generate a short readable room code
 */
function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

/**
 * Initialize PeerJS and create room as host
 */
function createRoom(playerName) {
  const roomCode = generateRoomCode();
  showLoading("יוצר חדר...");

  peer = new Peer(roomCode, {
    debug: 1,
  });

  peer.on("open", (id) => {
    console.log("Room created with ID:", id);
    state.me.id = id;
    state.me.name = playerName;
    state.room.isHost = true;
    state.room.code = roomCode;
    state.room.players = [
      {
        id: id,
        name: playerName,
        isReady: false,
      },
    ];

    hideLoading();
    showScreen("lobby");
    renderLobby();
  });

  peer.on("connection", (conn) => {
    handleNewConnection(conn);
  });

  peer.on("error", (err) => {
    console.error("PeerJS error:", err);
    hideLoading();

    if (err.type === "unavailable-id") {
      // Room code already taken, try again
      showToast("קוד החדר תפוס, מנסה שוב...", "warning");
      createRoom(playerName);
    } else {
      showToast("שגיאה ביצירת החדר: " + err.message, "error");
    }
  });

  peer.on("disconnected", () => {
    console.log("Disconnected from signaling server");
    showToast("התנתקת מהשרת", "warning");
  });
}

/**
 * Connect to existing room as client
 */
function joinRoom(playerName, roomCode) {
  showLoading("מתחבר לחדר...");

  const myId = generateRoomCode() + "-" + Date.now();

  peer = new Peer(myId, {
    debug: 1,
  });

  peer.on("open", (id) => {
    console.log("My peer ID:", id);
    state.me.id = id;
    state.me.name = playerName;
    state.room.isHost = false;
    state.room.code = roomCode.toUpperCase();

    // Connect to host
    hostConnection = peer.connect(roomCode.toUpperCase(), {
      reliable: true,
    });

    hostConnection.on("open", () => {
      console.log("Connected to host");
      // Send join request
      sendToHost({
        type: MSG.JOIN,
        payload: {
          id: state.me.id,
          name: playerName,
        },
      });
    });

    hostConnection.on("data", (data) => {
      handleHostMessage(data);
    });

    hostConnection.on("close", () => {
      console.log("Connection to host closed");
      showToast("החיבור לחדר נסגר", "error");
      resetToJoinScreen();
    });

    hostConnection.on("error", (err) => {
      console.error("Connection error:", err);
      hideLoading();
      showToast("שגיאה בהתחברות: " + err.message, "error");
    });
  });

  peer.on("error", (err) => {
    console.error("PeerJS error:", err);
    hideLoading();

    if (err.type === "peer-unavailable") {
      showToast("החדר לא נמצא", "error");
    } else {
      showToast("שגיאה: " + err.message, "error");
    }
  });
}

/**
 * Host: Handle new client connection
 */
function handleNewConnection(conn) {
  console.log("New connection from:", conn.peer);

  conn.on("open", () => {
    console.log("Connection opened:", conn.peer);
  });

  conn.on("data", (data) => {
    handleClientMessage(conn, data);
  });

  conn.on("close", () => {
    console.log("Connection closed:", conn.peer);
    handlePlayerDisconnect(conn.peer);
  });

  conn.on("error", (err) => {
    console.error("Connection error from", conn.peer, err);
  });
}

/**
 * Host: Handle message from client
 */
function handleClientMessage(conn, data) {
  console.log("Message from client:", data);

  switch (data.type) {
    case MSG.JOIN:
      handlePlayerJoin(conn, data.payload);
      break;
    case MSG.READY_TOGGLE:
      handleReadyToggle(data.payload.id);
      break;
    case MSG.SECRET_CHOICE:
      handleSecretChoice(data.payload);
      break;
    case MSG.ASK_QUESTION:
      handleQuestion(data.payload);
      break;
    case MSG.ANSWER:
      handleAnswer(data.payload);
      break;
    case MSG.GUESS:
      handleGuess(data.payload);
      break;
    case MSG.NEW_ROUND:
      startNewRound();
      break;
    case MSG.BACK_TO_LOBBY:
      backToLobby();
      break;
  }
}

/**
 * Client: Handle message from host
 */
function handleHostMessage(data) {
  console.log("Message from host:", data);

  switch (data.type) {
    case MSG.PLAYER_LIST:
      state.room.players = data.payload.players;
      hideLoading();
      if (state.screen === "join") {
        showScreen("lobby");
      }
      renderLobby();
      break;

    case MSG.PLAYER_LEFT:
      showToast(data.payload.name + " עזב את החדר", "warning");
      state.room.players = data.payload.players;
      renderLobby();

      // If we're in game and players dropped below minimum, go back to lobby
      if (state.screen === "game" && state.room.players.length < MIN_PLAYERS) {
        showToast("אין מספיק שחקנים להמשיך", "error");
        showScreen("lobby");
        renderLobby();
      }
      break;

    case MSG.GAME_START:
      state.round = { ...state.round, ...data.payload.round };
      state.round.candidates = state.room.players.map((p) => p.id);
      showScreen("game");
      renderGame();
      break;

    case MSG.CHOICE_MADE:
      state.round.choiceMade = true;
      renderGame();
      break;

    case MSG.PENDING_QUESTION:
      state.round.pendingQuestion = data.payload;
      renderGame();
      break;

    case MSG.QUESTION_ANSWERED:
      state.round.questions = data.payload.questions;
      state.round.candidates = data.payload.candidates;
      state.round.pendingQuestion = null;
      renderGame();

      // Check for explosion
      if (data.payload.exploded) {
        triggerExplosion(data.payload.targetPlayerId);
      }
      break;

    case MSG.GUESS_RESULT:
      if (data.payload.correct) {
        triggerSuccess(data.payload.guesserId, data.payload.targetPlayerId);
      } else {
        state.round.skippedPlayers = data.payload.skippedPlayers;
        showToast(data.payload.guesserName + " ניחש לא נכון!", "warning");
        renderGame();
      }
      break;

    case MSG.ROUND_END:
      state.round = data.payload.round;
      renderGame();
      break;

    case MSG.NEW_ROUND:
      state.round = data.payload.round;
      state.round.candidates = state.room.players.map((p) => p.id);
      state.ui.selectedChoiceTarget = null;
      state.ui.selectedTaggedPlayers = [];
      hideOverlays();
      renderGame();
      break;

    case MSG.BACK_TO_LOBBY:
      state.room.players = data.payload.players;
      resetRoundState();
      hideOverlays();
      showScreen("lobby");
      renderLobby();
      break;

    case MSG.STATE_SYNC:
      // Full state sync from host
      state.room.players = data.payload.players;
      state.round = data.payload.round;
      if (data.payload.screen) {
        showScreen(data.payload.screen);
      }
      renderCurrentScreen();
      break;

    case MSG.ERROR:
      showToast(data.payload.message, "error");
      break;
  }
}

/**
 * Send message to host (client only)
 */
function sendToHost(message) {
  if (hostConnection && hostConnection.open) {
    hostConnection.send(message);
  }
}

/**
 * Broadcast message to all clients (host only)
 */
function broadcastToClients(message) {
  Object.values(clientConnections).forEach((conn) => {
    if (conn.open) {
      conn.send(message);
    }
  });
}

/**
 * Send message to specific client (host only)
 */
function sendToClient(clientId, message) {
  const conn = clientConnections[clientId];
  if (conn && conn.open) {
    conn.send(message);
  }
}

// ==================== GAME LOGIC (HOST) ====================

/**
 * Host: Handle player joining
 */
function handlePlayerJoin(conn, payload) {
  // Check for duplicate names
  let name = payload.name;
  let counter = 1;
  while (state.room.players.some((p) => p.name === name)) {
    name = payload.name + " " + counter;
    counter++;
  }

  const newPlayer = {
    id: payload.id,
    name: name,
    isReady: false,
  };

  state.room.players.push(newPlayer);
  clientConnections[payload.id] = conn;

  // Broadcast updated player list to all
  broadcastPlayerList();

  showToast(name + " הצטרף לחדר", "success");
}

/**
 * Host: Handle player disconnect
 */
function handlePlayerDisconnect(playerId) {
  const player = state.room.players.find((p) => p.id === playerId);
  if (!player) return;

  state.room.players = state.room.players.filter((p) => p.id !== playerId);
  delete clientConnections[playerId];

  // Broadcast to remaining players
  broadcastToClients({
    type: MSG.PLAYER_LEFT,
    payload: {
      name: player.name,
      players: state.room.players,
    },
  });

  showToast(player.name + " עזב את החדר", "warning");
  renderLobby();

  // Handle mid-game disconnect
  if (state.round.active) {
    // Remove from candidates
    state.round.candidates = state.round.candidates.filter(
      (id) => id !== playerId,
    );

    // If chooser left, end round
    if (playerId === state.round.chooserId) {
      showToast("הבוחר עזב - הסיבוב בוטל", "error");
      backToLobby();
      return;
    }

    // If target left, end round
    if (playerId === state.round.targetPlayerId) {
      showToast("המטרה עזבה - הסיבוב בוטל", "error");
      backToLobby();
      return;
    }

    // If less than minimum players, end game
    if (state.room.players.length < MIN_PLAYERS) {
      showToast("אין מספיק שחקנים להמשיך", "error");
      backToLobby();
      return;
    }

    // Otherwise, recalculate association and continue
    recalculateCandidates();
    broadcastGameState();
  }
}

/**
 * Host: Broadcast current player list
 */
function broadcastPlayerList() {
  const message = {
    type: MSG.PLAYER_LIST,
    payload: {
      players: state.room.players,
    },
  };

  broadcastToClients(message);
  renderLobby(); // Also update host UI
}

/**
 * Host: Handle ready toggle
 */
function handleReadyToggle(playerId) {
  const player = state.room.players.find((p) => p.id === playerId);
  if (player) {
    player.isReady = !player.isReady;
    broadcastPlayerList();
  }
}

/**
 * Host: Start the game
 */
function startGame() {
  if (!canStartGame()) return;

  // Select random chooser
  const chooserIndex = Math.floor(Math.random() * state.room.players.length);
  const chooser = state.room.players[chooserIndex];

  state.round = {
    active: true,
    chooserId: chooser.id,
    targetPlayerId: null,
    choiceMade: false,
    questions: [],
    candidates: state.room.players.map((p) => p.id),
    pendingQuestion: null,
    currentAnswer: null,
    skippedPlayers: [],
    guessInProgress: false,
    selectedGuessTarget: null,
  };

  // Broadcast game start
  broadcastToClients({
    type: MSG.GAME_START,
    payload: {
      round: {
        active: true,
        chooserId: chooser.id,
        choiceMade: false,
        questions: [],
        pendingQuestion: null,
        skippedPlayers: [],
      },
    },
  });

  showScreen("game");
  renderGame();
}

/**
 * Host: Handle secret choice from chooser
 */
function handleSecretChoice(payload) {
  if (payload.chooserId !== state.round.chooserId) return;

  state.round.targetPlayerId = payload.targetId;
  state.round.choiceMade = true;

  // Broadcast that choice was made (but not who)
  broadcastToClients({
    type: MSG.CHOICE_MADE,
  });

  renderGame();
}

/**
 * Host: Handle question from player
 */
function handleQuestion(payload) {
  // Don't allow chooser to ask questions
  if (payload.askerId === state.round.chooserId) return;

  // Don't allow if player is skipped
  if (state.round.skippedPlayers.includes(payload.askerId)) {
    sendToClient(payload.askerId, {
      type: MSG.ERROR,
      payload: { message: "אתה מושהה מלשאול שאלות" },
    });
    return;
  }

  state.round.pendingQuestion = {
    text: payload.text,
    askerId: payload.askerId,
  };

  // Broadcast pending question
  broadcastToClients({
    type: MSG.PENDING_QUESTION,
    payload: state.round.pendingQuestion,
  });

  renderGame();
}

/**
 * Host: Handle answer from chooser
 */
function handleAnswer(payload) {
  if (payload.chooserId !== state.round.chooserId) return;
  if (!state.round.pendingQuestion) return;

  const question = {
    id: state.round.questions.length + 1,
    text: state.round.pendingQuestion.text,
    askerId: state.round.pendingQuestion.askerId,
    answer: payload.answer,
    matchingPlayerIds: payload.matchingPlayerIds,
  };

  // Update candidates based on answer
  if (payload.answer === "yes") {
    // Keep only players who match
    state.round.candidates = state.round.candidates.filter((id) =>
      payload.matchingPlayerIds.includes(id),
    );
  } else {
    // Remove players who match
    state.round.candidates = state.round.candidates.filter(
      (id) => !payload.matchingPlayerIds.includes(id),
    );
  }

  // Calculate association percentage (0% = all candidates, 100% = 1 candidate left)
  const totalPlayers = state.room.players.length;
  const candidatesCount = state.round.candidates.length;
  const associationPercent = totalPlayers <= 1 ? 0 : 
    Math.round(((totalPlayers - candidatesCount) / (totalPlayers - 1)) * 100);

  question.associationPercent = associationPercent;
  state.round.questions.push(question);
  state.round.pendingQuestion = null;

  // Check for explosion (100% means exactly 1 candidate who is the target)
  const exploded =
    candidatesCount === 1 &&
    state.round.candidates[0] === state.round.targetPlayerId;

  // Broadcast update
  broadcastToClients({
    type: MSG.QUESTION_ANSWERED,
    payload: {
      questions: state.round.questions,
      candidates: state.round.candidates,
      exploded: exploded,
      targetPlayerId: exploded ? state.round.targetPlayerId : null,
    },
  });

  if (exploded) {
    triggerExplosion(state.round.targetPlayerId);
  } else {
    renderGame();
  }
}

/**
 * Host: Handle guess from player
 */
function handleGuess(payload) {
  if (payload.guesserId === state.round.chooserId) return;

  const guesser = state.room.players.find((p) => p.id === payload.guesserId);
  const correct = payload.targetId === state.round.targetPlayerId;

  if (correct) {
    // Broadcast success
    broadcastToClients({
      type: MSG.GUESS_RESULT,
      payload: {
        correct: true,
        guesserId: payload.guesserId,
        guesserName: guesser.name,
        targetPlayerId: state.round.targetPlayerId,
      },
    });

    triggerSuccess(payload.guesserId, state.round.targetPlayerId);
  } else {
    // Wrong guess - skip player
    if (!state.round.skippedPlayers.includes(payload.guesserId)) {
      state.round.skippedPlayers.push(payload.guesserId);
    }

    broadcastToClients({
      type: MSG.GUESS_RESULT,
      payload: {
        correct: false,
        guesserId: payload.guesserId,
        guesserName: guesser.name,
        skippedPlayers: state.round.skippedPlayers,
      },
    });

    showToast(guesser.name + " ניחש לא נכון!", "warning");
    renderGame();
  }
}

/**
 * Host: Start new round
 */
function startNewRound() {
  // Select new random chooser (try to pick different from last)
  let availableChoosers = state.room.players.filter(
    (p) => p.id !== state.round.chooserId,
  );
  if (availableChoosers.length === 0) {
    availableChoosers = state.room.players;
  }
  const chooserIndex = Math.floor(Math.random() * availableChoosers.length);
  const chooser = availableChoosers[chooserIndex];

  state.round = {
    active: true,
    chooserId: chooser.id,
    targetPlayerId: null,
    choiceMade: false,
    questions: [],
    candidates: state.room.players.map((p) => p.id),
    pendingQuestion: null,
    currentAnswer: null,
    skippedPlayers: [],
    guessInProgress: false,
    selectedGuessTarget: null,
  };

  state.ui.selectedChoiceTarget = null;
  state.ui.selectedTaggedPlayers = [];

  broadcastToClients({
    type: MSG.NEW_ROUND,
    payload: {
      round: {
        active: true,
        chooserId: chooser.id,
        choiceMade: false,
        questions: [],
        pendingQuestion: null,
        skippedPlayers: [],
      },
    },
  });

  hideOverlays();
  renderGame();
}

/**
 * Host: Go back to lobby
 */
function backToLobby() {
  // Reset ready states
  state.room.players.forEach((p) => (p.isReady = false));

  resetRoundState();

  broadcastToClients({
    type: MSG.BACK_TO_LOBBY,
    payload: {
      players: state.room.players,
    },
  });

  hideOverlays();
  showScreen("lobby");
  renderLobby();
}

/**
 * Host: Broadcast current game state
 */
function broadcastGameState() {
  broadcastToClients({
    type: MSG.STATE_SYNC,
    payload: {
      players: state.room.players,
      round: {
        active: state.round.active,
        chooserId: state.round.chooserId,
        choiceMade: state.round.choiceMade,
        questions: state.round.questions,
        candidates: state.round.candidates,
        pendingQuestion: state.round.pendingQuestion,
        skippedPlayers: state.round.skippedPlayers,
      },
      screen: "game",
    },
  });

  renderGame();
}

/**
 * Host: Recalculate candidates based on all questions
 */
function recalculateCandidates() {
  state.round.candidates = state.room.players.map((p) => p.id);

  state.round.questions.forEach((q) => {
    if (q.answer === "yes") {
      state.round.candidates = state.round.candidates.filter((id) =>
        q.matchingPlayerIds.includes(id),
      );
    } else {
      state.round.candidates = state.round.candidates.filter(
        (id) => !q.matchingPlayerIds.includes(id),
      );
    }
  });
}

// ==================== GAME LOGIC (SHARED) ====================

/**
 * Check if game can start
 */
function canStartGame() {
  return (
    state.room.players.length >= MIN_PLAYERS &&
    state.room.players.every((p) => p.isReady)
  );
}

/**
 * Reset round state
 */
function resetRoundState() {
  state.round = {
    active: false,
    chooserId: null,
    targetPlayerId: null,
    choiceMade: false,
    questions: [],
    candidates: [],
    pendingQuestion: null,
    currentAnswer: null,
    skippedPlayers: [],
    guessInProgress: false,
    selectedGuessTarget: null,
  };

  state.ui.selectedChoiceTarget = null;
  state.ui.selectedTaggedPlayers = [];
  state.ui.selectedGuessTarget = null;
}

/**
 * Reset to join screen
 */
function resetToJoinScreen() {
  if (peer) {
    peer.destroy();
    peer = null;
  }
  hostConnection = null;
  clientConnections = {};

  state.screen = "join";
  state.me = { id: null, name: "", isReady: false };
  state.room = { isHost: false, code: "", players: [] };
  resetRoundState();

  hideOverlays();
  showScreen("join");
}

/**
 * Validate question (basic heuristics)
 */
function validateQuestion(text) {
  const trimmed = text.trim();

  if (trimmed.length < 5) {
    return { valid: false, message: "השאלה קצרה מדי" };
  }

  if (!trimmed.endsWith("?")) {
    return { valid: false, message: "שאלה חייבת להסתיים בסימן שאלה" };
  }

  // Check for yes/no question indicators in Hebrew
  const yesNoIndicators = [
    "האם",
    "האימ",
    "היא",
    "הוא",
    "הם",
    "יש",
    "אין",
    "זה",
    "זו",
    "זאת",
  ];
  const hasIndicator = yesNoIndicators.some((ind) => trimmed.includes(ind));

  if (!hasIndicator) {
    // Not strictly blocking, just warning
    console.log("Question might not be yes/no:", trimmed);
  }

  return { valid: true };
}

/**
 * Calculate current association percentage
 * 0% = all players are candidates (no narrowing yet)
 * 100% = narrowed to exactly 1 player (explosion!)
 */
function getAssociationPercent() {
  const totalPlayers = state.room.players.length;
  if (totalPlayers <= 1) return 0;
  const candidatesCount = state.round.candidates.length;
  // How close are we to identifying the target?
  // 0% = everyone is still a candidate
  // 100% = only 1 candidate left
  return Math.round(
    ((totalPlayers - candidatesCount) / (totalPlayers - 1)) * 100,
  );
}

/**
 * Get danger level based on candidates
 */
function getDangerLevel() {
  const percent = getAssociationPercent();
  if (percent <= 50) return "safe";
  if (percent <= 75) return "warning";
  return "danger";
}

// ==================== UI RENDERING ====================

/**
 * Show specific screen
 */
function showScreen(screenName) {
  state.screen = screenName;

  document.querySelectorAll(".screen").forEach((screen) => {
    screen.classList.remove("active");
  });

  const screen = document.getElementById(screenName + "-screen");
  if (screen) {
    screen.classList.add("active");
  }
}

/**
 * Render current screen based on state
 */
function renderCurrentScreen() {
  switch (state.screen) {
    case "lobby":
      renderLobby();
      break;
    case "game":
      renderGame();
      break;
  }
}

/**
 * Render lobby screen
 */
function renderLobby() {
  // Room code
  document.getElementById("room-code-text").textContent = state.room.code;

  // Players list
  const playersList = document.getElementById("lobby-players-list");
  playersList.innerHTML = state.room.players
    .map(
      (player) => `
        <div class="player-item ${player.id === state.me.id ? "is-me" : ""} ${player.isReady ? "is-ready" : ""}">
            <span class="player-name">
                ${player.id === state.me.id ? "👤 " : ""}${escapeHtml(player.name)}
            </span>
            <span class="player-status ${player.isReady ? "ready" : ""}">
                ${player.isReady ? "✓ מוכן" : "ממתין..."}
            </span>
        </div>
    `,
    )
    .join("");

  // Update ready button
  const readyBtn = document.getElementById("ready-btn");
  const myPlayer = state.room.players.find((p) => p.id === state.me.id);
  if (myPlayer) {
    state.me.isReady = myPlayer.isReady;
    readyBtn.textContent = myPlayer.isReady ? "לא מוכן ✗" : "אני מוכן! ✓";
    readyBtn.className = myPlayer.isReady
      ? "btn btn-secondary"
      : "btn btn-primary";
  }

  // Status text
  const statusText = document.getElementById("lobby-status-text");
  const canStart = canStartGame();
  const playersNeeded = MIN_PLAYERS - state.room.players.length;
  const readyCount = state.room.players.filter((p) => p.isReady).length;

  if (state.room.players.length < MIN_PLAYERS) {
    statusText.textContent = `צריך עוד ${playersNeeded} שחקנים (מינימום ${MIN_PLAYERS})`;
  } else if (!canStart) {
    statusText.textContent = `${readyCount}/${state.room.players.length} שחקנים מוכנים`;
  } else {
    statusText.textContent = "כולם מוכנים! אפשר להתחיל";
  }

  // Start button (host only)
  const startBtn = document.getElementById("start-game-btn");
  startBtn.disabled = !canStart;
  startBtn.style.display = state.room.isHost ? "" : "none";
}

/**
 * Render game screen
 */
function renderGame() {
  const isChooser = state.me.id === state.round.chooserId;
  const chooser = state.room.players.find(
    (p) => p.id === state.round.chooserId,
  );

  // Update chooser display
  document.getElementById("current-chooser-name").textContent = chooser
    ? chooser.name + (isChooser ? " (אתה!)" : "")
    : "---";

  // Association meter
  renderAssociationMeter();

  // Secret choice panel (chooser only, before choice made)
  const secretChoicePanel = document.getElementById("secret-choice-panel");
  const waitingChoiceMsg = document.getElementById("waiting-choice-msg");

  if (!state.round.choiceMade) {
    if (isChooser) {
      secretChoicePanel.classList.remove("hidden");
      waitingChoiceMsg.classList.add("hidden");
      renderChoiceGrid();
    } else {
      secretChoicePanel.classList.add("hidden");
      waitingChoiceMsg.classList.remove("hidden");
    }
  } else {
    secretChoicePanel.classList.add("hidden");
    waitingChoiceMsg.classList.add("hidden");
  }

  // Q&A Section
  const qaSection = document.getElementById("qa-section");
  const questionInputSection = document.getElementById(
    "question-input-section",
  );
  const answerSection = document.getElementById("answer-section");
  const guessSection = document.getElementById("guess-section");
  const guessPanel = document.getElementById("guess-panel");

  if (state.round.choiceMade) {
    qaSection.classList.remove("hidden");

    if (state.round.pendingQuestion) {
      // There's a pending question
      if (isChooser) {
        // Chooser needs to answer
        questionInputSection.classList.add("hidden");
        answerSection.classList.remove("hidden");
        guessSection.classList.add("hidden");
        guessPanel.classList.add("hidden");

        document.getElementById("pending-question-text").textContent =
          state.round.pendingQuestion.text;

        // Show tagging section if answer was selected
        const taggingSection = document.getElementById("tagging-section");
        if (state.round.currentAnswer) {
          taggingSection.classList.remove("hidden");
          renderTaggingGrid();
        } else {
          taggingSection.classList.add("hidden");
        }
      } else {
        // Non-chooser waits for answer
        questionInputSection.classList.add("hidden");
        answerSection.classList.remove("hidden");
        guessSection.classList.add("hidden");
        guessPanel.classList.add("hidden");

        document.getElementById("pending-question-text").textContent =
          state.round.pendingQuestion.text;

        // Hide answer buttons for non-choosers
        document.querySelector(".answer-buttons").style.display = "none";
        document.getElementById("tagging-section").classList.add("hidden");
      }
    } else {
      // No pending question
      if (isChooser) {
        questionInputSection.classList.add("hidden");
        answerSection.classList.add("hidden");
        guessSection.classList.add("hidden");
        guessPanel.classList.add("hidden");
      } else {
        // Can non-chooser ask or guess?
        const isSkipped = state.round.skippedPlayers.includes(state.me.id);

        if (state.round.guessInProgress) {
          questionInputSection.classList.add("hidden");
          guessSection.classList.add("hidden");
          guessPanel.classList.remove("hidden");
          renderGuessGrid();
        } else {
          questionInputSection.classList.remove("hidden");
          questionInputSection.querySelector("input").disabled = isSkipped;
          questionInputSection.querySelector("button").disabled = isSkipped;

          guessSection.classList.remove("hidden");
          guessPanel.classList.add("hidden");
        }

        answerSection.classList.add("hidden");
      }

      document.querySelector(".answer-buttons").style.display = "";
    }
  } else {
    qaSection.classList.add("hidden");
  }

  // Candidates display
  const candidatesSection = document.getElementById("candidates-section");
  if (state.round.choiceMade && state.round.questions.length > 0) {
    candidatesSection.classList.remove("hidden");
    renderCandidatesGrid();
  } else {
    candidatesSection.classList.add("hidden");
  }

  // Question log
  renderQuestionLog();

  // Round controls
  const roundControls = document.getElementById("round-controls");
  roundControls.classList.add("hidden"); // Hide by default, show after round ends
}

/**
 * Render association meter
 */
function renderAssociationMeter() {
  const percent = getAssociationPercent();
  const dangerLevel = getDangerLevel();

  const fill = document.getElementById("association-fill");
  const percentDisplay = document.getElementById("association-percent");
  const candidatesCount = document.getElementById("candidates-count");

  fill.style.width = percent + "%";
  fill.className = "meter-fill " + dangerLevel;

  percentDisplay.textContent = percent + "%";
  percentDisplay.className = "meter-percent " + dangerLevel;

  candidatesCount.innerHTML = `מועמדים: <span>${state.round.candidates.length}</span> / <span>${state.room.players.length}</span>`;
}

/**
 * Render choice grid for chooser
 */
function renderChoiceGrid() {
  const grid = document.getElementById("choice-players-grid");
  grid.innerHTML = state.room.players
    .map(
      (player) => `
        <button class="player-btn ${state.ui.selectedChoiceTarget === player.id ? "selected" : ""}"
                data-player-id="${player.id}">
            ${escapeHtml(player.name)}
            ${player.id === state.me.id ? " (אני)" : ""}
        </button>
    `,
    )
    .join("");

  // Attach event listeners
  grid.querySelectorAll(".player-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.ui.selectedChoiceTarget = btn.dataset.playerId;
      renderChoiceGrid();
      document.getElementById("confirm-choice-btn").disabled = false;
    });
  });
}

/**
 * Render tagging grid for chooser answering
 */
function renderTaggingGrid() {
  const grid = document.getElementById("tagging-players-grid");
  grid.innerHTML = state.room.players
    .map(
      (player) => `
        <button class="player-btn ${state.ui.selectedTaggedPlayers.includes(player.id) ? "selected" : ""}"
                data-player-id="${player.id}">
            ${escapeHtml(player.name)}
        </button>
    `,
    )
    .join("");

  // Attach event listeners
  grid.querySelectorAll(".player-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const playerId = btn.dataset.playerId;
      if (state.ui.selectedTaggedPlayers.includes(playerId)) {
        state.ui.selectedTaggedPlayers = state.ui.selectedTaggedPlayers.filter(
          (id) => id !== playerId,
        );
      } else {
        state.ui.selectedTaggedPlayers.push(playerId);
      }
      renderTaggingGrid();
    });
  });
}

/**
 * Render guess grid
 */
function renderGuessGrid() {
  const grid = document.getElementById("guess-players-grid");
  grid.innerHTML = state.room.players
    .filter((p) => p.id !== state.me.id) // Can't guess yourself
    .map(
      (player) => `
            <button class="player-btn ${state.ui.selectedGuessTarget === player.id ? "selected" : ""}"
                    data-player-id="${player.id}">
                ${escapeHtml(player.name)}
            </button>
        `,
    )
    .join("");

  // Attach event listeners
  grid.querySelectorAll(".player-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.ui.selectedGuessTarget = btn.dataset.playerId;
      renderGuessGrid();
      document.getElementById("confirm-guess-btn").disabled = false;
    });
  });
}

/**
 * Render candidates grid
 */
function renderCandidatesGrid() {
  const grid = document.getElementById("candidates-grid");
  grid.innerHTML = state.room.players
    .map((player) => {
      const isCandidate = state.round.candidates.includes(player.id);
      return `
            <div class="player-btn ${isCandidate ? "candidate" : "eliminated"}">
                ${escapeHtml(player.name)}
                ${isCandidate ? " ✓" : " ✗"}
            </div>
        `;
    })
    .join("");
}

/**
 * Render question log
 */
function renderQuestionLog() {
  const logEntries = document.getElementById("log-entries");

  if (state.round.questions.length === 0) {
    logEntries.innerHTML = '<p class="log-empty">עדיין לא נשאלו שאלות</p>';
    return;
  }

  logEntries.innerHTML = state.round.questions
    .map((q) => {
      const asker = state.room.players.find((p) => p.id === q.askerId);
      const answerClass = q.answer === "yes" ? "answer-yes" : "answer-no";

      return `
            <div class="log-entry ${answerClass}">
                <div class="log-turn">שאלה #${q.id} ${asker ? "(" + escapeHtml(asker.name) + ")" : ""}</div>
                <div class="log-question">${escapeHtml(q.text)}</div>
                <div class="log-answer">
                    <span class="log-answer-text ${q.answer === "yes" ? "yes" : "no"}">
                        ${q.answer === "yes" ? "כן ✓" : "לא ✗"}
                    </span>
                    <span class="log-association">שיוך: ${q.associationPercent}%</span>
                </div>
            </div>
        `;
    })
    .join("");

  // Scroll to bottom
  logEntries.scrollTop = logEntries.scrollHeight;
}

// ==================== EXPLOSION & SUCCESS ====================

/**
 * Trigger explosion animation
 */
function triggerExplosion(targetPlayerId) {
  const target = state.room.players.find((p) => p.id === targetPlayerId);
  document.getElementById("revealed-target").textContent = target
    ? target.name
    : "---";

  const overlay = document.getElementById("explosion-overlay");
  overlay.classList.remove("hidden");

  // Add screen shake to body
  document.body.style.animation = "shake 0.5s ease-in-out";
  setTimeout(() => {
    document.body.style.animation = "";
  }, 500);

  state.round.active = false;
}

/**
 * Trigger success animation
 */
function triggerSuccess(guesserId, targetPlayerId) {
  const guesser = state.room.players.find((p) => p.id === guesserId);
  const target = state.room.players.find((p) => p.id === targetPlayerId);

  document.getElementById("guesser-name-display").textContent =
    (guesser ? guesser.name : "---") + " ניחש נכון!";
  document.getElementById("success-revealed-target").textContent = target
    ? target.name
    : "---";

  const overlay = document.getElementById("success-overlay");
  overlay.classList.remove("hidden");

  state.round.active = false;
}

/**
 * Hide all overlays
 */
function hideOverlays() {
  document.getElementById("explosion-overlay").classList.add("hidden");
  document.getElementById("success-overlay").classList.add("hidden");
  document.getElementById("loading-overlay").classList.add("hidden");
}

// ==================== UI UTILITIES ====================

/**
 * Show loading overlay
 */
function showLoading(text) {
  document.getElementById("loading-text").textContent = text || "טוען...";
  document.getElementById("loading-overlay").classList.remove("hidden");
}

/**
 * Hide loading overlay
 */
function hideLoading() {
  document.getElementById("loading-overlay").classList.add("hidden");
}

/**
 * Show toast notification
 */
function showToast(message, type = "info") {
  const container = document.getElementById("toast-container");
  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.textContent = message;

  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add("toast-out");
    setTimeout(() => {
      if (toast.parentNode) {
        toast.parentNode.removeChild(toast);
      }
    }, 300);
  }, TOAST_DURATION);
}

/**
 * Escape HTML to prevent XSS
 */
function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// ==================== EVENT HANDLERS ====================

function initEventHandlers() {
  // Join screen
  document.getElementById("create-room-btn").addEventListener("click", () => {
    const name = document.getElementById("player-name").value.trim();
    if (!name) {
      showToast("אנא הכנס שם", "error");
      return;
    }
    if (name.length < 2) {
      showToast("השם קצר מדי", "error");
      return;
    }
    createRoom(name);
  });

  document.getElementById("join-room-btn").addEventListener("click", () => {
    const name = document.getElementById("player-name").value.trim();
    const code = document.getElementById("room-code-input").value.trim();

    if (!name) {
      showToast("אנא הכנס שם", "error");
      return;
    }
    if (name.length < 2) {
      showToast("השם קצר מדי", "error");
      return;
    }
    if (!code) {
      showToast("אנא הכנס קוד חדר", "error");
      return;
    }

    joinRoom(name, code);
  });

  // Allow Enter key to submit
  document.getElementById("player-name").addEventListener("keypress", (e) => {
    if (e.key === "Enter") {
      const code = document.getElementById("room-code-input").value.trim();
      if (code) {
        document.getElementById("join-room-btn").click();
      } else {
        document.getElementById("create-room-btn").click();
      }
    }
  });

  document
    .getElementById("room-code-input")
    .addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        document.getElementById("join-room-btn").click();
      }
    });

  // Lobby screen
  document.getElementById("copy-code-btn").addEventListener("click", () => {
    navigator.clipboard
      .writeText(state.room.code)
      .then(() => showToast("קוד הועתק!", "success"))
      .catch(() => showToast("לא ניתן להעתיק", "error"));
  });

  document.getElementById("ready-btn").addEventListener("click", () => {
    if (state.room.isHost) {
      // Host toggles locally
      const me = state.room.players.find((p) => p.id === state.me.id);
      if (me) {
        me.isReady = !me.isReady;
        state.me.isReady = me.isReady;
        broadcastPlayerList();
      }
    } else {
      // Client sends to host
      sendToHost({
        type: MSG.READY_TOGGLE,
        payload: { id: state.me.id },
      });
    }
  });

  document.getElementById("start-game-btn").addEventListener("click", () => {
    if (state.room.isHost && canStartGame()) {
      startGame();
    }
  });

  document.getElementById("leave-room-btn").addEventListener("click", () => {
    resetToJoinScreen();
  });

  // Game screen - Secret choice
  document
    .getElementById("confirm-choice-btn")
    .addEventListener("click", () => {
      if (!state.ui.selectedChoiceTarget) return;

      if (state.room.isHost) {
        handleSecretChoice({
          chooserId: state.me.id,
          targetId: state.ui.selectedChoiceTarget,
        });
      } else {
        sendToHost({
          type: MSG.SECRET_CHOICE,
          payload: {
            chooserId: state.me.id,
            targetId: state.ui.selectedChoiceTarget,
          },
        });
      }
    });

  // Game screen - Ask question
  document.getElementById("ask-question-btn").addEventListener("click", () => {
    const input = document.getElementById("question-input");
    const text = input.value.trim();

    const validation = validateQuestion(text);
    if (!validation.valid) {
      showToast(validation.message, "error");
      return;
    }

    if (state.room.isHost) {
      handleQuestion({
        askerId: state.me.id,
        text: text,
      });
    } else {
      sendToHost({
        type: MSG.ASK_QUESTION,
        payload: {
          askerId: state.me.id,
          text: text,
        },
      });
    }

    input.value = "";
  });

  document
    .getElementById("question-input")
    .addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        document.getElementById("ask-question-btn").click();
      }
    });

  // Game screen - Answer (chooser)
  document.getElementById("answer-yes-btn").addEventListener("click", () => {
    state.round.currentAnswer = "yes";
    state.ui.selectedTaggedPlayers = [];
    renderGame();
  });

  document.getElementById("answer-no-btn").addEventListener("click", () => {
    state.round.currentAnswer = "no";
    state.ui.selectedTaggedPlayers = [];
    renderGame();
  });

  document
    .getElementById("confirm-answer-btn")
    .addEventListener("click", () => {
      if (!state.round.currentAnswer) return;

      const payload = {
        chooserId: state.me.id,
        answer: state.round.currentAnswer,
        matchingPlayerIds: state.ui.selectedTaggedPlayers,
      };

      if (state.room.isHost) {
        handleAnswer(payload);
      } else {
        sendToHost({
          type: MSG.ANSWER,
          payload: payload,
        });
      }

      state.round.currentAnswer = null;
      state.ui.selectedTaggedPlayers = [];
    });

  // Game screen - Guess
  document.getElementById("make-guess-btn").addEventListener("click", () => {
    state.round.guessInProgress = true;
    state.ui.selectedGuessTarget = null;
    renderGame();
  });

  document.getElementById("cancel-guess-btn").addEventListener("click", () => {
    state.round.guessInProgress = false;
    state.ui.selectedGuessTarget = null;
    renderGame();
  });

  document.getElementById("confirm-guess-btn").addEventListener("click", () => {
    if (!state.ui.selectedGuessTarget) return;

    const payload = {
      guesserId: state.me.id,
      targetId: state.ui.selectedGuessTarget,
    };

    if (state.room.isHost) {
      handleGuess(payload);
    } else {
      sendToHost({
        type: MSG.GUESS,
        payload: payload,
      });
    }

    state.round.guessInProgress = false;
    state.ui.selectedGuessTarget = null;
  });

  // Overlay buttons
  document
    .getElementById("explosion-continue-btn")
    .addEventListener("click", () => {
      if (state.room.isHost) {
        startNewRound();
      } else {
        sendToHost({ type: MSG.NEW_ROUND });
      }
    });

  document
    .getElementById("success-continue-btn")
    .addEventListener("click", () => {
      if (state.room.isHost) {
        startNewRound();
      } else {
        sendToHost({ type: MSG.NEW_ROUND });
      }
    });

  document.getElementById("new-round-btn").addEventListener("click", () => {
    if (state.room.isHost) {
      startNewRound();
    } else {
      sendToHost({ type: MSG.NEW_ROUND });
    }
  });

  document.getElementById("back-to-lobby-btn").addEventListener("click", () => {
    if (state.room.isHost) {
      backToLobby();
    } else {
      sendToHost({ type: MSG.BACK_TO_LOBBY });
    }
  });
}

// ==================== INITIALIZATION ====================

document.addEventListener("DOMContentLoaded", () => {
  console.log("אמא של מישהו - Game initialized");
  initEventHandlers();

  // Focus name input on load
  document.getElementById("player-name").focus();
});
