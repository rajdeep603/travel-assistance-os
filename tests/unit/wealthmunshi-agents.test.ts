import { describe, expect, it } from "vitest";
import { wealthMunshiCallbackAgent, wealthMunshiEveningLineAgent } from "@/lib/voice/agents/wealthmunshi";
import { getAgent, listAgents } from "@/lib/voice/agents/registry";
import type { AgentContext } from "@/lib/voice/agents/types";
import { realtimeTools } from "@/lib/voice/tools/registry";
import { toolChipLabel } from "@/lib/voice/tool-labels";

// Wealth Munshi's after-hours lead call-back and evening line, working in Wealth Munshi's own CRM (the Wealth Munshi POC).

const ctx = (brief: Record<string, unknown>, language?: string): AgentContext => ({ callRef: "CALL-1900", channel: "PHONE", today: "2026-12-03", weekday: "Thursday", time: "20:15", brief, language: language ?? null });
const BRIEF = {
  client: "Wealth Munshi",
  assistant_name: "Ananya",
  local_time: "Thursday 3 December 2026, 8:15 pm in Hyderabad",
  office: "Closed now. Office hours: Monday to Saturday, 9 am to 6 pm IST (closed on Sunday).",
  call_reason: "lead_callback",
  lead: { ref: "WM-3101", name: "Sandeep Reddy", address_as: "Sandeep", first_name: "Sandeep", lives_in: "Hyderabad", nri: false, interest: "Starting a SIP", asked_at: "a minute ago, at 8:14 pm", message: "SIPs for my daughter's education", relationship_manager: "Swetha R." },
  about: ["Wealth Munshi is a Hyderabad wealth-management firm founded in 2017."],
  rm_only: "Which fund, how much, returns, tax.",
  _crm_url: "https://wealthmunshi.example/api/crm",
  _collector_number: "+919800000000",
};

describe("Wealth Munshi agents", () => {
  it("are API-only, registered, and have every tool they name, with readable labels", () => {
    for (const agent of [wealthMunshiCallbackAgent, wealthMunshiEveningLineAgent]) {
      expect(getAgent(agent.id)?.id).toBe(agent.id);
      expect(agent.apiOnly).toBe(true);
      expect(agent.channels).toEqual(["PHONE", "BROWSER"]);
      expect(listAgents().some((a) => a.id === agent.id)).toBe(false);
      expect(() => realtimeTools(agent.tools)).not.toThrow();
      for (const tool of agent.tools) expect(toolChipLabel(tool)).not.toMatch(/_/);
    }
    expect(wealthMunshiCallbackAgent.direction).toBe("outbound");
    expect(wealthMunshiEveningLineAgent.direction).toBe("inbound");
  });

  it("the call-back confirms the person first, says the office has closed, and keeps the system addresses out", () => {
    const prompt = wealthMunshiCallbackAgent.instructions(ctx(BRIEF));
    expect(prompt).toMatch(/Hello, am I speaking with Sandeep\?/);
    expect(prompt).toMatch(/This is Ananya, Wealth Munshi's AI assistant/);
    expect(prompt).toMatch(/you asked Wealth Munshi for a call a minute ago, at 8:14 pm, about starting a SIP/);
    expect(prompt).toMatch(/I'm calling because you asked Wealth Munshi for a call a minute ago, at 8:14 pm, about starting a SIP\. This call is recorded\./);
    expect(prompt).not.toMatch(/office has closed|ఆఫీసు ఈ రోజుకి మూసేశారు|ऑफिस आज के लिए बंद/);
    expect(prompt).toMatch(/Never say that the office is closed/);
    expect(prompt).toMatch(/natural Indian accent/);
    expect(prompt).toMatch(/This call is recorded/);
    expect(prompt).toMatch(/with your relationship manager, Swetha R\./);
    expect(prompt).not.toContain("wealthmunshi.example");
    expect(prompt).not.toContain("+919800000000");
    expect(prompt).not.toMatch(/traveller/);
  });

  it("never advises: no fund picks, no returns, no PAN or OTP", () => {
    for (const prompt of [wealthMunshiCallbackAgent.instructions(ctx(BRIEF)), wealthMunshiEveningLineAgent.instructions(ctx({ ...BRIEF, lead: undefined }))]) {
      expect(prompt).toMatch(/not a SEBI-registered investment adviser/);
      expect(prompt).toMatch(/NEVER recommend a fund, a scheme or an amount, and NEVER quote, predict or promise returns/);
      expect(prompt).toMatch(/mutual fund investments are subject to market risks/);
      expect(prompt).toMatch(/NEVER ask for PAN, Aadhaar, bank details or OTPs/);
    }
  });

  it("Auto opens in Telugu and follows the caller; Telugu chosen stays in Telugu; a chosen language wins", () => {
    const auto = wealthMunshiCallbackAgent.instructions(ctx({ ...BRIEF, opening_language: "Telugu" }));
    expect(auto).toMatch(/Open in Telugu, the language most people here speak/);
    expect(auto).toContain("నేను Sandeep గారితో మాట్లాడుతున్నానా?");
    const telugu = wealthMunshiEveningLineAgent.instructions(ctx({ ...BRIEF, lead: undefined, opening_language: "Telugu", stay_in_opening_language: true }));
    expect(telugu).toMatch(/Speak Telugu throughout/);
    expect(telugu).toContain("Wealth Munshi కి కాల్ చేసినందుకు ధన్యవాదాలు");
    expect(wealthMunshiEveningLineAgent.instructions(ctx({ ...BRIEF, opening_language: "Telugu" }, "Hindi"))).toMatch(/Language for this call: Hindi/);
  });

  it("the evening line greets with the disclosure, logs clients' requests and records a caller before booking", () => {
    const prompt = wealthMunshiEveningLineAgent.instructions(ctx({ ...BRIEF, lead: undefined, call_reason: undefined }));
    expect(prompt).toMatch(/Thank you for calling Wealth Munshi\. I'm Ananya, Wealth Munshi's AI assistant, and this call is recorded/);
    expect(prompt).not.toMatch(/office has closed|ఆఫీసు ఈ రోజుకి మూసేశారు|ऑफिस आज के लिए बंद/);
    expect(prompt).toMatch(/existing_client_service/);
    expect(prompt).toMatch(/save_investor_profile with lead_ref null/);
  });
});
