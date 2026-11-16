import { cfgAdvisorEnabled, cfgAdvisorReviewMode } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import {
	cfgDisabledProviders,
	cfgModelProviderOrder,
	cfgModelRoles,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	cfgTaskAgentAdvisor,
	cfgTaskAgentModelOverrides,
	cfgTaskEnableEffort,
	cfgTaskEnableLsp,
	cfgTaskIsolationEnabled,
	cfgTaskMaxConcurrency,
	cfgTaskShowResolvedModelBadge,
} from "@oh-my-pi/pi-coding-agent/task/settings";

const [agentDir, cwd] = Bun.argv.slice(2);
const settings = await Settings.loadReadOnly({ agentDir, cwd });
process.stdout.write(
	JSON.stringify({
		defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings),
		modelRoles: cfgModelRoles.get(settings),
		disabledProviders: cfgDisabledProviders.get(settings),
		modelProviderOrder: cfgModelProviderOrder.get(settings),
		fallbackChains: cfgRetryFallbackChains.get(settings),
		taskIsolationEnabled: cfgTaskIsolationEnabled.get(settings),
		taskEnableEffort: cfgTaskEnableEffort.get(settings),
		taskEnableLsp: cfgTaskEnableLsp.get(settings),
		taskShowResolvedModelBadge: cfgTaskShowResolvedModelBadge.get(settings),
		taskMaxConcurrency: cfgTaskMaxConcurrency.get(settings),
		taskAgentModelOverrides: cfgTaskAgentModelOverrides.get(settings),
		taskAgentAdvisor: cfgTaskAgentAdvisor.get(settings),
		advisorEnabled: cfgAdvisorEnabled.get(settings),
		advisorReviewMode: cfgAdvisorReviewMode.get(settings),
	}),
);
