import { useState } from "react";
import type { LngLat, SeekerStatusPayload } from "@shared/types";
import { POI_CATEGORY_LABELS } from "@shared/types";
import { GameMap } from "../components/GameMap";
import { LocationPanel } from "../components/LocationPanel";
import { formatTime, googleMapsUrl, hiderColor, stageObjectiveStatus } from "../format";
import type { StageObjectiveStatus } from "../format";

export function SeekerTerminal({ name, status, message, isAdmin, onEndGame, onOpenAdmin, onBackToLobby }: { name: string; status: SeekerStatusPayload; message: string; isAdmin: boolean; onEndGame: () => void; onOpenAdmin: () => void; onBackToLobby: () => void }) {
  const [focusOn, setFocusOn] = useState<LngLat | null>(null);
  const [myLocation, setMyLocation] = useState<LngLat | null>(null);

  const statusLabel = (s: StageObjectiveStatus) =>
    s === "completed" ? "Completed" : s === "in_progress" ? "In Progress" : s === "skipped" ? "Skipped" : "Upcoming";

  return <div className="app">
    <div className="screen">
      <div className="terminal-header">
        <button className="btn btn-ghost" onClick={onBackToLobby}>Lobby</button>
        <div className="terminal-name">{name}</div>
        <div className="role-pill seek">SEEKER</div>
        <div className="progress-pill mono">{status.routes.length} hider{status.routes.length === 1 ? "" : "s"} in play</div>
        <div className="timer mono">{formatTime(status.secondsRemaining)}</div>
        {isAdmin && <button className="btn btn-ghost" onClick={onOpenAdmin}>Admin</button>}
        {isAdmin && <button className="btn btn-ghost" onClick={onEndGame}>End Game</button>}
      </div>
      {message && <div className="notice">{message}</div>}
      <LocationPanel onLocationChange={setMyLocation} />
      <div className="seeker-grid">
        <GameMap mode="seeker" hidersRoutes={status.routes} focusOn={focusOn} myLocation={myLocation} />
        <div className="route-list">
          {status.routes.map(hiderRoute => <div className="hider-route-group" key={hiderRoute.hiderId}>
            <div className="hider-route-title mono">
              <span className="hider-dot" style={{ background: hiderColor(hiderRoute.hiderId) }} />
              {hiderRoute.hiderName}
            </div>
            {hiderRoute.route.map((o, i) => {
              const progress = hiderRoute.progress[i];
              // The stage's alternate (once unlocked) is listed right under its route objective.
              const stageObjectives = progress?.alternate ? [o, progress.alternate] : [o];
              return stageObjectives.map((stageObjective, k) => {
                const status = stageObjectiveStatus(progress, stageObjective.id);
                const proved = progress?.completedObjectiveId ? progress.completedObjectiveId === stageObjective.id : status === "completed";
                return <div key={stageObjective.id} className={`route-row ${status}${k ? " alt" : ""}`} onClick={() => setFocusOn(stageObjective.coordinates)}>
                  <div className="route-num mono">{k ? "or" : i + 1}</div>
                  <div className="route-info">
                    <div className="route-name">{stageObjective.name}</div>
                    <div className="route-cat">{k ? "Alternate · " : ""}{POI_CATEGORY_LABELS[stageObjective.category]}</div>
                  </div>
                  <div className="route-time mono">{proved && progress?.completedAt != null ? formatTime(progress.completedAt) : ""}</div>
                  <div className={`status-pill ${status}`}>{statusLabel(status)}</div>
                  <a className="route-map-link" href={googleMapsUrl(stageObjective.coordinates)} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}>Maps</a>
                </div>;
              });
            })}
          </div>)}
        </div>
      </div>
    </div>
  </div>;
}
