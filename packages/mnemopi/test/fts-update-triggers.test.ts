import { it } from "bun:test";
import { checkFtsUpgrade } from "./helpers/fts-update-regression";

it(
	"upgrades FTS triggers without rewriting unchanged text and preserves mutation/rollback search results",
	checkFtsUpgrade,
);
