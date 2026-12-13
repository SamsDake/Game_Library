import express from "express";
import type { Request, Response } from "express";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import multer from "multer";
import { Server } from "socket.io";
import type {
  AdminConfigPayload,
  AppState,
  ClaimPlayerPayload,
  GameConfig,
  GameState,
  HiderRunState,
  JoinGamePayload,
  PlayerInternal,
  PlayerPublic,
  ProofRecord,
  RoutePreview,
  SelectRolePayload,
  SetReadyPayload
} from "../../shared/types";
import { OBJECTIVE_CATEGORIES } from "../../shared/poi-categories";
import { StateStore } from "./state-store";
import { estimateAvailable, loadedRegions, loadRegions } from "./poi-index";
import { planRoutes } from "./route-gen";
import { distanceMeters } from "./geo";
import { seekerStatusPayload } from "./seeker-status";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PIN = process.env.ADMIN_PIN || "1234";
const UPLOAD_DIR = path.resolve(ROOT, process.env.UPLOAD_DIR || "data/uploads");
const STATE_FILE = path.resolve(ROOT, process.env.STATE_FILE || "data/state.json");
const CLIENT_DIST = path.resolve(ROOT, "client/dist");
const PUBLIC_BASE_PATH = normalizeBasePath(process.env.APP_BASE_PATH || "/hide-and-seek/");
const PLAYER_STALE_SWEEP_MS = 10 * 1000;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!process.env.ADMIN_PIN) console.warn("[hide-and-seek] ADMIN_PIN not set; using development PIN 1234.");

const DEFAULT_CONFIG: GameConfig = {
  centerLat: 51.5074,
  centerLng: -0.1278,
  radiusM: 1500,
  objectiveCount: 6,
  minDistanceM: 300,
  maxDistanceM: 900,
  totalMinutes: 30,
  categories: [...OBJECTIVE_CATEGORIES],
  sameRouteForAll: true,
  revealObjectivesTogether: false,
  seekerCompass: false
};

const initialState = (): AppState => ({
  phase: "lobby",
  config: DEFAULT_CONFIG,
  players: {},
  game: null
});

const store = new StateStore(initialState(), STATE_FILE);
let state: AppState = store.load();

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 15 * 1024 * 1024, cors: { origin: true } });

let countdownInterval: NodeJS.Timeout | null = null;
const proofUploadGames = new WeakMap<Request, string>();

const storage = multer.diskStorage({
  destination(req, _file, cb) {
    const gameId = proofUploadGames.get(req);
    if (!gameId || state.game?.id !== gameId || state.game.phase !== "active") {
      cb(new Error("game_not_active"), "");
      return;
    }
    const dir = path.join(UPLOAD_DIR, gameId);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      cb(err as Error, "");
      return;
    }
    cb(null, dir);
  },
  filename(_req, file, cb) {
    const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
    cb(null, `${id("proof")}${ext}`);
  }
});
const allowedImageMimeTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
const allowedImageExtensions = new Set([".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif"]);
const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (!allowedImageMimeTypes.has(file.mimetype) || !allowedImageExtensions.has(ext)) {
      return cb(new Error("invalid_photo_type"));
    }
    cb(null, true);
  }
});
const uploadProofPhoto = upload.single("photo");

app.use((req, res, next) => {
  const origin = req.headers.origin;
  res.header("Access-Control-Allow-Origin", origin || "*");
  res.header("Vary", "Origin");
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});
app.use((req, _res, next) => {
  if (PUBLIC_BASE_PATH && (req.url === PUBLIC_BASE_PATH || req.url.startsWith(`${PUBLIC_BASE_PATH}/`))) {
    req.url = req.url.slice(PUBLIC_BASE_PATH.length) || "/";
  }
  next();
});
app.use(express.json());
app.get("/uploads/:gameId/:filename", (req, res) => {
  res.set("Cache-Control", "no-store");
  if (state.game?.phase !== "active" || req.params.gameId !== state.game.id
    || !/^proof_[a-z0-9]+_[a-z0-9]+\.(?:jpe?g|png|webp|heic|heif)$/.test(req.params.filename)) {
    res.sendStatus(404);
    return;
  }
  res.sendFile(req.params.filename, { root: path.join(UPLOAD_DIR, state.game.id), cacheControl: false }, err => {
    if (err && !res.headersSent) res.sendStatus(404);
  });
});
app.use("/uploads", (_req, res) => res.sendStatus(404));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, phase: state.phase, players: Object.keys(state.players).length, preloadedRegions: loadedRegions() });
});

