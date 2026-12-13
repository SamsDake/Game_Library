import { useEffect, useState } from "react";
import type { LngLat, SeekerStatusPayload } from "@shared/types";
import { POI_CATEGORY_LABELS } from "@shared/types";
import { GameMap } from "../components/GameMap";
import { LocationPanel } from "../components/LocationPanel";
import { formatTime, googleMapsUrl, hiderColor, stageObjectiveStatus } from "../format";
import type { StageObjectiveStatus } from "../format";

export function SeekerTerminal({ name, status, message, isAdmin, onEndGame, onOpenAdmin, onBackToLobby }: { name: string; status: SeekerStatusPayload; message: string; isAdmin: boolean; onEndGame: () => void; onOpenAdmin: () => void; onBackToLobby: () => void }) {
  const [focusOn, setFocusOn] = useState<LngLat | null>(null);
  const [myLocation, setMyLocation] = useState<LngLat | null>(null);
  const [followedId, setFollowedId] = useState("");
  const followed = status.routes.find(route => route.hiderId === followedId);
  const currentIndex = followed?.progress.findIndex(stage => stage.status === "in_progress") ?? -1;
  const latestIndex = currentIndex >= 0 ? currentIndex : (followed?.route.length ?? 0) - 1;
  const latestStage = followed?.progress[latestIndex];
  const latestObjective = latestStage?.alternate && latestStage.completedObjectiveId === latestStage.alternate.id
    ? latestStage.alternate : followed?.route[latestIndex];
  const clueTime = currentIndex === 0 ? 0 : currentIndex > 0
    ? followed?.progress[currentIndex - 1]?.completedAt : latestStage?.completedAt;
  const displayedRoutes = followed ? [followed, ...status.routes.filter(route => route !== followed)] : status.routes;

  useEffect(() => {
    if (followedId && !followed) {
      setFollowedId("");
      setFocusOn(null);
    }
  }, [followedId, followed]);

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
      {status.seekerCompass && <div className="map-hint">Arrows on current objective pins point toward the hidden next stop.</div>}
      {status.routes.length > 0 && <div className="seeker-follow">
        <label htmlFor="follow-hider">Follow hider</label>
        <select id="follow-hider" value={followed?.hiderId ?? ""} onChange={event => {
          setFollowedId(event.target.value);
          setFocusOn(null);
        }}>
          <option value="">All hiders</option>
          {status.routes.map(route => <option key={route.hiderId} value={route.hiderId}>{route.hiderName}</option>)}
        </select>
      </div>}
      {latestObjective && <div className="objective-card">
        <div className="objective-cat">{currentIndex >= 0 ? "Current clue" : "Last completed objective"}</div>
        <div className="objective-name">{latestObjective.name}</div>
        {currentIndex >= 0 && latestStage?.alternate && <div className="route-cat">Alternate &middot; {latestStage.alternate.name}</div>}
        {clueTime != null && <div className="route-cat">
          {`${currentIndex >= 0 ? "Active from" : "Completed at"} ${formatTime(clueTime)} elapsed`}
        </div>}
        <button className="btn btn-ghost" onClick={() => setFocusOn([...latestObjective.coordinates])}>Center on clue</button>
      </div>}
      <div className="seeker-grid">
        <GameMap mode="seeker" hidersRoutes={status.routes} followedHiderId={followed?.hiderId}
          followClue={latestObjective?.coordinates} focusOn={focusOn} myLocation={myLocation} />
        <div className="route-list">
          {displayedRoutes.map(hiderRoute => <div className={`hider-route-group${followed && hiderRoute !== followed ? " route-dimmed" : ""}`} key={hiderRoute.hiderId}>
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
                const bearing = k ? progress?.nextObjectiveBearings?.alternate : progress?.nextObjectiveBearings?.primary;
                return <div key={stageObjective.id} className={`route-row ${status}${k ? " alt" : ""}`} onClick={() => setFocusOn(stageObjective.coordinates)}>
                  <div className="route-num mono">{k ? "or" : i + 1}</div>
                  <div className="route-info">
                    <div className="route-name">{stageObjective.name}</div>
                    <div className="route-cat">{k ? "Alternate · " : ""}{POI_CATEGORY_LABELS[stageObjective.category]}</div>
                    {bearing != null && <div className="route-cat">Next stop &middot; {Math.round(bearing) % 360}° from north</div>}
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
