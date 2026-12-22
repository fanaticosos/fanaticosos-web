import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gameCenterSchema } from "../src/lib/gameCenterSchema.mjs";
import { updateGameCenter } from "../src/lib/gameCenterUpdate.mjs";

const directory = await mkdtemp(join(tmpdir(), "fanaticosos-game-center-contract-"));
const outputPath = join(directory, "game-center.json");

try {
  const result = await updateGameCenter({ outputPath });
  gameCenterSchema.parse(result);
  console.log(`Game Center provider contract is valid through ${result.updatedAt}.`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