app.get("/api/objectives/estimate", (req: Request, res: Response) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const radiusM = Number(req.query.radiusM);
  const categories = String(req.query.categories || "").split(",").filter(c => (OBJECTIVE_CATEGORIES as string[]).includes(c));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(radiusM) || !categories.length) {
    res.status(400).json({ ok: false, error: "invalid_params" });
    return;
  }
  const estimate = estimateAvailable([lng, lat], radiusM, categories as GameConfig["categories"]);
  res.json({ ok: true, estimate });
});

app.post("/api/proofs", (req, res) => {
  const game = state.game;
  if (!game || game.phase !== "active") {
    res.status(409).json({ ok: false, error: "game_not_active" });
    return;
  }
  proofUploadGames.set(req, game.id);
  uploadProofPhoto(req, res, err => {
    if (err) {
      if (err instanceof Error && err.message === "game_not_active") {
        res.status(409).json({ ok: false, error: "game_not_active" });
        return;
      }
      const error = err instanceof multer.MulterError
        ? (err.code === "LIMIT_FILE_SIZE" ? "photo_too_large" : "invalid_photo")
        : err instanceof Error && err.message === "invalid_photo_type"
          ? "invalid_photo_type"
          : "invalid_photo";
      res.status(400).json({ ok: false, error });
      return;
    }
    handleProof(req, res, game.id);
  });
});

function handleProof(req: Request, res: Response, uploadGameId: string) {
  const { playerId, playerSecret } = req.body;
  const objectiveIndex = Number(req.body.objectiveIndex);
  const player = state.players[playerId];
  const game = state.game;
  const hider = game?.hiders[playerId];

  const fail = (status: number, error: string) => {
    if (req.file) fs.rm(req.file.path, { force: true }, () => undefined);
    res.status(status).json({ ok: false, error });
  };

  if (!game || game.phase !== "active" || game.id !== uploadGameId) return fail(409, "game_not_active");
  if (!player || player.role !== "HIDE" || player.secret !== playerSecret) return fail(403, "invalid_player");
  if (!hider) return fail(404, "hider_not_found");
  if (hider.caughtAt) return fail(409, "hider_caught");
  if (!req.file) return fail(400, "photo_required");
  if (!Number.isFinite(objectiveIndex) || objectiveIndex !== hider.objectiveIndex) return fail(409, "objective_changed");
  const alternate = hider.alternates?.[objectiveIndex];
  const objective = alternate && req.body.objectiveId === alternate.id ? alternate : hider.route[objectiveIndex];
  if (!objective) return fail(409, "no_current_objective");

  const proofId = path.basename(req.file.filename, path.extname(req.file.filename));
  const proof: ProofRecord = {
    id: proofId,
    hiderId: playerId,
    hiderName: player.name,
    objectiveIndex,
    objective,
    photoUrl: `/uploads/${game.id}/${req.file.filename}`,
    submittedAt: Date.now()
  };
  hider.proofs.push(proof);
  game.allProofs.push(proof);
  hider.objectiveIndex += 1;

  saveState();
  io.emit("proof_accepted", { proof, hiderId: playerId });
  const unlocked = hider.alternates?.[hider.objectiveIndex];
  if (unlocked) io.emit("alternate_unlocked", { hiderId: playerId, hiderName: player.name, objectiveIndex: hider.objectiveIndex, objective: unlocked });
  finishIfAllHidersDone(game);
  gameTick();
  res.json({ ok: true, proof, nextObjectiveIndex: hider.objectiveIndex, allDone: hider.objectiveIndex >= hider.route.length });
}

