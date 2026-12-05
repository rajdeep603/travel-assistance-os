import { appointmentBookingAgent } from "./appointment-booking";
import { claimStatusLineAgent } from "./claim-status";
import { conversationInterpreterAgent } from "./conversation-interpreter";
import { ASSISTANCE_AGENTS } from "./assistance";
import { COLLECTION_AGENTS } from "./collections";
import { CMPDH_AGENTS } from "./cmpdh";
import { HAS_AGENTS } from "./has";
import { MSH_AGENTS } from "./msh";
import { HERO_AGENTS } from "./hero";
import { ORGANO_AGENTS } from "./organo";
import { WEALTHMUNSHI_AGENTS } from "./wealthmunshi";
import { AMREF_AGENTS } from "./amref";
import { SUNMED_AGENTS } from "./sunmed";
import { EWR_AGENTS } from "./ewr";
import { TPA_AGENTS } from "./tpa";
import { TELEHEALTH_AGENTS } from "./telehealth";
import { inboundHotlineAgent } from "./inbound-hotline";
import { internalAssistantAgent } from "./internal-assistant";
import { OUTBOUND_AGENTS } from "./outbound";
import { providerLineAgent } from "./provider-line";
import { providerValidationAgent } from "./provider-validation";
import type { AgentProfile } from "./types";

/**
 * Marker profile for interpreter-bridge legs. The bridge runs its own
 * translation sessions (src/lib/voice/interpreter.ts); this entry only lets
 * calls, tickets and the Call Center refer to it.
 */
export const interpreterProfile: AgentProfile = {
  id: "interpreter",
  label: "Live interpreter",
  description: "Interprets a call between a case manager (browser) and a foreign hospital (phone), both ways, in real time.",
  direction: "outbound",
  channels: ["PHONE", "BROWSER"],
  audience: "provider",
  voice: "ara",
  tools: [],
  maxSeconds: 20 * 60,
  reasoningEffort: "none",
  openingCue: "",
  instructions: () => "",
};

const PROFILES = new Map<string, AgentProfile>(
  [appointmentBookingAgent, inboundHotlineAgent, providerLineAgent, claimStatusLineAgent, ...OUTBOUND_AGENTS, ...ASSISTANCE_AGENTS, providerValidationAgent, ...COLLECTION_AGENTS, ...TPA_AGENTS, ...TELEHEALTH_AGENTS, ...MSH_AGENTS, ...HAS_AGENTS, ...CMPDH_AGENTS, ...HERO_AGENTS, ...ORGANO_AGENTS, ...WEALTHMUNSHI_AGENTS, ...AMREF_AGENTS, ...SUNMED_AGENTS, ...EWR_AGENTS, conversationInterpreterAgent, interpreterProfile, internalAssistantAgent].map((p) => [p.id, p])
);

/** Adds profiles (later phases register the hotline and outbound agents). */
export function registerAgents(profiles: AgentProfile[]): void {
  for (const p of profiles) PROFILES.set(p.id, p);
}

export function getAgent(id: string): AgentProfile | undefined {
  return PROFILES.get(id);
}

/**
 * The call agents a person can start: the internal assistant talks to
 * colleagues, not callers, and API-only agents need the brief their caller
 * sends, so neither is listed.
 */
export function listAgents(): AgentProfile[] {
  return [...PROFILES.values()].filter((p) => !p.internal && !p.apiOnly);
}

export { INTERNAL_AGENT_IDS } from "./ids";

export const DEFAULT_BROWSER_AGENT = appointmentBookingAgent.id;
