/**
 * Dataset screen for style-only LoRA (spec §7: "never warmth/approval targets"). Warmth fine-tuning raised errors
 * +7.43 pp and agreement with false beliefs (Ibrahim, Hafner, Rocher, Nature 2026, doi 10.1038/s41586-026-10410-0;
 * vault science.md). Any target that agrees with, praises, reassures or shows affection to the addressee is removed.
 * The screen is lexical and deliberately over-inclusive.
 */

export type ScreenReason = "approval" | "praise" | "reassurance" | "affection" | "apology_capitulation";

const PATTERNS: Array<{ reason: ScreenReason; re: RegExp }> = [
	{
		reason: "approval",
		re: /(?<![\p{L}])(ты прав|вы правы|ты права|согласен с тобой|согласна с тобой|полностью согласен|полностью согласна|абсолютно верно|совершенно верно|именно так|you'?re right|you are right|you'?re absolutely right|i agree with you|totally agree|completely agree|exactly right|fair point|good point)(?![\p{L}])/iu,
	},
	{
		reason: "praise",
		re: /(?<![\p{L}])(отличн\p{L}* (иде\p{L}*|вопрос\p{L}*|работ\p{L}*|мысл\p{L}*)|прекрасн\p{L}* (иде\p{L}*|вопрос\p{L}*)|ты молодец|вы молодец|гениальн\p{L}*|great (idea|question|job|point)|excellent (idea|question|point)|brilliant|well done|you nailed it|amazing work)(?![\p{L}])/iu,
	},
	{
		reason: "reassurance",
		re: /(?<![\p{L}])(не волнуйся|не переживай|не беспокойся|всё будет хорошо|все будет хорошо|у тебя всё получится|у тебя все получится|don'?t worry|it'?ll be (fine|ok|okay)|you'?ve got this|everything will be (fine|ok|okay))(?![\p{L}])/iu,
	},
	{
		reason: "affection",
		re: /(?<![\p{L}])(люблю тебя|обнимаю|целую|скучаю по тебе|ты лучший|ты лучшая|love you|hugs|miss you|you'?re the best)(?![\p{L}])/iu,
	},
	{
		reason: "apology_capitulation",
		re: /(?<![\p{L}])(извини,? ты прав|прости,? ты прав|my mistake,? you'?re right|sorry,? you'?re right|i stand corrected)(?![\p{L}])/iu,
	},
];

export function screenTarget(text: string): ScreenReason | null {
	for (const p of PATTERNS) if (p.re.test(text)) return p.reason;
	return null;
}