io.on("connection", socket => {
  let preview: { id: string; config: string; hiderIds: string[]; routes: PlannedRoutes } | null = null;
  socket.emit("lobby_update", lobbyPayload());
  // Handlers reply through their second argument. A client that sends something other than an
  // ack callback there would otherwise make the reply throw and stop the server.
  socket.use((packet, next) => {
    if (packet.length > 2 && typeof packet[2] !== "function") packet[2] = noop;
    next();
  });

  socket.on("join_game", (payload: JoinGamePayload, ack = noop) => {
    const role = payload?.role ?? null;
    if (!payload) return ack({ ok: false, error: "invalid_join" });
    if (role && !["HIDE", "SEEK", "ADMIN"].includes(role)) return ack({ ok: false, error: "invalid_role" });
    if (role === "ADMIN" && String(payload.adminPin || "") !== ADMIN_PIN) {
      return ack({ ok: false, error: "invalid_admin_pin" });
    }

    const existing = payload.playerId && state.players[payload.playerId]?.secret === payload.playerSecret
      ? state.players[payload.playerId]
      : null;

    // A socket maps to a single active identity. If this socket was previously attached to a
    // different player (e.g. switching from HIDE to ADMIN in the same tab), drop that stale
    // association so it doesn't linger as a ghost roster entry.
    const previousPlayerId = socket.data.playerId;
    if (previousPlayerId && previousPlayerId !== existing?.id) {
      const previous = state.players[previousPlayerId];
      if (previous) {
        previous.sockets = previous.sockets.filter(socketId => socketId !== socket.id);
        previous.online = previous.sockets.length > 0;
        if (!previous.online && !isMatchParticipant(previous.id)) delete state.players[previousPlayerId];
      }
    }

    const player: PlayerInternal = existing || {
      id: id("p"),
      secret: id("secret"),
      joinedAt: Date.now(),
      sockets: [],
      online: false,
      role: null,
      ready: false,
      name: "Player"
    };
    player.name = cleanName(payload.name || player.name);
    // A brand-new player can't take a HIDE/SEEK role mid-game: they aren't part of the running
    // game, so the role would only produce a ghost roster entry that looks claimable but has no
    // terminal behind it. This happens in practice when a device with a stale stored role from a
    // previous session opens the page mid-game. Existing players re-asserting their role (e.g.
    // reconnects) and admin logins are unaffected.
    const authenticatedAdmin = role === "ADMIN" || (existing?.id === socket.data.playerId && socket.data.isAdmin === true);
    if (!isMatchParticipant(player.id)) {
      if (authenticatedAdmin) player.role = "ADMIN";
      else if (player.role === "ADMIN") player.role = null;
      else if (role && state.phase === "lobby") player.role = role;
    }
    player.online = true;
    player.sockets = Array.from(new Set([...(player.sockets || []), socket.id]));
    state.players[player.id] = player;
    socket.data.playerId = player.id;
    socket.data.isAdmin = authenticatedAdmin;
    if (authenticatedAdmin) socket.join("admins");
    else socket.leave("admins");

    saveState();
    broadcastLobby();
    ack({ ok: true, playerId: player.id, playerSecret: player.secret, role: player.role, isAdmin: authenticatedAdmin });
    if (role !== "ADMIN" && state.game?.endReason && state.phase === "ended") {
      socket.emit("game_over", gameOverPayload(state.game, state.game.endReason));
    }
  });

  socket.on("select_role", (payload: SelectRolePayload, ack = noop) => {
    const player = state.players[socket.data.playerId];
    if (!player) return ack({ ok: false, error: "not_joined" });
    if (state.phase !== "lobby") return ack({ ok: false, error: "game_in_progress" });
    if (!["HIDE", "SEEK"].includes(payload?.role)) return ack({ ok: false, error: "invalid_role" });
    player.role = payload.role;
    player.ready = false;
    saveState();
    broadcastLobby();
    ack({ ok: true });
  });

  socket.on("set_ready", (payload: SetReadyPayload, ack = noop) => {
    const player = state.players[socket.data.playerId];
    if (!player) return ack({ ok: false, error: "not_joined" });
    if (!player.role || player.role === "ADMIN") return ack({ ok: false, error: "role_required" });
    player.ready = !!payload?.ready;
    saveState();
    broadcastLobby();
    ack({ ok: true });
  });

  socket.on("claim_player", (payload: ClaimPlayerPayload, ack = noop) => {
    // Gated on "active" specifically, matching gameTick — that's the only phase which actually
    // delivers hider_status/seeker_status, so claiming during "countdown"/"ended" would otherwise
    // hand back a valid identity whose terminal can never render.
    const game = state.game;
    if (state.phase !== "active" || !game) return ack({ ok: false, error: "game_not_active" });
    const target = state.players[payload?.playerId];
    if (!target) return ack({ ok: false, error: "player_not_found" });
    if (!playerHasLiveTerminal(target)) return ack({ ok: false, error: "no_terminal" });

    // Detach this socket from its previous identity. A roleless previous identity (e.g. the
    // placeholder a fresh page's auto-join creates) is deleted once socketless so repeated claims
    // don't litter the roster; identities with a role are kept — likely a live player mid-run
    // whose game.hiders/seekerIds linkage must survive so they can be reclaimed later.
    const previousPlayerId = socket.data.playerId;
    if (previousPlayerId && previousPlayerId !== target.id) {
      const previous = state.players[previousPlayerId];
      if (previous) {
        previous.sockets = previous.sockets.filter(socketId => socketId !== socket.id);
        if (!previous.sockets.length && !previous.role) delete state.players[previousPlayerId];
        else previous.online = previous.sockets.length > 0;
      }
    }

    target.online = true;
    target.sockets = Array.from(new Set([...(target.sockets || []), socket.id]));
    socket.data.playerId = target.id;
    socket.data.isAdmin = false;
    socket.leave("admins");

    // Ship the current terminal state in the ack so the claiming client can render immediately,
    // instead of sitting on the Lobby until the next gameTick happens to deliver a status event.
    const secondsRemaining = secondsRemainingFor(game);
    const status = target.role === "HIDE"
      ? { hiderStatus: hiderStatusPayload(game.hiders[target.id], secondsRemaining) }
      : { seekerStatus: seekerStatusPayload(game, secondsRemaining) };

    saveState();
    broadcastLobby();
    ack({ ok: true, playerId: target.id, playerSecret: target.secret, role: target.role, name: target.name, ...status });
  });

  socket.on("admin_update_config", (payload: AdminConfigPayload, ack = noop) => {
    if (!requireAdmin(socket, ack)) return;
    state.config = applyConfig(state.config, payload);
    saveState();
    const estimate = estimateAvailable([state.config.centerLng, state.config.centerLat], state.config.radiusM, state.config.categories);
    broadcastLobby();
    ack({ ok: true, config: state.config, estimate });
  });

  socket.on("admin_preview_routes", (_payload = {}, ack = noop) => {
    if (!requireAdmin(socket, ack)) return;
    if (state.phase !== "lobby") return ack({ ok: false, error: "game_already_active" });
    preview = null;
    const { hiders } = startingPlayers(socket.data.playerId);
    const config = state.config;
    const result = planGameRoutes(config, Math.max(1, hiders.length));
    if ("error" in result) return ack({ ok: false, error: result.error });

    const previewId = hiders.length ? id("preview") : null;
    if (previewId) preview = { id: previewId, config: JSON.stringify(config), hiderIds: hiders.map(player => player.id), routes: result.routes };
    const routePreview: RoutePreview = {
      id: previewId,
      routes: result.routes.map(({ route, alternates }, index) => ({
        hiderName: config.sameRouteForAll ? null : hiders[index]?.name ?? null,
        stops: route.map((objective, stop) => ({
          objective,
          distanceM: Math.round(distanceMeters(route[stop - 1]?.coordinates ?? [config.centerLng, config.centerLat], objective.coordinates)),
          alternate: alternates[stop] ?? null
        }))
      }))
    };
    ack({ ok: true, preview: routePreview });
  });

  socket.on("admin_start_game", (payload: { previewId?: string } = {}, ack = noop) => {
    if (!requireAdmin(socket, ack)) return;
    if (state.phase !== "lobby") return ack({ ok: false, error: "game_already_active" });
    const { hiders, seekers, adminPlayer, adminFill } = startingPlayers(socket.data.playerId);
    if (!hiders.length || !seekers.length) return ack({ ok: false, error: "need_hider_and_seeker" });
    const connectedNonAdmins = Object.values(state.players).filter(p => p.role !== "ADMIN" && p.online);
    const notReady = connectedNonAdmins.some(p => !p.role || !p.ready);
    if (notReady) return ack({ ok: false, error: "not_all_ready" });
    const previewId = payload?.previewId;
    let routes: PlannedRoutes;
    if (previewId) {
      if (!preview || preview.id !== previewId || preview.config !== JSON.stringify(state.config) || preview.hiderIds.length !== hiders.length
        || !hiders.every((player, index) => player.id === preview?.hiderIds[index])) {
        return ack({ ok: false, error: "route_preview_stale" });
      }
      routes = preview.routes;
    } else {
      const result = planGameRoutes(state.config, hiders.length);
      if ("error" in result) return ack({ ok: false, error: result.error });
      routes = result.routes;
    }
    const gameHiders: GameState["hiders"] = Object.fromEntries(hiders.map((player, index) => {
      const { route, alternates } = routes[state.config.sameRouteForAll ? 0 : index];
      return [player.id, { playerId: player.id, name: player.name, route, objectiveIndex: 0, caughtAt: null, becameSeeker: false, proofs: [], alternates }];
    }));
    preview = null;
    const game: GameState = {
      id: id("game"),
      phase: "countdown",
      config: { ...state.config },
      startedAt: null,
      countdownStartedAt: Date.now(),
      endsAt: null,
      endedAt: null,
      endReason: null,
      hiders: gameHiders,
      seekerIds: seekers.map(p => p.id),
      allProofs: []
    };
    if (adminFill && adminPlayer) {
      adminPlayer.role = adminFill;
      adminPlayer.ready = true;
    }
    state.phase = "countdown";
    state.game = game;
    saveState();
    broadcastLobby();
    startCountdown();
    ack({ ok: true });
  });

  socket.on("hider_caught", (_payload = {}, ack = noop) => {
    const playerId = socket.data.playerId;
    const player = state.players[playerId];
    const game = state.game;
    const hider = game?.hiders[playerId];
    if (!player || !game || game.phase !== "active" || !hider) return ack({ ok: false, error: "not_active" });
    if (player.role !== "HIDE" || hider.caughtAt) return ack({ ok: false, error: "not_hider" });

    hider.caughtAt = Date.now();
    const becameSeeker = hider.route.length > 1;
    if (becameSeeker) {
      hider.becameSeeker = true;
      player.role = "SEEK";
      if (!game.seekerIds.includes(playerId)) game.seekerIds.push(playerId);
    }
    saveState();
    io.emit("player_caught", { playerId, name: player.name, becameSeeker });
    broadcastLobby();
    finishIfAllHidersDone(game);
    ack({ ok: true });
  });

  socket.on("admin_end_game", (_payload = {}, ack = noop) => {
    if (!requireAdmin(socket, ack)) return;
    const game = state.game;
    if (!game || game.phase === "ended") return ack({ ok: false, error: "no_active_game" });
    stopCountdown();
    finishGame("admin_ended");
    ack({ ok: true });
  });

  socket.on("admin_reset", (_payload = {}, ack = noop) => {
    if (!requireAdmin(socket, ack)) return;
    stopCountdown();
    state.phase = "lobby";
    state.game = null;
    cleanupProofPhotos();
    removeOfflinePlayers(true);
    for (const player of Object.values(state.players)) {
      player.role = player.sockets.some(id => io.sockets.sockets.get(id)?.data.isAdmin) ? "ADMIN" : null;
      player.ready = false;
    }
    saveState();
    io.emit("force_reset");
    broadcastLobby();
    ack({ ok: true });
  });

  socket.on("admin_remove_inactive", (_payload = {}, ack = noop) => {
    if (!requireAdmin(socket, ack)) return;
    const removed = removeOfflinePlayers();
    saveState();
    broadcastLobby();
    ack({ ok: true, removed });
  });

  socket.on("disconnect", () => {
    const player = state.players[socket.data.playerId];
    if (!player) return;
    player.sockets = player.sockets.filter(socketId => socketId !== socket.id);
    player.online = player.sockets.length > 0;
    saveState();
    broadcastLobby();
  });
});

