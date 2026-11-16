import type { BackgroundTanDispatchDetails, CustomMessage } from "./messages";
import { theme } from "../theme";
import type { TranscriptBlock } from "../chrome/transcript-container";
import { TranscriptStatusBlock } from "../chrome/transcript-status";
import { span } from "../native/describe";
import {
	type BackgroundRequestContract,
	backgroundRequestAgentIdFromSessionFile,
	backgroundRequestTitle,
	rememberBackgroundRequestTitle,
} from "./background-request";

/**
 * Single-line transcript pill acknowledging a background request at the moment
 * it is dispatched, styled as a sibling of the result line that follows it. It
 * leads with the request's title — the same name the status line, the Agent
 * Hub and the result card use — and carries the job id as a secondary detail.
 * The full system-notice content (the persisted `content`) is for the model
 * only — the user sees one compact line, not the raw `<system-notice>` block.
 */
export function createBackgroundTanDispatchBlock(message: CustomMessage<unknown>): TranscriptBlock {
	const details = (message as CustomMessage<Partial<BackgroundTanDispatchDetails & BackgroundRequestContract>>)
		.details;
	const jobId = details?.jobId ?? "unknown";
	const title = backgroundRequestTitle({ title: details?.title, work: details?.work });
	rememberBackgroundRequestTitle(title, details?.jobId, backgroundRequestAgentIdFromSessionFile(details?.sessionFile));
	const heading = "Background request started";
	return new TranscriptStatusBlock([
		{
			parts: [
				{ text: `${theme.icon.output} ${heading}`, color: "muted" },
				{ text: `${theme.format.dash} ${title}`, color: "text" },
				{ text: jobId, color: "dim" },
			],
			native: {
				tone: "info",
				icon: "output",
				message: [
					span(heading),
					span(` ${theme.format.dash} `, "dim"),
					span(title),
					span(" · ", "dim"),
					span(jobId, "dim"),
				],
			},
		},
	]);
}
