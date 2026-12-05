import { describe, expect, it } from "vitest";
import { amrefControlCentreAgent, amrefHospitalUpdateAgent, AMREF_AGENTS } from "@/lib/voice/agents/amref";
import { getAgent, listAgents } from "@/lib/voice/agents/registry";
import type { AgentContext } from "@/lib/voice/agents/types";
import { AMREF_TOOLS, amrefDigits } from "@/lib/voice/tools/amref";
import { realtimeTools } from "@/lib/voice/tools/registry";
import { toolChipLabel } from "@/lib/voice/tool-labels";

// AMREF Flying Doctors' control-centre first line and the call to a hospital, working in the client's own CRM (the AMREF POC).

const ctx = (brief: Record<string, unknown>, language?: string): AgentContext => ({ callRef: "CALL-1800", channel: "BROWSER", today: "2026-12-09", weekday: "Wednesday", time: "09:00", brief, language: language ?? null });
const BRIEF = { client: "AMREF Flying Doctors", local_time: "Wednesday 9 December 2026, morning in Nairobi", callback_promise: "the flight desk replies the same day", urgent_promise: "calls back within five minutes", _crm_url: "https://amref.example/api/crm", _collector_number: "+254700000000" };

describe("AMREF agents", () => {
  it("are API-only, registered, and have every tool they name, with readable labels", () => {
    for (const agent of AMREF_AGENTS) {
      expect(getAgent(agent.id)?.id).toBe(agent.id);
      expect(agent.apiOnly).toBe(true);
      expect(agent.voice).toBe("eve");
      expect(listAgents().some((a) => a.id === agent.id)).toBe(false);
      expect(() => realtimeTools(agent.tools)).not.toThrow();
      for (const tool of agent.tools) expect(toolChipLabel(tool)).not.toMatch(/_/);
      expect(agent.tools.at(-1)).toBe("end_call");
    }
    expect(amrefControlCentreAgent.direction).toBe("inbound");
    expect(amrefHospitalUpdateAgent.direction).toBe("outbound");
  });

  it("every new tool carries the client's prefix", () => {
    for (const tool of AMREF_TOOLS) expect(tool.name.startsWith("amref_")).toBe(true);
  });

  it("the first line discloses the AI and the recording, in English and Swahili, and keeps the CRM address and the transfer number out", () => {
    const prompt = amrefControlCentreAgent.instructions(ctx(BRIEF));
    expect(prompt).toMatch(/You're speaking with the AI assistant, and this call is recorded/);
    expect(prompt).toMatch(/mimi ni msaidizi wa AI wa AMREF Flying Doctors, na simu hii inarekodiwa/);
    expect(prompt).toMatch(/Open in English/);
    expect(prompt).not.toContain("amref.example");
    expect(prompt).not.toContain("+254700000000");
    expect(prompt).toMatch(/Wednesday 9 December 2026, morning in Nairobi/);
    expect(prompt).toMatch(/amref_open_case, then amref_transfer_to_coordinator/);
    expect(prompt).toMatch(/Never say or imply that the team is busy/);
  });

  it("opens in Swahili when the brief says so, and in the chosen language when one is set", () => {
    expect(amrefControlCentreAgent.instructions(ctx({ ...BRIEF, opening_language: "Swahili" }))).toMatch(/Open in Swahili, with the greeting given for it below/);
    expect(amrefControlCentreAgent.instructions(ctx(BRIEF, "French"))).toMatch(/Language for this call: French/);
  });

  it("the hospital call confirms the hospital before the patient and never names the patient in the greeting", () => {
    const prompt = amrefHospitalUpdateAgent.instructions(ctx({ ...BRIEF, hospital: "The Nairobi Hospital", department_to_reach: "ICU bed manager", patient: "Sample Patient, 61", ask: "confirm the ICU bed" }));
    expect(prompt).toMatch(/Have I reached The Nairobi Hospital\?/);
    expect(prompt).toMatch(/ALWAYS confirm the hospital and department before naming the patient/);
    expect(prompt).toMatch(/and this call is recorded/);
    expect(prompt).not.toContain("amref.example");
  });
});

describe("references as heard", () => {
  it("reads case and member numbers in English, Swahili and French", () => {
    expect(amrefDigits("AFD-41184")).toBe("41184");
    expect(amrefDigits("A F D four one one eight four")).toBe("41184");
    expect(amrefDigits("A F D nne moja moja nane nne")).toBe("41184");
    expect(amrefDigits("M P two zero four, five one eight")).toBe("204518");
    expect(amrefDigits("M P deux zéro quatre cinq un huit")).toBe("204518");
    expect(amrefDigits(undefined)).toBe("");
  });
});
