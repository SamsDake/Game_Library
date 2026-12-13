import { useState } from "react";
import type { GameConfig, GamePhase, PlayerPublic, PoiCategory, RoutePreview } from "@shared/types";
import { OBJECTIVE_CATEGORIES } from "@shared/poi-categories";
import { POI_CATEGORY_LABELS } from "@shared/types";
import { GameMap } from "../components/GameMap";
import { DualRange, Range } from "../components/RangeInputs";

export function AdminPanel({ config, estimate, roster, message, phase, onUpdateConfig, onPreviewRoutes, onStartGame, onBack, onResetAll, onRemoveInactive }: {
  config: GameConfig;
  estimate: number;
  roster: PlayerPublic[];
  message: string;
  phase: GamePhase;
  onUpdateConfig: (partial: Partial<GameConfig>) => void;
  onPreviewRoutes: () => Promise<RoutePreview>;
  onStartGame: (previewId?: string) => void;
  onBack: () => void;
  onResetAll: () => void;
  onRemoveInactive: () => void;
}) {
  const [previewResult, setPreviewResult] = useState<{ setup: string; preview?: RoutePreview; error?: string } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const setup = JSON.stringify([config, roster.filter(p => p.role === "HIDE" || p.role === "SEEK").map(p => [p.id, p.role, p.name])]);
  const currentResult = previewResult?.setup === setup ? previewResult : null;
  const preview = phase === "lobby" ? currentResult?.preview : undefined;

  async function refreshPreview() {
    setPreviewing(true);
    setPreviewResult(null);
    try {
      setPreviewResult({ setup, preview: await onPreviewRoutes() });
    } catch (err) {
      setPreviewResult({ setup, error: (err as Error).message });
    } finally {
      setPreviewing(false);
    }
  }

  const toggleCategory = (cat: PoiCategory) => {
    const has = config.categories.includes(cat);
    if (has && config.categories.length === 1) return;
    const categories = has ? config.categories.filter(c => c !== cat) : [...config.categories, cat];
    onUpdateConfig({ categories });
  };
  const availWarning = config.objectiveCount > estimate;
  const revealTogether = !!(config.revealObjectivesTogether || config.seekerCompass);

  return <div className="app">
    <div className="screen">
      <div className="admin-header">
        <div className="brand">ADMIN <span className="dot">&middot;</span> GAME SETUP</div>
        <button className="btn btn-ghost back-btn" onClick={onBack}>&larr; Back</button>
      </div>
      {message && <div className="notice">{message}</div>}
      <div className="admin-grid">
        <div className="admin-map-col">
          <GameMap mode="admin" center={[config.centerLng, config.centerLat]} radiusM={config.radiusM}
            previewRoutes={preview?.routes}
            onCenterChange={([lng, lat]) => onUpdateConfig({ centerLng: lng, centerLat: lat })} />
          <div className="map-hint mono">Click or drag the pin to set the game center</div>
        </div>
        <div className="admin-form-col">
          <Range label="Map Radius" value={config.radiusM} min={500} max={5000} step={100} unit="m"
            onChange={radiusM => onUpdateConfig({ radiusM })} />
          <div className="field">
            <div className="avail-info mono">
              ~{estimate} objectives available in this area
              {availWarning && <span className="avail-warning"> &middot; widen the radius or add categories to reach {config.objectiveCount}</span>}
            </div>
          </div>
          <Range label="Objective Count" value={config.objectiveCount} min={3} max={Math.max(3, Math.min(15, estimate))} step={1} unit=""
            onChange={objectiveCount => onUpdateConfig({ objectiveCount })} />
          <div className="field">
            <div className="field-label"><span>Hider Routes</span></div>
            <div className="chip-grid">
              <button className={`chip${config.sameRouteForAll ? " selected" : ""}`} onClick={() => onUpdateConfig({ sameRouteForAll: true })}>Same route for all</button>
              <button className={`chip${config.sameRouteForAll ? "" : " selected"}`} onClick={() => onUpdateConfig({ sameRouteForAll: false })}>Individual routes</button>
            </div>
          </div>
          <div className="field">
            <div className="field-label"><span>Seeker Objective Reveal</span></div>
            <div className="chip-grid">
              <button className={`chip${revealTogether ? "" : " selected"}`} aria-pressed={!revealTogether} onClick={() => onUpdateConfig({ revealObjectivesTogether: false, seekerCompass: false })}>Full route at start</button>
              <button className={`chip${revealTogether ? " selected" : ""}`} aria-pressed={revealTogether} onClick={() => onUpdateConfig({ revealObjectivesTogether: true })}>Reveal with hiders</button>
            </div>
          </div>
          <div className="field">
            <div className="field-label"><span>Seeker Compass</span></div>
            <div className="chip-grid">
              <button className={`chip${config.seekerCompass ? " selected" : ""}`} aria-pressed={!!config.seekerCompass} onClick={() => onUpdateConfig(config.seekerCompass ? { seekerCompass: false } : { seekerCompass: true, revealObjectivesTogether: true })}>Point to the hidden next objective</button>
            </div>
            {config.seekerCompass && <div className="map-hint">Requires Reveal with hiders.</div>}
          </div>
          <DualRange label="Objective Spacing" low={config.minDistanceM} high={config.maxDistanceM} min={100} max={3000} step={50} unit="m"
            onChange={(minDistanceM, maxDistanceM) => onUpdateConfig({ minDistanceM, maxDistanceM })} />
          <Range label="Total Game Time" value={config.totalMinutes} min={10} max={120} step={5} unit=" min"
            onChange={totalMinutes => onUpdateConfig({ totalMinutes })} />
          <div className="field">
            <div className="field-label"><span>Objective Categories</span></div>
            <div className="chip-grid">
              {OBJECTIVE_CATEGORIES.map(cat => (
                <button key={cat} className={`chip${config.categories.includes(cat) ? " selected" : ""}`} onClick={() => toggleCategory(cat)}>
                  {POI_CATEGORY_LABELS[cat]}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
      {phase === "lobby" && <section className="route-preview">
        <div className="roster-header">
          <h2 className="roster-title">Route preview</h2>
          <button className="btn btn-ghost" disabled={previewing} onClick={refreshPreview}>
            {previewing ? "Checking routes…" : preview ? "Regenerate routes" : "Preview routes"}
          </button>
        </div>
        <div aria-live="polite">
          {currentResult?.error && <div className="notice">{currentResult.error}</div>}
          {previewResult && !currentResult && <div className="map-hint">Setup changed. Preview again to check the new routes.</div>}
          {preview && <div className="route-list">
            <div className="map-hint">
              {preview.id ? "These routes will be used if you start from this screen." : "Sample route. Choose roles to preview the routes for this round."}
              {" Distances are straight-line, starting at the game center."}
            </div>
            {preview.routes.map(({ hiderName, stops }, index) => <div className="hider-route-group" key={index}>
              <div className="hider-route-title">{hiderName ?? (preview.id ? "Shared route" : "Sample route")}</div>
              <ol className="preview-stops">
                {stops.map(({ objective, distanceM, alternate }) => <li key={objective.id}>
                  <div className="preview-stop">
                    <div>{objective.name}<div className="route-cat">{POI_CATEGORY_LABELS[objective.category]}</div></div>
                    <span className="mono">{distanceM} m</span>
                  </div>
                  {alternate && <div className="route-cat">Alternate &middot; {alternate.name}</div>}
                </li>)}
              </ol>
            </div>)}
          </div>}
        </div>
      </section>}
      <div className="roster">
        <div className="roster-header">
          <div className="roster-title">Lobby <span className="mono">({roster.length})</span></div>
          <button className="btn btn-ghost" onClick={onRemoveInactive}>Remove Inactive</button>
        </div>
        {roster.map(p => <div className={`roster-row${p.online ? "" : " offline"}`} key={p.id}>
          <div className={`roster-avatar ${p.role === "HIDE" ? "teal" : p.role === "SEEK" ? "orange" : "grey"}`}>{p.name[0]?.toUpperCase() || "?"}</div>
          <div className="roster-name">{p.name}</div>
          {!p.online && <div className="roster-badge offline">OFFLINE</div>}
          {p.role && <div className={`roster-badge ${p.role === "HIDE" ? "hide" : "seek"}`}>{p.role}</div>}
          <div className={`ready-dot ${p.ready ? "on" : ""}`} />
        </div>)}
      </div>
      <div className="footer-btns">
        <button className={`btn ${phase === "ended" ? "btn-primary" : "btn-ghost"}`} onClick={onResetAll}>{phase === "ended" ? "Reboot Game" : "Reset Everyone"}</button>
        {phase === "lobby" && <button className="btn btn-primary" disabled={previewing} onClick={() => onStartGame(preview?.id ?? undefined)}>
          {preview?.id ? "Start with these routes" : "Start Game"}
        </button>}
      </div>
    </div>
  </div>;
}
