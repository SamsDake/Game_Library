import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { LngLat, Objective, RoutePreview, SeekerRouteView } from "@shared/types";
import { hiderColor, stageObjectiveStatus } from "../format";
import type { StageObjectiveStatus } from "../format";

const DARK_TILES = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}";
const DARK_LABELS = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}";
const ATTRIB = "Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors";

type AdminProps = {
  mode: "admin";
  center: LngLat;
  radiusM: number;
  onCenterChange: (center: LngLat) => void;
  previewRoutes?: RoutePreview["routes"];
};
type HiderProps = { mode: "hider"; objective: Objective | null; myLocation?: LngLat | null };
type SeekerProps = {
  mode: "seeker";
  hidersRoutes: SeekerRouteView[];
  focusOn?: LngLat | null;
  myLocation?: LngLat | null;
  followedHiderId?: string;
  followClue?: LngLat;
};
type Props = AdminProps | HiderProps | SeekerProps;

const STATUS_RANK = { upcoming: 0, skipped: 1, in_progress: 2, completed: 3 } as const;

export function GameMap(props: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    if (!ref.current) return;
    const map = L.map(ref.current, { zoomControl: false });
    mapRef.current = map;
    L.tileLayer(DARK_TILES, { attribution: ATTRIB, maxZoom: 19, maxNativeZoom: 16 }).addTo(map);
    L.tileLayer(DARK_LABELS, { maxZoom: 19, maxNativeZoom: 16 }).addTo(map);
    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Redraw only when the drawable content actually changes (not on every parent re-render, which
  // would happen ~1x/sec from the timer) so a marker drag-in-progress isn't torn down mid-gesture.
  const signature = drawSignature(props);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const current = propsRef.current;

    if (current.mode === "admin") {
      map.setView([current.center[1], current.center[0]], map.getZoom() || 13);
      const icon = L.divIcon({ className: "", html: '<div class="pin pin-center"></div>', iconSize: [22, 22], iconAnchor: [11, 11] });
      const marker = L.marker([current.center[1], current.center[0]], { draggable: true, icon }).addTo(map);
      const circle = L.circle([current.center[1], current.center[0]], {
        radius: current.radiusM, color: "#2fd4a5", fillColor: "#2fd4a5", fillOpacity: 0.12, weight: 2
      }).addTo(map);
      const previewLayer = L.layerGroup().addTo(map);
      current.previewRoutes?.forEach(({ stops }, routeIndex) => {
        const color = hiderColor(`preview-${routeIndex}`);
        const points = stops.map(({ objective }) => L.latLng(objective.coordinates[1], objective.coordinates[0]));
        L.polyline([marker.getLatLng(), ...points], { color, dashArray: "4,6", interactive: false }).addTo(previewLayer);
        points.forEach((point, index) => {
          const label = document.createElement("span");
          label.textContent = `${index + 1}. ${stops[index].objective.name}`;
          L.circleMarker(point, { radius: 7, color, fillOpacity: 0.8, bubblingMouseEvents: false })
            .bindTooltip(label).addTo(previewLayer);
        });
      });
      marker.on("drag", e => circle.setLatLng((e.target as L.Marker).getLatLng()));
      marker.on("dragend", e => {
        const p = (e.target as L.Marker).getLatLng();
        const latest = propsRef.current;
        if (latest.mode === "admin") latest.onCenterChange([p.lng, p.lat]);
      });
      const clickHandler = (e: L.LeafletMouseEvent) => {
        marker.setLatLng(e.latlng);
        circle.setLatLng(e.latlng);
        const latest = propsRef.current;
        if (latest.mode === "admin") latest.onCenterChange([e.latlng.lng, e.latlng.lat]);
      };
      map.on("click", clickHandler);
      setTimeout(() => map.invalidateSize(), 200);
      return () => {
        map.off("click", clickHandler);
        marker.remove();
        circle.remove();
        previewLayer.remove();
      };
    }

    if (current.mode === "hider") {
      const layer = L.layerGroup().addTo(map);
      if (current.objective) {
        const icon = L.divIcon({ className: "", html: '<div class="pin pin-current">1</div>', iconSize: [34, 34], iconAnchor: [17, 17] });
        L.marker([current.objective.coordinates[1], current.objective.coordinates[0]], { icon }).addTo(layer);
        map.setView([current.objective.coordinates[1], current.objective.coordinates[0]], 15);
      }
      addMyLocationMarker(layer, current.myLocation);
      setTimeout(() => map.invalidateSize(), 200);
      return () => layer.remove();
    }

    if (current.mode === "seeker") {
      const layer = L.layerGroup().addTo(map);
      // One dashed polyline per hider's own route, colored to match that hider's legend color.
      const allLatlngs: [number, number][] = [];
      for (const hiderRoute of current.hidersRoutes) {
        const latlngs = hiderRoute.route.map(o => [o.coordinates[1], o.coordinates[0]] as [number, number]);
        allLatlngs.push(...latlngs);
        const dim = current.followedHiderId && current.followedHiderId !== hiderRoute.hiderId;
        if (latlngs.length > 1) L.polyline(latlngs, { color: hiderColor(hiderRoute.hiderId), weight: dim ? 2 : 3, dashArray: "4,6", opacity: dim ? 0.18 : 0.7 }).addTo(layer);
      }
      // Markers are deduped by objective id across hiders, keeping the most-advanced status seen
      // (relevant in "same route for all" mode, where every hider references the same objectives).
      // Owners tracks which hiders that objective belongs to, so a marker only gets a hider-colored
      // ring when it uniquely belongs to one hider (individual-routes mode) — in shared mode every
      // objective belongs to everyone, so a single ring color wouldn't mean anything.
      // Unlocked alternates are merged in the same way, flagged so they draw as alternate pins.
      const merged = new Map<string, { objective: Objective; status: StageObjectiveStatus; index: number; owners: Set<string>; alt: boolean; bearing?: number | null }>();
      const addPin = (hiderId: string, o: Objective, status: StageObjectiveStatus, index: number, alt: boolean, bearing?: number | null) => {
        const existing = merged.get(o.id);
        const owners = existing?.owners ?? new Set<string>();
        const wasFollowed = !!current.followedHiderId && owners.has(current.followedHiderId);
        owners.add(hiderId);
        if (!existing || hiderId === current.followedHiderId) merged.set(o.id, { objective: o, status, index, owners, alt, bearing });
        else if (!wasFollowed) {
          existing.bearing ??= bearing;
          if (STATUS_RANK[status] > STATUS_RANK[existing.status]) { existing.status = status; existing.index = index; }
        }
      };
      for (const hiderRoute of current.hidersRoutes) {
        hiderRoute.route.forEach((o, i) => {
          const progress = hiderRoute.progress[i];
          addPin(hiderRoute.hiderId, o, stageObjectiveStatus(progress, o.id), i, false, progress?.nextObjectiveBearings?.primary);
          if (progress?.alternate) addPin(hiderRoute.hiderId, progress.alternate, stageObjectiveStatus(progress, progress.alternate.id), i, true, progress.nextObjectiveBearings?.alternate);
        });
      }
      for (const { objective: o, status, index, owners, alt, bearing } of merged.values()) {
        const followed = !!current.followedHiderId && owners.has(current.followedHiderId);
        const owner = followed ? current.followedHiderId : owners.size === 1 ? [...owners][0] : undefined;
        const ring = owner ? `border: 3px ${alt ? "dashed" : "solid"} ${hiderColor(owner)};` : "";
        const label = `${index + 1}${alt ? "*" : ""}`;
        const pinClass = status === "in_progress" ? "current" : status === "skipped" ? "skipped" : "upcoming";
        const html = status === "completed" ? `<div class="pin pin-done" style="${ring}">&#10003;</div>` : `<div class="pin pin-${pinClass}${alt ? " pin-alt" : ""}" style="${ring}">${label}</div>`;
        const arrow = bearing == null ? "" : `<span class="pin-compass" aria-hidden="true" style="transform: rotate(${bearing}deg)"></span>`;
        const icon = L.divIcon({ className: "", html: html + arrow, iconSize: [34, 34], iconAnchor: [17, 17] });
        L.marker([o.coordinates[1], o.coordinates[0]], {
          icon,
          opacity: current.followedHiderId && !followed ? 0.28 : 1,
          zIndexOffset: followed ? 500 : 0
        }).addTo(layer)
          .on("click", () => map.flyTo([o.coordinates[1], o.coordinates[0]], 16));
      }
      addMyLocationMarker(layer, current.myLocation);
      if (!current.followClue && allLatlngs.length) map.fitBounds(allLatlngs, { padding: [40, 40], maxZoom: 16 });
      setTimeout(() => map.invalidateSize(), 200);
      return () => layer.remove();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  const followedHiderId = props.mode === "seeker" ? props.followedHiderId : undefined;
  const [clueLng, clueLat] = props.mode === "seeker" ? props.followClue ?? [] : [];
  useEffect(() => {
    const map = mapRef.current;
    if (map && clueLat != null && clueLng != null) map.setView([clueLat, clueLng], 16);
  }, [followedHiderId, clueLat, clueLng]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || props.mode !== "seeker" || !props.focusOn) return;
    map.flyTo([props.focusOn[1], props.focusOn[0]], 16);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.mode === "seeker" ? props.focusOn : null]);

  return <div ref={ref} className="map-box" />;
}

function addMyLocationMarker(layer: L.LayerGroup, location: LngLat | null | undefined) {
  if (!location) return;
  const icon = L.divIcon({ className: "", html: '<div class="pin-me"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
  L.marker([location[1], location[0]], { icon, zIndexOffset: 1000 }).addTo(layer);
}

function drawSignature(props: Props): string {
  if (props.mode === "admin") return JSON.stringify(["admin", props.center, props.radiusM, props.previewRoutes]);
  if (props.mode === "hider") return JSON.stringify(["hider", props.objective?.id, props.objective?.coordinates, props.myLocation]);
  return JSON.stringify(["seeker", props.followedHiderId, props.hidersRoutes.map(hr => [hr.hiderId, hr.route.map(o => o.id), hr.progress.map(p => [p.status, p.alternate?.id, p.completedObjectiveId, p.nextObjectiveBearings])]), props.myLocation]);
}