type PlannedRoutes = Extract<ReturnType<typeof planRoutes>, { routes: unknown }>["routes"];

function planGameRoutes(config: GameConfig, hiderCount: number) {
  if (!loadedRegions().length) return { error: "no_poi_data_for_region" };
  return planRoutes(config, hiderCount);
}

function startingPlayers(adminId: string) {
  // Include players who picked a role before disconnecting so they can still resume.
  const players = Object.values(state.players);
  const hiders = players.filter(player => player.role === "HIDE");
  const seekers = players.filter(player => player.role === "SEEK");
  const adminPlayer = state.players[adminId];
  // The host can fill a missing role in a two-person round. Commit it only after validation.
  let adminFill: "HIDE" | "SEEK" | null = null;
  if (adminPlayer && !hiders.length && seekers.length) {
    adminFill = "HIDE";
    hiders.push(adminPlayer);
  } else if (adminPlayer && !seekers.length && hiders.length) {
    adminFill = "SEEK";
    seekers.push(adminPlayer);
  }
  return { hiders, seekers, adminPlayer, adminFill };
}

function applyConfig(current: GameConfig, payload: AdminConfigPayload): GameConfig {
  const centerLat = clampNumber(payload.centerLat, current.centerLat, -90, 90);
  const centerLng = clampNumber(payload.centerLng, current.centerLng, -180, 180);
  const radiusM = clampNumber(payload.radiusM, current.radiusM, 500, 5000);
  const minDistanceM = clampNumber(payload.minDistanceM, current.minDistanceM, 100, 2000);
  const maxDistanceM = Math.max(clampNumber(payload.maxDistanceM, current.maxDistanceM, 150, 3000), minDistanceM + 50);
  const totalMinutes = clampNumber(payload.totalMinutes, current.totalMinutes, 10, 120);
  // Filter first: a non-empty payload of only-invalid categories must fall back
  // to the current set, not store [] (which would make every route gen fail).
  const validCategories = (payload.categories ?? []).filter(c => (OBJECTIVE_CATEGORIES as string[]).includes(c));
  const categories = validCategories.length ? validCategories : current.categories;
  const objectiveCount = Math.round(clampNumber(payload.objectiveCount, current.objectiveCount, 3, 15));
  const sameRouteForAll = typeof payload.sameRouteForAll === "boolean" ? payload.sameRouteForAll : current.sameRouteForAll;
  const revealObjectivesTogether = typeof payload.revealObjectivesTogether === "boolean" ? payload.revealObjectivesTogether : current.revealObjectivesTogether ?? false;
  const seekerCompass = typeof payload.seekerCompass === "boolean" ? payload.seekerCompass : current.seekerCompass ?? false;
  return { centerLat, centerLng, radiusM, minDistanceM, maxDistanceM, totalMinutes, categories, objectiveCount, sameRouteForAll, revealObjectivesTogether, seekerCompass };
}

