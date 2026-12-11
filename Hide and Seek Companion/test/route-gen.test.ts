import { describe, expect, it, vi } from "vitest";
import type { GameConfig, LngLat, Objective } from "../shared/types";
import { distanceMeters, destPoint } from "../server/src/geo";

const CENTER: LngLat = [-0.1278, 51.5074];
let pool: Objective[] = [];

vi.mock("../server/src/poi-index", () => ({ objectivesNear: () => pool }));

const { generateAlternates } = await import("../server/src/route-gen");

const config: GameConfig = {
  centerLat: CENTER[1],
  centerLng: CENTER[0],
  radiusM: 5000,
  objectiveCount: 6,
  minDistanceM: 300,
  maxDistanceM: 900,
  totalMinutes: 30,
  categories: ["park"],
  sameRouteForAll: true
};

const place = (id: string, at: LngLat): Objective => ({ id, name: id, category: "park", coordinates: at });

// A straight route of 6 objectives, 500 m apart heading east.
const route = Array.from({ length: 6 }, (_, i) => place(`r${i}`, destPoint(CENTER, 90, 500 * i)));

describe("generateAlternates", () => {
  it("gives stages 2 and 4 an in-band alternate off the route", () => {
    // One candidate beside each stage: 300 m north of the route objective, so it is
    // within [300, 900] of both the previous and the next route objective.
    const beside = route.map((o, i) => place(`a${i}`, destPoint(o.coordinates, 0, 300)));
    pool = [...route, ...beside];

    const alternates = generateAlternates(config, route, new Set(route.map(o => o.id)));

    expect(Object.keys(alternates).map(Number).sort()).toEqual([2, 4]);
    for (const [key, alt] of Object.entries(alternates)) {
      const index = Number(key);
      expect(route.some(o => o.id === alt.id)).toBe(false);
      const prev = distanceMeters(route[index - 1].coordinates, alt.coordinates);
      const next = distanceMeters(alt.coordinates, route[index + 1].coordinates);
      for (const d of [prev, next]) {
        expect(d).toBeGreaterThanOrEqual(config.minDistanceM);
        expect(d).toBeLessThanOrEqual(config.maxDistanceM);
      }
    }
  });

  it("skips a stage with no place in band of both neighbours", () => {
    // Only a candidate far from everything: no alternates at all.
    pool = [...route, place("far", destPoint(CENTER, 180, 4000))];
    expect(generateAlternates(config, route, new Set(route.map(o => o.id)))).toEqual({});
  });
});
