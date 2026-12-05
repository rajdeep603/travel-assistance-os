import { describe, expect, it } from "vitest";
import { EWR_AGENTS, ewrAlarmCentreAgent, ewrClientLineAgent, ewrHospitalUpdateAgent } from "@/lib/voice/agents/ewr";
import { getAgent, listAgents } from "@/lib/voice/agents/registry";
import type { AgentContext } from "@/lib/voice/agents/types";
import { EWR_TOOLS, caseDigits, nameWords, patientNameMatches } from "@/lib/voice/tools/ewr";
import { realtimeTools } from "@/lib/voice/tools/registry";
import { toolChipLabel } from "@/lib/voice/tool-labels";

// East West Rescue's alarm centre line, client line and hospital update call, working in the client's case system (the East West Rescue POC).

const ctx = (brief: Record<string, unknown>, language?: string): AgentContext => ({ callRef: "CALL-1900", channel: "BROWSER", today: "2026-12-09", weekday: "Wednesday", time: "15:00", brief, language: language ?? null });
const BRIEF = { client: "East West Rescue", local_time: "Wednesday 9 December 2026, afternoon in New Delhi", callback_promise: "a duty coordinator calls back within 15 minutes", local_emergency_number: "112 in India", _crm_url: "https://ewr.example/api/crm", _case_number: "EW-41812" };

describe("East West Rescue agents", () => {
  it("are API-only and have every tool they name, with readable labels", () => {
    expect(EWR_AGENTS).toHaveLength(3);
    for (const agent of EWR_AGENTS) {
      expect(getAgent(agent.id)?.id).toBe(agent.id);
      expect(agent.apiOnly).toBe(true);
      expect(agent.voice).toBe("eve");
      expect(listAgents().some((a) => a.id === agent.id)).toBe(false);
      expect(() => realtimeTools(agent.tools)).not.toThrow();
      expect(agent.tools).toContain("ewr_record_call");
      expect(agent.tools).toContain("end_call");
      for (const tool of agent.tools) expect(toolChipLabel(tool)).not.toMatch(/_/);
    }
    expect(ewrAlarmCentreAgent.direction).toBe("inbound");
    expect(ewrClientLineAgent.direction).toBe("inbound");
    expect(ewrHospitalUpdateAgent.direction).toBe("outbound");
  });

  it("every new tool carries the ewr_ prefix and at most ten inputs", () => {
    for (const tool of EWR_TOOLS) {
      expect(tool.name.startsWith("ewr_")).toBe(true);
      const shape = (tool.schema as unknown as { shape: Record<string, unknown> }).shape;
      expect(Object.keys(shape).length).toBeLessThanOrEqual(10);
    }
  });

  it("the alarm line greets in Hindi (Devanagari) and English, discloses the AI and the recording, and keeps the connector address out", () => {
    const prompt = ewrAlarmCentreAgent.instructions(ctx(BRIEF, "Hindi"));
    expect(prompt).toMatch(/मैं AI असिस्टेंट बोल रही हूँ, और यह कॉल रिकॉर्ड हो रही है/);
    expect(prompt).toMatch(/You're speaking with the AI assistant, and this call is recorded/);
    expect(prompt).toMatch(/Language for this call: Hindi/);
    expect(prompt).toMatch(/one one two/);
    expect(prompt).toMatch(/Wednesday 9 December 2026, afternoon in New Delhi/);
    expect(prompt).not.toContain("ewr.example");
    expect(prompt).not.toContain("EW-41812");
    expect(prompt).toMatch(/Never say or imply that the team is busy, closed, asleep or away/);
  });

  it("without a chosen language the alarm line opens in English and offers Hindi", () => {
    const prompt = ewrAlarmCentreAgent.instructions(ctx(BRIEF));
    expect(prompt).toMatch(/Open in English with the one Hindi line/);
    expect(prompt).toMatch(/आप हिंदी में भी बात कर सकते हैं/);
    expect(ewrAlarmCentreAgent.instructions(ctx({ ...BRIEF, opening_language: "Hindi" }))).toMatch(/Language for this call: Hindi/);
  });

  it("the client line checks the client list first and never commits East West Rescue", () => {
    const prompt = ewrClientLineAgent.instructions(ctx(BRIEF));
    expect(prompt).toMatch(/NEVER open a case or give case information before ewr_verify_client returns known true/);
    expect(prompt).toMatch(/NEVER commit East West Rescue to a cost/);
    expect(prompt).not.toContain("ewr.example");
  });

  it("the hospital call confirms the hospital before naming the patient", () => {
    const prompt = ewrHospitalUpdateAgent.instructions(ctx({ ...BRIEF, hospital_to_reach: "Fortis Escorts Hospital, Jaipur" }));
    expect(prompt).toMatch(/NEVER name the patient before ewr_confirm_hospital returns confirmed true/);
    expect(prompt).toMatch(/hospital_to_reach: Fortis Escorts Hospital, Jaipur/);
    expect(prompt).toMatch(/क्या मेरी बात \[hospital_to_reach\] में हो रही है/);
    expect(prompt).not.toContain("EW-41812");
  });
});

describe("the caller check on the alarm line", () => {
  it("reads case numbers as heard, in English, romanised Hindi and Devanagari", () => {
    expect(caseDigits("EW-41827")).toBe("41827");
    expect(caseDigits("E W four one eight two seven")).toBe("41827");
    expect(caseDigits("E W chaar ek aath do saat")).toBe("41827");
    expect(caseDigits("ई डब्ल्यू चार एक आठ दो सात")).toBe("41827");
    expect(caseDigits("EW ४१८२७")).toBe("41827");
  });

  it("matches the patient on the surname, without titles, forgiving a garbled letter", () => {
    expect(nameWords("Ms Emily Carter")).toEqual(["emily", "carter"]);
    expect(patientNameMatches("Emily Carter", "Emily Carter")).toBe(true);
    expect(patientNameMatches("Miss Carter", "Emily Carter")).toBe(true);
    expect(patientNameMatches("Emilie Karter", "Emily Carter")).toBe(true);
    expect(patientNameMatches("Emily", "Emily Carter")).toBe(false);
    expect(patientNameMatches("Emily Watson", "Emily Carter")).toBe(false);
  });
});