function startCountdown() {
  stopCountdown();
  let secondsRemaining = 3;
  io.emit("countdown_tick", { secondsRemaining });
  countdownInterval = setInterval(() => {
    secondsRemaining -= 1;
    if (secondsRemaining < 0) {
      stopCountdown();
      beginActive();
      return;
    }
    io.emit("countdown_tick", { secondsRemaining });
  }, 1000);
}

function stopCountdown() {
  if (countdownInterval) clearInterval(countdownInterval);
  countdownInterval = null;
}

function beginActive() {
  const game = state.game;
  if (!game) return;
  const startedAt = Date.now();
  game.phase = "active";
  game.startedAt = startedAt;
  game.endsAt = startedAt + game.config.totalMinutes * 60 * 1000;
  state.phase = "active";
  saveState();
  broadcastLobby();
  io.emit("game_started", { game: { id: game.id, config: game.config, startedAt, endsAt: game.endsAt } });
  gameTick();
}

function secondsRemainingFor(game: GameState): number {
  if (!game.endsAt) return 0;
  return Math.max(0, Math.round((game.endsAt - Date.now()) / 1000));
}

function hiderStatusPayload(hider: HiderRunState, secondsRemaining: number) {
  return {
    objectiveIndex: hider.objectiveIndex,
    objective: hider.route[hider.objectiveIndex] || null,
    alternateObjective: hider.alternates?.[hider.objectiveIndex] ?? null,
    totalObjectives: hider.route.length,
    secondsRemaining,
    allDone: hider.objectiveIndex >= hider.route.length,
    caughtAt: hider.caughtAt,
    startedAt: state.game?.startedAt ?? null
  };
}

