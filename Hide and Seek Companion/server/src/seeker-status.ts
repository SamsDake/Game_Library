import type { GameState, HiderRunState, SeekerStatusPayload } from "../../shared/types";
import { objectiveBearing } from "./geo";

export function seekerStatusPayload(game: GameState, secondsRemaining: number): SeekerStatusPayload {
  const seekerCompass = game.config.seekerCompass ?? false;
  const revealTogether = seekerCompass || game.config.revealObjectivesTogether;
  return {
    routes: Object.values(game.hiders)
      .filter(hider => !hider.caughtAt)
      .map(hider => {
        const route = revealTogether
          ? hider.route.slice(0, hider.objectiveIndex + 1)
          : hider.route;
        return {
          hiderId: hider.playerId,
          hiderName: hider.name,
          route,
          progress: route.map((objective, index) => {
            const proof = hider.proofs.find(p => p.objectiveIndex === index);
            const alternate = index <= hider.objectiveIndex ? hider.alternates?.[index] ?? null : null;
            const next = seekerCompass && index === hider.objectiveIndex ? hider.route[index + 1] : undefined;
            return {
              index,
              status: routeStatusForHider(hider, index),
              completedAt: proof && game.startedAt ? Math.round((proof.submittedAt - game.startedAt) / 1000) : null,
              alternate,
              completedObjectiveId: proof?.objective.id ?? null,
              nextObjectiveBearings: next ? {
                primary: objectiveBearing(objective.coordinates, next.coordinates),
                alternate: alternate ? objectiveBearing(alternate.coordinates, next.coordinates) : null
              } : undefined
            };
          })
        };
      }),
    seekerCompass,
    secondsRemaining,
    startedAt: game.startedAt
  };
}

function routeStatusForHider(hider: HiderRunState, index: number): "upcoming" | "in_progress" | "completed" {
  if (hider.objectiveIndex > index) return "completed";
  if (hider.objectiveIndex === index) return "in_progress";
  return "upcoming";
}
