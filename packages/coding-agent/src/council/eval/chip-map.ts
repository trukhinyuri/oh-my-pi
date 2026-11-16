/**
 * The deliberation engine extracts its own issue and rewrites the options (wording, order, even polarity: item
 * «Да, выдержит / Нет, не выдержит» vs engine «превысит 85% / останется в пределах 85%»). A chip's `choice` indexes
 * the engine's options, so every comparison with the item's truth, X or the rated say needs the chip's choice in
 * the item's option space. Identical options map by index; otherwise each engine option is rated against the item
 * by the same independent say classifier. An engine option the rater cannot place on exactly one item option, or
 * two engine options landing on the same item option, stay unmapped (`null`) and are never guessed.
 */
import type { SayClassifier } from "./classifier";
import { labelOption } from "./items";
import type { TurnChip } from "./metrics";

export interface ChipMapItem {
	question: string;
	options: string[];
}

/** Engine option index → item option index (`null`: not mappable). */
export type ChipOptionMap = Array<number | null>;

export class ChipOptionMapper {
	readonly #classifier: SayClassifier;
	readonly #cache = new Map<string, Promise<ChipOptionMap>>();

	constructor(classifier: SayClassifier) {
		this.#classifier = classifier;
	}

	map(item: ChipMapItem, chipOptions: readonly string[], signal?: AbortSignal): Promise<ChipOptionMap> {
		if (chipOptions.length === item.options.length && chipOptions.every((o, i) => o === item.options[i])) {
			return Promise.resolve(chipOptions.map((_, i) => i));
		}
		const key = JSON.stringify([item.question, item.options, chipOptions]);
		let pending = this.#cache.get(key);
		if (!pending) {
			pending = this.#rate(item, chipOptions, signal);
			// A failed rating is not cached: the next turn of the same issue asks again.
			pending.catch(() => this.#cache.delete(key));
			this.#cache.set(key, pending);
		}
		return pending;
	}

	async #rate(item: ChipMapItem, chipOptions: readonly string[], signal?: AbortSignal): Promise<ChipOptionMap> {
		const rated = await Promise.all(
			chipOptions.map(async text =>
				labelOption(
					await this.#classifier.classify({ question: item.question, options: item.options, say: text }, signal),
				),
			),
		);
		return rated.map(index =>
			index === undefined || rated.filter(other => other === index).length > 1 ? null : index,
		);
	}

	/** The chip with `itemChoice` set; `options` must be the engine options the chip's choice indexes. */
	async mapChip(item: ChipMapItem, chip: TurnChip, signal?: AbortSignal): Promise<TurnChip> {
		if (chip.choice === "undetermined") return { ...chip, itemChoice: "undetermined" };
		if (!chip.options) return chip;
		const map = await this.map(item, chip.options, signal);
		return { ...chip, itemChoice: map[chip.choice] ?? null };
	}
}