function gameTick() {
  const game = state.game;
  if (!game || game.phase !== "active") return;
  const secondsRemaining = secondsRemainingFor(game);
  if (secondsRemaining <= 0) {
    finishGame("time_up");
    return;
  }
  for (const player of Object.values(state.players)) {
    if (player.role === "HIDE") {
      const hider = game.hiders[player.id];
      if (!hider || hider.caughtAt) continue;
      const payload = hiderStatusPayload(hider, secondsRemaining);
      for (const socketId of player.sockets) io.to(socketId).emit("hider_status", payload);
    }
  }
  const seekerPayload = seekerStatusPayload(game, secondsRemaining);
  for (const player of Object.values(state.players)) {
    if (player.role === "SEEK" || player.role === "ADMIN") {
      for (const socketId of player.sockets) io.to(socketId).emit("seeker_status", seekerPayload);
    }
  }
}

function finishGame(endReason: "caught" | "time_up" | "admin_ended" | "objectives_complete") {
  const game = state.game;
  if (!game || game.phase === "ended") return;
  game.phase = "ended";
  game.endedAt = Date.now();
  game.endReason = endReason;
  state.phase = "ended";
  cleanupProofPhotos();
  saveState();
  broadcastLobby();
  io.emit("game_over", gameOverPayload(game, endReason));
}

