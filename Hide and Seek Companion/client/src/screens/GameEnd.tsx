import type { GameOverPayload } from "@shared/types";
import { formatTime } from "../format";

export function GameEnd({ endReason, stats, gallery, message, isAdmin, onPlayAgain, onOpenAdmin, onBackToLobby }: {
  endReason: GameOverPayload["endReason"];
  stats: GameOverPayload["stats"];
  gallery: GameOverPayload["gallery"];
  message: string;
  isAdmin: boolean;
  onPlayAgain: () => void;
  onOpenAdmin: () => void;
  onBackToLobby: () => void;
}) {
  const headline = endReason === "caught" ? "CAUGHT!"
    : endReason === "time_up" ? "TIME'S UP"
      : endReason === "objectives_complete" ? "OBJECTIVES COMPLETE"
        : "GAME ENDED";
  const sub = endReason === "caught"
    ? "One or more hiders were caught before the clock ran out."
    : endReason === "time_up"
      ? "The hiders survived the full game without being caught."
      : endReason === "objectives_complete"
        ? "Every remaining hider completed their objectives."
        : "The admin ended the game early.";

  return <div className="app">
    <div className="glow" />
    <div className="screen center-wrap">
      <div className={`end-headline ${endReason === "caught" ? "caught" : "timeup"}`}>{headline}</div>
      <div className="end-sub">{sub}</div>
      {message && <div className="notice">{message}</div>}
      <div className="end-stats">
        <div className="stat"><div className="stat-value mono">{formatTime(stats.elapsedSeconds)}</div><div className="stat-label">Time Elapsed</div></div>
        <div className="stat"><div className="stat-value mono">{stats.totalObjectives}</div><div className="stat-label">Total Objectives</div></div>
      </div>
      <div className="roster">
        <div className="roster-title">Hiders</div>
        {stats.hiders.map(h => <div className="roster-row" key={h.playerId}>
          <div className="roster-name">{h.name}</div>
          <div className="mono">{h.objectivesCompleted}/{stats.totalObjectives}</div>
          <div className={`ready-dot ${h.caughtAt ? "on" : ""}`} />
        </div>)}
      </div>
      {gallery.length > 0 && <div className="roster">
        <div className="roster-title">Completed Objectives</div>
        {gallery.map(proof => <div className="roster-row" key={proof.id}>
          <div className="roster-name">{proof.objective.name}</div>
          <div className="route-cat">{proof.hiderName}</div>
        </div>)}
      </div>}
      <div className="footer-btns">
        <button className="btn btn-ghost" onClick={onBackToLobby}>Lobby</button>
        <button className="btn btn-ghost" onClick={onOpenAdmin}>Admin</button>
        {isAdmin && <button className="btn btn-primary" onClick={onPlayAgain}>Reboot Game</button>}
      </div>
    </div>
  </div>;
}
