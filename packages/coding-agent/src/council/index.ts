/**
 * Council: persistent personas (colleague/friend) that talk, listen, see, remember and learn,
 * non-sycophantic by construction (spec docs/council/spec.md, invariants I1–I17, A1–A13).
 */
export { CouncilConsentError, FileConsentStore } from "./consent";
export type * from "./contracts";
export { CouncilKeyStore, ensureKeysDir, SecretToolKekProvider } from "./crypto";
export { CouncilVerdictEngine, type DeliberationResult, type DeltaResult } from "./deliberation/engine";
export { PositionInvariantError, PositionsLedger } from "./deliberation/ledger";
export { buildVerdictPrompt, createVerdictSession, VERDICT_SYSTEM_PROMPT } from "./deliberation/verdict";
export { type ImportResult, MIN_PASSPHRASE_CHARS } from "./memory/archive";
export { importChatExport } from "./memory/chat-import";
export { CouncilMemoryStore } from "./memory/store";
export { deriveVerdictFacts } from "./memory/verdict-facts";
export { RegistryCouncilLlm, resolveStageModel } from "./models";
export { councilPath, resolveCouncilPaths } from "./paths";
export { FilePersonaRegistry, PersonaNotFoundError, validatePersona } from "./registry";
export { createCouncilRuntime } from "./runtime";
export { createSecretScanner, scanSecrets } from "./secrets";
export { getPersonaTemplate, PERSONA_TEMPLATES, personaFromTemplate } from "./templates";
export * from "./types";