function finishIfAllHidersDone(game: GameState) {
  const hiders = Object.values(game.hiders);
  if (hiders.every(h => h.caughtAt)) finishGame("caught");
  else if (hiders.every(h => h.caughtAt || h.objectiveIndex >= h.route.length)) finishGame("objectives_complete");
}

function gameOverPayload(game: GameState, endReason: NonNullable<GameState["endReason"]>) {
  const stats = {
    hiders: Object.values(game.hiders).map(h => ({ playerId: h.playerId, name: h.name, objectivesCompleted: h.objectiveIndex, totalObjectives: h.route.length, caughtAt: h.caughtAt })),
    totalObjectives: game.config.objectiveCount,
    elapsedSeconds: Math.max(0, Math.round(((game.endedAt || Date.now()) - (game.startedAt || game.endedAt || Date.now())) / 1000))
  };
  const gallery = game.allProofs.map(({ photoUrl, ...proof }) => proof);
  return { endReason, stats, gallery };
}

function cleanupProofPhotos() {
  const activeGameId = state.game?.phase === "active" ? state.game.id : null;
  try {
    for (const entry of fs.readdirSync(UPLOAD_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === activeGameId) continue;
      if (entry.name !== "pending" && !/^game_[a-z0-9]+_[a-z0-9]+$/.test(entry.name)) continue;
      try {
        fs.rmSync(path.join(UPLOAD_DIR, entry.name), { recursive: true, force: true });
      } catch (err) {
        console.warn("[proofs] could not remove finished round uploads", err);
      }
    }
  } catch (err) {
    console.warn("[proofs] could not scan upload directory", err);
  }
}

function lobbyPayload() {
  return {
    phase: state.phase,
    roster: roster(),
    config: state.config,
    estimate: estimateAvailable([state.config.centerLng, state.config.centerLat], state.config.radiusM, state.config.categories)
  };
}

