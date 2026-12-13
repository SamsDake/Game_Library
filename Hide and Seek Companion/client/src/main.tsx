import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { io, Socket } from "socket.io-client";
import "./styles.css";
import { apiUrl, socketIoPath, socketServerUrl } from "./api";
import type {
  AlternateUnlockedPayload,
  CountdownTickPayload,
  GameConfig,
  GameOverPayload,
  GamePhase,
  GameStartedPayload,
  HiderStatusPayload,
  JoinGamePayload,
  LobbyUpdatePayload,
  PlayerCaughtPayload,
  PlayerPublic,
  ProofAcceptedPayload,
  ProofRecord,
  Role,
  RoutePreview,
  SeekerStatusPayload
} from "@shared/types";
import { Lobby } from "./screens/Lobby";
import { AdminLock } from "./screens/AdminLock";
import { AdminPanel } from "./screens/AdminPanel";
import { Countdown } from "./screens/Countdown";
import { HiderTerminal } from "./screens/HiderTerminal";
import { SeekerTerminal } from "./screens/SeekerTerminal";
import { GameEnd } from "./screens/GameEnd";

type Screen = "lobby" | "admin-lock" | "admin-panel" | "countdown" | "hider" | "seeker" | "end";

const socket: Socket = io(socketServerUrl(), { path: socketIoPath() });

