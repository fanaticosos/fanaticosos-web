import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { gameCenterSchema } from "../src/lib/gameCenterSchema.mjs";
import source from "./fixtures/game-center/game-center-2026-10-28.json" with { type: "json" };

test("Game Center rendering contract uses a captured provider fixture", async () => {
assert.doesNotThrow(() => gameCenterSchema.parse(source));
assert.equal(source.projections.playoffPercent, 69.5);
assert.equal(source.projections.divisionWinPercent, 37.2);
assert.equal(source.projections.averageWins, 10.5);
assert.equal(source.nextGame.winProbability.awayPercent, 45);
assert.equal(source.nextGame.winProbability.homePercent, 54.7);
assert.equal(source.nextGame.winProbability.sourceUrl, "https://www.espn.com/nfl/game/_/gameId/401873036");
assert.ok(source.nextGame.winProbability.awayPercent + source.nextGame.winProbability.homePercent < 100);

assert.throws(() => gameCenterSchema.parse({
  ...source,
  previousGame: { ...source.previousGame, status: "scheduled" },
}));

assert.throws(() => gameCenterSchema.parse({
  ...source,
  nextGame: { ...source.nextGame, boxScoreUrl: "https://example.com/game/401872661" },
}));

assert.throws(() => gameCenterSchema.parse({
  ...source,
  nfcNorth: source.nfcNorth.map((entry) => ({ ...entry, team: { ...entry.team, abbreviation: "CHI" } })),
}));

const component = await readFile(new URL("../src/components/GameCenter.astro", import.meta.url), "utf8");
assert.match(component, /data-local-kickoff=/);
assert.match(component, /Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone/);
assert.match(component, /hora local/);
assert.match(component, /Predicciones \{projections\.season\}/);
assert.match(component, /% de ganar división/);
assert.doesNotMatch(component, /Playoff %|Div Win %|Avg Wins/);
assert.match(component, /winProbability\.awayPercent/);
assert.match(component, /Fuente: ESPN Analytics/);
});
