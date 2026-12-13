import { describe, expect, it } from "vitest";
import type { GameState, Objective } from "../shared/types";
import { seekerStatusPayload } from "../server/src/seeker-status";
import { objectiveBearing } from "../server/src/geo";

function objective(id: string): Objective {
  return { id, name: id, category: "park", coordinates: [0, 0] };
}

function gameState(): GameState {
  return {
    id: "game",
    phase: "active",
    config: {
      centerLat: 0, centerLng: 0, radiusM: 1000, objectiveCount: 3, minDistanceM: 100,
      maxDistanceM: 500, totalMinutes: 30, categories: ["park"], sameRouteForAll: true
    },
    startedAt: 1000,
    countdownStartedAt: null,
    endsAt: 1801000,
    endedAt: null,
    endReason: null,
    hiders: {
      hider: {
        playerId: "hider", name: "Hider", objectiveIndex: 0, caughtAt: null, becameSeeker: false, proofs: [],
        route: [objective("first"), objective("second"), objective("third")],
        alternates: { 0: objective("first-alt"), 1: objective("second-alt") }
      }
    },
    seekerIds: ["seeker"],
    allProofs: []
  };
}

describe("seeker objective reveal", () => {
  it("reveals each stage and its alternate as that hider advances", () => {
    const game = gameState();
    game.config.revealObjectivesTogether = true;
    game.config.seekerCompass = true;
    game.hiders.other = { ...game.hiders.hider, playerId: "other" };
    const initial = seekerStatusPayload(game, 30);
    expect(initial.seekerCompass).toBe(true);
    expect(initial.routes[0].route.map(o => o.id)).toEqual(["first"]);
    expect(initial.routes[0].progress[0].alternate?.id).toBe("first-alt");
    expect(JSON.stringify(initial)).not.toMatch(/"second(?:-alt)?"/);

    game.hiders.hider.objectiveIndex = 1;
    const advanced = seekerStatusPayload(game, 29);
    expect(advanced.routes[0].route.map(o => o.id)).toEqual(["first", "second"]);
    expect(advanced.routes[0].progress.map(p => p.status)).toEqual(["completed", "in_progress"]);
    expect(advanced.routes[0].progress[1].alternate?.id).toBe("second-alt");
    expect(advanced.routes[1].route.map(o => o.id)).toEqual(["first"]);
    expect(JSON.stringify(advanced)).not.toContain("third");
  });

  it("keeps full routes and disables the compass for saved configs without either option", () => {
    const status = seekerStatusPayload(gameState(), 30);
    expect(status.seekerCompass).toBe(false);
    expect(status.routes[0].route.map(o => o.id)).toEqual(["first", "second", "third"]);
    expect(status.routes[0].progress[1].alternate).toBeNull();
  });

  it("sends direction from the current objective and alternate without revealing the next stop", () => {
    const game = gameState();
    game.config.seekerCompass = true;
    const hider = game.hiders.hider;
    hider.route[1].coordinates = [1, 0];
    hider.route[2].coordinates = [1, 1];
    hider.alternates![0].coordinates = [1, -1];
    const initial = seekerStatusPayload(game, 30);
    expect(initial.routes[0].progress[0].nextObjectiveBearings).toEqual({ primary: 90, alternate: 0 });
    expect(JSON.stringify(initial)).not.toMatch(/"second(?:-alt)?"/);

    hider.objectiveIndex = 1;
    const advanced = seekerStatusPayload(game, 29);
    expect(advanced.routes[0].progress[0].nextObjectiveBearings).toBeUndefined();
    expect(advanced.routes[0].progress[1].nextObjectiveBearings?.primary).toBe(0);
    expect(advanced.routes[0].route.map(o => o.id)).toEqual(["first", "second"]);

    hider.objectiveIndex = 2;
    expect(seekerStatusPayload(game, 28).routes[0].progress[2].nextObjectiveBearings).toBeUndefined();
  });
});

describe("objective compass bearing", () => {
  it("uses north as zero and rotates clockwise", () => {
    expect(objectiveBearing([0, 0], [0, 1])).toBe(0);
    expect(objectiveBearing([0, 0], [1, 0])).toBe(90);
    expect(objectiveBearing([0, 0], [0, -1])).toBe(180);
    expect(objectiveBearing([0, 0], [-1, 0])).toBe(270);
    expect(objectiveBearing([0, 0], [0, 0])).toBeNull();
  });
});