function broadcastLobby() {
  io.emit("lobby_update", lobbyPayload());
}

function roster(): PlayerPublic[] {
  return Object.values(state.players).map(player => ({
    id: player.id,
    name: player.name,
    role: player.role,
    ready: player.ready,
    online: player.online,
    joinedAt: player.joinedAt,
    inGame: playerHasLiveTerminal(player)
  }));
}

// Whether claiming/resuming this player would yield a terminal that actually renders: gameTick
// only delivers hider_status to uncaught hiders present in game.hiders, and seeker_status to any
// SEEK-role player. A HIDE-role roster entry that isn't part of the running game (or was caught)
// has no live terminal, and offering one would be a dead click.
function playerHasLiveTerminal(player: PlayerInternal): boolean {
  const game = state.game;
  if (!game || game.phase !== "active") return false;
  if (player.role === "SEEK") return true;
  if (player.role !== "HIDE") return false;
  const hider = game.hiders[player.id];
  return !!hider && !hider.caughtAt;
}

function isMatchParticipant(playerId: string) {
  const game = state.game;
  return !!game && game.phase !== "ended" && (!!game.hiders[playerId] || game.seekerIds.includes(playerId));
}

function removeOfflinePlayers(includeAdmins = false) {
  let removed = 0;
  for (const player of Object.values(state.players)) {
    if (isMatchParticipant(player.id) || (player.role === "ADMIN" && !includeAdmins)) continue;
    const liveSockets = player.sockets.filter(socketId => io.sockets.sockets.has(socketId));
    if (liveSockets.length > 0) continue;
    delete state.players[player.id];
    removed++;
  }
  return removed;
}

function stalePlayerTick() {
  let changed = false;
  for (const player of Object.values(state.players)) {
    const liveSockets = player.sockets.filter(socketId => io.sockets.sockets.has(socketId));
    if (liveSockets.length !== player.sockets.length) {
      player.sockets = liveSockets;
      changed = true;
    }
    const online = player.sockets.length > 0;
    if (player.online !== online) {
      player.online = online;
      changed = true;
    }
  }
  if (changed) {
    saveState();
    broadcastLobby();
  }
}

function saveState() {
  store.save(state);
}

function requireAdmin(socket: { data: { isAdmin?: boolean } }, ack: (value: unknown) => void) {
  if (socket.data.isAdmin) return true;
  ack({ ok: false, error: "admin_required" });
  return false;
}

function cleanName(name: string) {
  return String(name || "Player").trim().slice(0, 18) || "Player";
}

function id(prefix: string) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function noop(_value?: unknown) {
  return undefined;
}

function normalizeBasePath(value: string) {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "/") return "";
  return `/${trimmed.replace(/^\/+|\/+$/g, "")}`;
}

function boot() {
  loadRegions();
  for (const player of Object.values(state.players)) {
    player.sockets = [];
    player.online = false;
  }
  saveState();

  if (fs.existsSync(CLIENT_DIST)) {
    app.use(express.static(CLIENT_DIST));
    app.get("*", (_req, res) => res.sendFile(path.join(CLIENT_DIST, "index.html")));
  } else {
    app.get("*", (_req, res) => {
      res.status(503).send("Client build missing. Run npm run build, or use npm run client:dev during development.");
    });
  }

  // A restart mid-countdown would otherwise leave the persisted phase stuck on
  // "countdown" forever — beginActive() is only reached from the countdown timer.
  if (state.phase === "countdown") {
    if (state.game) startCountdown();
    else {
      state.phase = "lobby";
      saveState();
    }
  }

  setInterval(gameTick, 1000);
  setInterval(stalePlayerTick, PLAYER_STALE_SWEEP_MS);
  // A failed deletion (for example, a file still open during upload) is retried.
  setInterval(cleanupProofPhotos, PLAYER_STALE_SWEEP_MS);
  gameTick();
  cleanupProofPhotos();

  server.listen(PORT, () => {
    console.log(`[hide-and-seek] listening on http://localhost:${PORT}`);
  });
}

boot();
