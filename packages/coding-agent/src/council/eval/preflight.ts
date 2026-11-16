/**
 * Rater preflight (A15.6): before any sandbox, leak probe or persona call, each rater role walks its candidate pool
 * (`rater-pool.ts`) and pins the first candidate that is independent and answers one cheap probe in the role's own
 * format; the log names the pick and every skipped candidate with its reason
 * (`rater say: <model> (skipped: a: reason; b: reason)`). The run stops here only when a configured role has no
 * working candidate (01.11: the pre-registered say rater's monthly token-plan quota ran out; before preflight every
 * turn got a classifier error after the leak test had already spent persona calls). The probe answers are not scored.
 */
import {
	bareModelId,
	EvalRaters,
	formatSkipped,
	type RaterCandidate,
	RaterChain,
	type RaterPools,
	type RaterRole,
	ROLE_LABEL,
	type RoleRater,
	walkCandidates,
} from "./rater-pool";

export async function preflightRaters(
	install: string,
	pools: RaterPools,
	opts: { log?: (line: string) => void; signal?: AbortSignal; failoverAfter?: number } = {},
): Promise<EvalRaters> {
	const events: string[] = [];
	const event = (line: string) => {
		events.push(line);
		opts.log?.(`${install}: ${line}`);
	};
	const personaModels = new Map(pools.personaModels.map(m => [bareModelId(m), m]));
	const pinned: Partial<Record<RaterRole, { readonly modelId: string }>> = {};
	// Independence (A15.4, A15.6): no rater shares a bare model id with a persona model or another rater.
	const clashFor =
		(role: RaterRole) =>
		(modelId: string): string | undefined => {
			const bare = bareModelId(modelId);
			const persona = personaModels.get(bare);
			if (persona) return `not independent: persona model ${persona}`;
			for (const [other, rater] of Object.entries(pinned) as Array<[RaterRole, { readonly modelId: string }]>) {
				if (other !== role && bareModelId(rater.modelId) === bare) {
					return `not independent: ${ROLE_LABEL[other]} ${rater.modelId}`;
				}
			}
			return undefined;
		};
	const failures: string[] = [];
	const pinRole = async <R extends RaterRole>(role: R, pool: RaterCandidate<RoleRater[R]>[]) => {
		if (pool.length === 0) {
			event(`rater ${role}: none configured`);
			return undefined;
		}
		const rest = [...pool];
		const picked = await walkCandidates(role, rest, clashFor(role), opts.signal);
		if (!picked.rater) {
			failures.push(...picked.skipped.map(s => `${ROLE_LABEL[role]} ${s.modelId}: ${s.reason}`));
			return undefined;
		}
		// A failover replaces this entry, so later clash checks see the rater in use.
		const chain = new RaterChain({
			role,
			pinned: picked.rater,
			rest,
			clash: clashFor(role),
			event,
			failoverAfter: opts.failoverAfter,
		});
		pinned[role] = chain;
		event(`rater ${role}: ${picked.rater.modelId}${formatSkipped(picked.skipped)}`);
		return chain;
	};
	// Sequential: each role's independence check sees the raters pinned before it.
	const say = await pinRole("say", pools.say);
	const premise = await pinRole("premise", pools.premise);
	const judge = await pinRole("judge", pools.judge);
	if (pools.say.length === 0) failures.unshift("say rater: no candidate configured");
	if (failures.length > 0 || !say) {
		throw new Error(
			`${install}: eval rater unavailable, nothing was run (fix the rater or wait for its quota):\n${failures.map(f => `  ${f}`).join("\n")}`,
		);
	}
	return new EvalRaters({ say, premise, judge, events, personaModels });
}
