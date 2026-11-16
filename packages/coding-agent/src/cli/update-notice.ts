/**
 * What a build says about a newer upstream release, and whether it may install one.
 *
 * A stock build updates itself with `omp update`. A fork build must not: the
 * release it would install is the stock one, which would replace the fork. It
 * says that the upstream version is there to merge, and its `omp update`
 * installs nothing unless forced.
 */
import { APP_NAME, isForkBuild, PRODUCT_NAME } from "@oh-my-pi/pi-utils";

/** The startup notice about a newer release. */
export interface NewVersionNotice {
	title: string;
	/** Short lead of the one-line form, e.g. "Update available". */
	lead: string;
	/** The sentence after the lead; ends ready for {@link command} when there is one. */
	text: string;
	/** The command to run, or `undefined` when this build has none to offer. */
	command?: string;
}

/** The notice for `newVersion`; `product` is the build's product name. */
export function newVersionNotice(newVersion: string, product: string = PRODUCT_NAME): NewVersionNotice {
	if (isForkBuild(product)) {
		return {
			title: "Upstream Update Available",
			lead: "Upstream update available",
			text: `Upstream ${APP_NAME} ${newVersion} is available to merge into ${product}. This build does not update itself.`,
		};
	}
	return {
		title: "Update Available",
		lead: "Update available",
		text: `New version ${newVersion} is available. Run: `,
		command: `${APP_NAME} update`,
	};
}

/**
 * Why this build will not install a release, or `undefined` when it may.
 * `--check` only looks and `--force` is the explicit override; a stock build
 * is never refused.
 */
export function forkUpdateRefusal(
	options: { force: boolean; check: boolean },
	product: string = PRODUCT_NAME,
): string | undefined {
	if (!isForkBuild(product) || options.check || options.force) return undefined;
	return `This is ${product}, a fork of ${APP_NAME}: ${APP_NAME} update would replace it with the stock ${APP_NAME} release, so nothing was installed. Merge upstream into the fork, or run ${APP_NAME} update --force to install the stock release anyway.`;
}