function App() {
  const [screen, setScreen] = useState<Screen>("lobby");
  const [name, setName] = useState(localStorage.getItem("hs_name") || "");
  const [playerId, setPlayerId] = useState(localStorage.getItem("hs_player_id") || "");
  const [playerSecret, setPlayerSecret] = useState(localStorage.getItem("hs_player_secret") || "");
  const [myRole, setMyRole] = useState<Role | null>(null);
  const [amAdmin, setAmAdmin] = useState(false);
  const [myReady, setMyReady] = useState(false);
  const [gameInProgress, setGameInProgress] = useState(false);
  const [phase, setPhase] = useState<GamePhase>("lobby");
  const [roster, setRoster] = useState<PlayerPublic[]>([]);
  const [config, setConfig] = useState<GameConfig | null>(null);
  const [estimate, setEstimate] = useState(0);
  const [message, setMessage] = useState("");
  const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);
  const [hiderStatus, setHiderStatus] = useState<HiderStatusPayload | null>(null);
  const [seekerStatus, setSeekerStatus] = useState<SeekerStatusPayload | null>(null);
  const [gameOverPayload, setGameOverPayload] = useState<GameOverPayload | null>(null);
  const [adminReturnScreen, setAdminReturnScreen] = useState<Screen>("lobby");
  // Gated on "active" specifically (not just gameInProgress, which also covers "countdown"/"ended")
  // because that's the only phase gameTick actually delivers hider_status/seeker_status in — opening
  // a terminal during any other phase would be a dead click that never renders.
  const gameActive = phase === "active";
  const canResume = gameActive && ((myRole === "HIDE" && !!hiderStatus) || (myRole === "SEEK" && !!seekerStatus));

  const identityRef = useRef({ playerId, playerSecret });
  useEffect(() => { identityRef.current = { playerId, playerSecret }; }, [playerId, playerSecret]);
  const roleRef = useRef<Role | null>(myRole);
  useEffect(() => { roleRef.current = myRole; }, [myRole]);
  const hiderStatusRef = useRef<HiderStatusPayload | null>(null);
  useEffect(() => { hiderStatusRef.current = hiderStatus; }, [hiderStatus]);
  const gameStartedAtRef = useRef<number | null>(null);
  // Kept for silent re-auth after a socket reconnect (admin status is per-connection server-side).
  const adminPinRef = useRef<string | null>(null);
  const myProofsRef = useRef<ProofRecord[]>([]);
  const connectedOnceRef = useRef(false);
  // lobby_update now also broadcasts mid-game (so the roster stays live for anyone browsing the
  // Lobby), which would otherwise re-trigger the auto-restore below on every unrelated roster
  // change and yank the player back into their terminal. Only run it once per connection.
  const autoRestorePendingRef = useRef(true);

  useEffect(() => {
    const onLobbyUpdate = (payload: LobbyUpdatePayload) => {
      setRoster(payload.roster);
      setConfig(payload.config);
      setEstimate(payload.estimate);
      setGameInProgress(payload.phase !== "lobby");
      setPhase(payload.phase);
      const me = payload.roster.find(p => p.id === identityRef.current.playerId);
      if (me) {
        roleRef.current = me.role;
        setMyRole(me.role);
        setMyReady(me.ready);
        if (me.role) localStorage.setItem("hs_role", me.role);
        else localStorage.removeItem("hs_role");
      }
      // Restores the right terminal after a page refresh mid-game — this event fires immediately
      // on every new socket connection (including a fresh page load), before join_game even resolves,
      // so `me` may still be unresolved on that first event. Keep waiting until it resolves instead
      // of spending the one-shot on an event where our own identity isn't known yet.
      if (autoRestorePendingRef.current && me) {
        autoRestorePendingRef.current = false;
        if (me.role === "HIDE" || me.role === "SEEK") {
          if (payload.phase === "countdown") setScreen("countdown");
          else if (payload.phase === "active") setScreen(me.role === "HIDE" ? "hider" : "seeker");
        }
      }
    };
    const onCountdownTick = (payload: CountdownTickPayload) => {
      setCountdownSeconds(payload.secondsRemaining);
      // Roleless spectators stay where they are — the countdown/terminal screens
      // never receive status events for them.
      if (roleRef.current) setScreen("countdown");
    };
    const onGameStarted = (payload: GameStartedPayload) => {
      gameStartedAtRef.current = payload.game.startedAt;
      myProofsRef.current = [];
      setGameOverPayload(null);
      if (roleRef.current) setScreen(roleRef.current === "HIDE" ? "hider" : "seeker");
    };
    const onHiderStatus = (payload: HiderStatusPayload) => {
      // Status events carry startedAt so a client that joined/refreshed mid-game
      // (and never saw game_started) can still compute elapsed time.
      if (payload.startedAt) gameStartedAtRef.current = payload.startedAt;
      setHiderStatus(payload);
    };
    const onSeekerStatus = (payload: SeekerStatusPayload) => {
      if (payload.startedAt) gameStartedAtRef.current = payload.startedAt;
      setSeekerStatus(payload);
    };
    const onProofAccepted = (payload: ProofAcceptedPayload) => {
      if (payload.hiderId === identityRef.current.playerId) myProofsRef.current = [...myProofsRef.current, payload.proof];
    };
    const onAlternateUnlocked = (payload: AlternateUnlockedPayload) => {
      if (roleRef.current === "HIDE") return;
      setMessage(`${payload.hiderName} unlocked an alternate for objective ${payload.objectiveIndex + 1}: ${payload.objective.name}`);
    };
    const onPlayerCaught = (payload: PlayerCaughtPayload) => {
      if (payload.playerId !== identityRef.current.playerId) return;
      if (payload.becameSeeker) {
        roleRef.current = "SEEK";
        setMyRole("SEEK");
        localStorage.setItem("hs_role", "SEEK");
        setHiderStatus(null);
        setMessage("You were caught! You're now a Seeker.");
        setScreen("seeker");
        return;
      }
      const status = hiderStatusRef.current;
      const elapsedSeconds = gameStartedAtRef.current ? Math.round((Date.now() - gameStartedAtRef.current) / 1000) : 0;
      setGameOverPayload({
        endReason: "caught",
        stats: {
          hiders: [{ playerId: payload.playerId, name: payload.name, objectivesCompleted: status?.objectiveIndex ?? 0, totalObjectives: status?.totalObjectives ?? 0, caughtAt: Date.now() }],
          totalObjectives: status?.totalObjectives ?? 0,
          elapsedSeconds
        },
        gallery: myProofsRef.current
      });
      setScreen("end");
    };
    const onGameOver = (payload: GameOverPayload) => {
      setGameOverPayload(payload);
      setScreen("end");
    };
    const onForceReset = () => {
      setGameOverPayload(null);
      setHiderStatus(null);
      setSeekerStatus(null);
      setCountdownSeconds(null);
      setScreen(adminPinRef.current ? "admin-panel" : "lobby");
    };
    const onConnect = () => {
      autoRestorePendingRef.current = true;
      const { playerId: pid, playerSecret: secret } = identityRef.current;
      if (connectedOnceRef.current && pid && secret && !adminPinRef.current) {
        socket.emit("join_game", { name: localStorage.getItem("hs_name") || "Player", role: roleRef.current, playerId: pid, playerSecret: secret });
      } else if (connectedOnceRef.current && adminPinRef.current) {
        // socket.data.isAdmin is per-connection on the server, so without a
        // silent re-auth every admin action after a reconnect fails admin_required.
        socket.emit("join_game", {
          name: localStorage.getItem("hs_name") || "Admin",
          role: "ADMIN",
          adminPin: adminPinRef.current,
          playerId: pid || null,
          playerSecret: secret || null
        });
      }
      connectedOnceRef.current = true;
    };
    socket.on("lobby_update", onLobbyUpdate);
    socket.on("countdown_tick", onCountdownTick);
    socket.on("game_started", onGameStarted);
    socket.on("hider_status", onHiderStatus);
    socket.on("seeker_status", onSeekerStatus);
    socket.on("proof_accepted", onProofAccepted);
    socket.on("player_caught", onPlayerCaught);
    socket.on("alternate_unlocked", onAlternateUnlocked);
    socket.on("game_over", onGameOver);
    socket.on("force_reset", onForceReset);
    if (socket.connected) connectedOnceRef.current = true;
    socket.on("connect", onConnect);
    return () => {
      socket.off("lobby_update", onLobbyUpdate);
      socket.off("countdown_tick", onCountdownTick);
      socket.off("game_started", onGameStarted);
      socket.off("hider_status", onHiderStatus);
      socket.off("seeker_status", onSeekerStatus);
      socket.off("proof_accepted", onProofAccepted);
      socket.off("player_caught", onPlayerCaught);
      socket.off("alternate_unlocked", onAlternateUnlocked);
      socket.off("game_over", onGameOver);
      socket.off("force_reset", onForceReset);
      socket.off("connect", onConnect);
    };
  }, []);

  useEffect(() => {
    const storedRole = localStorage.getItem("hs_role") as Role | null;
    join({ name: name || "Player", role: storedRole === "ADMIN" ? null : storedRole, playerId, playerSecret });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function join(payload: Partial<JoinGamePayload>) {
    socket.emit("join_game", {
      name: payload.name || name || "Player",
      role: payload.role ?? null,
      adminPin: payload.adminPin,
      playerId: payload.playerId || null,
      playerSecret: payload.playerSecret || null
    }, (ack: { ok: boolean; error?: string; playerId?: string; playerSecret?: string; role?: Role | null; isAdmin?: boolean }) => {
      if (!ack.ok || !ack.playerId || !ack.playerSecret) {
        setMessage(`Join failed: ${ack.error || "unknown"}`);
        return;
      }
      identityRef.current = { playerId: ack.playerId, playerSecret: ack.playerSecret };
      roleRef.current = ack.role ?? null;
      setPlayerId(ack.playerId);
      setPlayerSecret(ack.playerSecret);
      setMyRole(ack.role ?? null);
      localStorage.setItem("hs_player_id", ack.playerId);
      localStorage.setItem("hs_player_secret", ack.playerSecret);
      localStorage.setItem("hs_name", payload.name || name || "Player");
      if (ack.role) localStorage.setItem("hs_role", ack.role); else localStorage.removeItem("hs_role");
      setAmAdmin(!!ack.isAdmin);
      if (ack.isAdmin && payload.adminPin) {
        adminPinRef.current = payload.adminPin;
        setMessage("");
        setScreen("admin-panel");
      }
    });
  }

  function onNameChange(next: string) {
    setName(next);
    // An admin re-asserting "ADMIN" without the PIN is rejected; the server keeps this
    // connection's admin rights when the role is left empty.
    join({ name: next, role: myRole === "ADMIN" ? null : myRole, playerId, playerSecret });
  }

  function selectRole(role: "HIDE" | "SEEK") {
    socket.emit("select_role", { role }, (ack: { ok: boolean; error?: string }) => {
      if (!ack.ok) setMessage(`Could not select role: ${ack.error || "unknown"}`);
      else { setMyRole(role); setMyReady(false); }
    });
  }

  function toggleReady() {
    const next = !myReady;
    socket.emit("set_ready", { ready: next }, (ack: { ok: boolean; error?: string }) => {
      if (!ack.ok) setMessage(`Could not update ready state: ${ack.error || "unknown"}`);
      else setMyReady(next);
    });
  }

  function resumeGame() {
    setScreen(myRole === "HIDE" ? "hider" : "seeker");
  }

  function claimPlayer(targetPlayerId: string) {
    // timeout() makes the callback fire with err if the server never acks (e.g. an outdated
    // server without this handler) — otherwise the tap fails silently and looks like a dead click.
    socket.timeout(8000).emit("claim_player", { playerId: targetPlayerId }, (err: Error | null, ack: { ok: boolean; error?: string; playerId?: string; playerSecret?: string; role?: Role | null; name?: string; hiderStatus?: HiderStatusPayload; seekerStatus?: SeekerStatusPayload }) => {
      if (err) {
        setMessage("Could not open that player's terminal: the server did not respond.");
        return;
      }
      if (!ack.ok || !ack.playerId || !ack.playerSecret) {
        setMessage(`Could not open that player's terminal: ${claimErrorText(ack.error || "unknown")}`);
        return;
      }
      adminPinRef.current = null;
      setAmAdmin(false);
      setPlayerId(ack.playerId);
      setPlayerSecret(ack.playerSecret);
      setMyRole(ack.role ?? null);
      if (ack.name) { setName(ack.name); localStorage.setItem("hs_name", ack.name); }
      localStorage.setItem("hs_player_id", ack.playerId);
      localStorage.setItem("hs_player_secret", ack.playerSecret);
      if (ack.role) localStorage.setItem("hs_role", ack.role); else localStorage.removeItem("hs_role");
      // The ack carries the terminal's current state, so the switch renders immediately — without
      // this, the terminal's render guard fails until the next server tick and the click looks dead.
      if (ack.role === "HIDE" && ack.hiderStatus) {
        setHiderStatus(ack.hiderStatus);
        setSeekerStatus(null);
        setScreen("hider");
      } else if (ack.role === "SEEK" && ack.seekerStatus) {
        setSeekerStatus(ack.seekerStatus);
        setHiderStatus(null);
        setScreen("seeker");
      }
    });
  }

  function backToLobby() {
    setScreen("lobby");
  }

  function updateConfig(partial: Partial<GameConfig>) {
    socket.emit("admin_update_config", partial, (ack: { ok: boolean; error?: string; config?: GameConfig; estimate?: number }) => {
      if (!ack.ok) { setMessage(`Config update failed: ${ack.error || "unknown"}`); return; }
      if (ack.config) setConfig(ack.config);
      if (ack.estimate != null) setEstimate(ack.estimate);
    });
  }

  function previewRoutes(): Promise<RoutePreview> {
    setMessage("");
    return new Promise((resolve, reject) => {
      socket.timeout(8000).emit("admin_preview_routes", {}, (err: Error | null, ack?: { ok: boolean; error?: string; preview?: RoutePreview }) => {
        if (err) reject(new Error("The server did not respond."));
        else if (!ack?.ok || !ack.preview) reject(new Error(startErrorText(ack?.error || "unknown")));
        else resolve(ack.preview);
      });
    });
  }

  function startGame(previewId?: string) {
    socket.timeout(8000).emit("admin_start_game", { previewId }, (err: Error | null, ack?: { ok: boolean; error?: string }) => {
      if (err || !ack?.ok) setMessage(`Could not start game: ${err ? "the server did not respond" : startErrorText(ack?.error || "unknown")}`);
      else setMessage("");
    });
  }

  async function submitProof(objectiveIndex: number, objectiveId: string, photo: File): Promise<{ ok: boolean; error?: string }> {
    const form = new FormData();
    form.append("playerId", playerId);
    form.append("playerSecret", playerSecret);
    form.append("objectiveIndex", String(objectiveIndex));
    form.append("objectiveId", objectiveId);
    form.append("photo", photo);
    try {
      const response = await fetch(apiUrl("/api/proofs"), { method: "POST", body: form });
      const json = await response.json().catch(() => ({}));
      if (!response.ok || !json.ok) {
        setMessage(`Proof failed: ${proofErrorText(json.error || String(response.status))}`);
        return { ok: false, error: json.error };
      }
      return { ok: true };
    } catch {
      setMessage("Proof failed: network error");
      return { ok: false, error: "network_error" };
    }
  }

  function confirmCaught() {
    socket.emit("hider_caught", {}, (ack: { ok: boolean; error?: string }) => {
      if (!ack.ok) setMessage(`Could not confirm caught: ${ack.error || "unknown"}`);
    });
  }

  function submitAdminPin(pin: string) {
    join({ name: name || "Admin", role: "ADMIN", adminPin: pin, playerId, playerSecret });
  }

  function playAgain() {
    socket.timeout(8000).emit("admin_reset", {}, (err: Error | null, ack: { ok: boolean; error?: string }) => {
      if (err || !ack?.ok) setMessage(`Reset failed: ${err ? "no response from the server" : ack?.error || "unknown"}`);
      else setMessage("");
    });
  }

  function openAdminPanel() {
    setMessage("");
    setAdminReturnScreen(screen);
    setScreen(amAdmin ? "admin-panel" : "admin-lock");
  }

  function endGame() {
    socket.emit("admin_end_game", {}, (ack: { ok: boolean; error?: string }) => {
      if (!ack.ok) setMessage(`Could not end game: ${ack.error || "unknown"}`);
    });
  }

  function removeInactive() {
    socket.emit("admin_remove_inactive", {}, (ack: { ok: boolean; error?: string; removed?: number }) => {
      if (!ack.ok) setMessage(`Could not remove inactive players: ${ack.error || "unknown"}`);
      else setMessage(ack.removed ? `Removed ${ack.removed} inactive player${ack.removed === 1 ? "" : "s"}.` : "No inactive players to remove.");
    });
  }

  if (screen === "admin-lock") return <AdminLock message={message} onSubmit={submitAdminPin} onBack={() => setScreen(adminReturnScreen)} />;
  if (screen === "admin-panel" && config) return <AdminPanel config={config} estimate={estimate} roster={roster} message={message} phase={phase} onUpdateConfig={updateConfig} onPreviewRoutes={previewRoutes} onStartGame={startGame} onBack={() => setScreen(adminReturnScreen)} onResetAll={playAgain} onRemoveInactive={removeInactive} />;
  if (screen === "countdown") return <Countdown secondsRemaining={countdownSeconds} />;
  if (screen === "hider" && hiderStatus) return <HiderTerminal name={name} status={hiderStatus} message={message} isAdmin={amAdmin} onSubmitProof={submitProof} onCaught={confirmCaught} onEndGame={endGame} onOpenAdmin={openAdminPanel} onBackToLobby={backToLobby} />;
  if (screen === "seeker" && seekerStatus) return <SeekerTerminal name={name} status={seekerStatus} message={message} isAdmin={amAdmin} onEndGame={endGame} onOpenAdmin={openAdminPanel} onBackToLobby={backToLobby} />;
  // Terminal opened but its first status event hasn't arrived yet (e.g. a hider
  // just became a seeker) — show a brief holding screen instead of the Lobby.
  if (screen === "hider" || screen === "seeker") return <div className="app">
    <div className="glow" />
    <div className="screen center-wrap"><div className="mono">Opening terminal…</div></div>
  </div>;
  if (screen === "end" && gameOverPayload) return <GameEnd endReason={gameOverPayload.endReason} stats={gameOverPayload.stats} gallery={gameOverPayload.gallery} message={message} isAdmin={amAdmin} onPlayAgain={playAgain} onOpenAdmin={openAdminPanel} onBackToLobby={backToLobby} />;
  return <Lobby
    name={name}
    onNameChange={onNameChange}
    roster={roster}
    myPlayerId={playerId}
    myRole={myRole}
    myReady={myReady}
    isAdmin={amAdmin}
    gameInProgress={gameInProgress}
    gameActive={gameActive}
    gameEnded={phase === "ended"}
    canResume={canResume}
    message={message}
    onSelectRole={selectRole}
    onToggleReady={toggleReady}
    onStartGame={() => startGame()}
    onOpenAdmin={openAdminPanel}
    onResumeGame={resumeGame}
    onClaimPlayer={claimPlayer}
  />;
}

function startErrorText(error: string) {
  const labels: Record<string, string> = {
    need_hider_and_seeker: "need at least one HIDE and one SEEK player",
    not_all_ready: "every connected player must pick a role and ready up",
    no_poi_data_for_region: "no preloaded map data for this location (only United Kingdom and France are preloaded)",
    not_enough_objectives: "not enough real places nearby for the requested objective count",
    route_generation_failed: "could not fit the objective count within the spacing limits — loosen spacing, widen the radius, or add categories",
    route_preview_stale: "the route preview expired. Preview the routes again before starting",
    admin_required: "admin access required"
  };
  return labels[error] || error;
}

function claimErrorText(error: string) {
  const labels: Record<string, string> = {
    game_not_active: "no game is currently running",
    player_not_found: "that player no longer exists",
    no_terminal: "their run has already ended"
  };
  return labels[error] || error;
}

function proofErrorText(error: string) {
  const labels: Record<string, string> = {
    invalid_photo_type: "photo must be a JPG, PNG, WebP, HEIC, or HEIF image",
    photo_too_large: "photo is too large (max 50MB)",
    objective_changed: "objective changed; reload and try again",
    hider_caught: "your run has already ended"
  };
  return labels[error] || error;
}

createRoot(document.getElementById("root")!).render(<App />);
