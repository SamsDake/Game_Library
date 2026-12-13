import type { GameConfig, LngLat, Objective } from "../../shared/types";
import { distanceMeters } from "./geo";
import { objectivesNear } from "./poi-index";

export type RouteGenResult = { route: Objective[] } | { error: "not_enough_objectives" | "route_generation_failed" };

type PlannedRoute = { route: Objective[]; alternates: Record<number, Objective> };

export function planRoutes(config: GameConfig, hiderCount: number): { routes: PlannedRoute[] } | Extract<RouteGenResult, { error: string }> {
  const routes: PlannedRoute[] = [];
  const usedIds = new Set<string>();
  const count = config.sameRouteForAll ? 1 : hiderCount;
  for (let i = 0; i < count; i++) {
    const result = generateRoute(config, usedIds);
    if ("error" in result) return result;
    for (const objective of result.route) usedIds.add(objective.id);
    const alternates = generateAlternates(config, result.route, usedIds);
    for (const objective of Object.values(alternates)) usedIds.add(objective.id);
    routes.push({ route: result.route, alternates });
  }
  return { routes };
}

// Backtracking depth-first search: at each step try the in-band candidates in random order
// (preferred category first), and on a dead end back up and try a different branch — so a
// full-length route respecting [minDistanceM, maxDistanceM] between consecutive objectives
// is found whenever one exists. All-or-nothing: an unsatisfiable config fails rather than
// returning a route that breaks the spacing limits or comes up short.
export function generateRoute(config: GameConfig, excludeIds?: Set<string>): RouteGenResult {
  const center: LngLat = [config.centerLng, config.centerLat];
  const pool = excludeIds
    ? objectivesNear(center, config.radiusM, config.categories).filter(o => !excludeIds.has(o.id))
    : objectivesNear(center, config.radiusM, config.categories);
  if (pool.length < config.objectiveCount) return { error: "not_enough_objectives" };

  const route: Objective[] = [];
  const used = new Set<string>();
  // Bounds total candidate attempts so a near-unsatisfiable config fails in milliseconds
  // instead of exploring the whole search tree.
  let budget = 20000;

  const dfs = (anchor: LngLat, step: number): boolean => {
    if (step === config.objectiveCount) return true;
    const candidates = pool.filter(o => {
      if (used.has(o.id)) return false;
      const d = distanceMeters(anchor, o.coordinates);
      return d >= config.minDistanceM && d <= config.maxDistanceM;
    });
    for (let i = candidates.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
    // Stable sort keeps the shuffled order within each group, preferred category first.
    const preferred = config.categories[step % config.categories.length];
    candidates.sort((a, b) => Number(b.category === preferred) - Number(a.category === preferred));
    for (const candidate of candidates) {
      if (budget <= 0) return false;
      budget -= 1;
      route.push(candidate);
      used.add(candidate.id);
      if (dfs(candidate.coordinates, step + 1)) return true;
      route.pop();
      used.delete(candidate.id);
    }
    return false;
  };

  if (!dfs(center, 0)) return { error: "route_generation_failed" };
  return { route };
}

// Every two completed objectives earn the hider an alternate for the next stage (route indexes
// 2, 4, ...): a different real place they may prove instead of the set one. It is spaced like the
// objective it stands in for — within [minDistanceM, maxDistanceM] of both the previous and the
// next route objective — so the rest of the route holds whichever one the hider picks. A stage
// with no such place gets no alternate.
export function generateAlternates(config: GameConfig, route: Objective[], excludeIds: Set<string>): Record<number, Objective> {
  const center: LngLat = [config.centerLng, config.centerLat];
  const pool = objectivesNear(center, config.radiusM, config.categories).filter(o => !excludeIds.has(o.id));
  const inBand = (a: LngLat, b: LngLat) => {
    const d = distanceMeters(a, b);
    return d >= config.minDistanceM && d <= config.maxDistanceM;
  };
  const alternates: Record<number, Objective> = {};
  const used = new Set<string>();
  for (let index = 2; index < route.length; index += 2) {
    const next = route[index + 1];
    const candidates = pool.filter(o => !used.has(o.id)
      && inBand(route[index - 1].coordinates, o.coordinates)
      && (!next || inBand(o.coordinates, next.coordinates)));
    if (!candidates.length) continue;
    const pick = candidates[Math.floor(Math.random() * candidates.length)];
    alternates[index] = pick;
    used.add(pick.id);
  }
  return alternates;
}
