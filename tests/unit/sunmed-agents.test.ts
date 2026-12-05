import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

// SunMed International's overseas line and claim follow-up call, working in SunMed's own SharePoint (the SunMed POC).
// The last block runs the tools against a running POC when SUNMED_POC_URL and SUNMED_POC_SECRET are set
// (its /api/sharepoint connector, signed like CareTrail signs it); it is skipped otherwise.

const state = vi.hoisted(() => ({ outcome: {} as Record<string, unknown> }));

vi.mock("@/lib/db", () => ({ prisma: { call: { findUnique: async () => ({ outcome: state.outcome, language: "English" }) } } }));
vi.mock("@/lib/services/email", () => ({ emailServiceFor: () => ({ send: async () => undefined }) }));
vi.mock("@/lib/voice/tools/crm-connector", () => {
  class CrmUnavailable extends Error {}
  return {
    CrmUnavailable,
    crmCall: async (url: string | undefined, callRef: string, action: string, args: Record<string, unknown> = {}) => {
      if (!url) throw new CrmUnavailable("no CRM on this call");
      const body = JSON.stringify({ id: `crm_${randomUUID()}`, action, call_ref: callRef, at: new Date().toISOString(), ...args });
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-CareTrail-Signature": `sha256=${createHmac("sha256", process.env.SUNMED_POC_SECRET ?? "").update(body).digest("hex")}` }, body });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) throw new CrmUnavailable(`HTTP ${res.status}`);
      return data;
    },
  };
});

import { getAgent, listAgents } from "@/lib/voice/agents/registry";
import { sunmedClaimFollowupAgent, sunmedOverseasLineAgent } from "@/lib/voice/agents/sunmed";
import type { AgentContext } from "@/lib/voice/agents/types";
import { realtimeTools } from "@/lib/voice/tools/registry";
import { isPatientSide, sunmedCaseStatusTool, sunmedConfirmOfficeTool, sunmedIdentifyCallerTool, sunmedNewRequestTool, sunmedRecordCallTool, sunmedRecordFollowupTool, SUNMED_TOOLS } from "@/lib/voice/tools/sunmed";
import type { ToolContext } from "@/lib/voice/tools/types";
import { toolChipLabel } from "@/lib/voice/tool-labels";

const ctx = (brief: Record<string, unknown>, language?: string): AgentContext => ({ callRef: "CALL-1900", channel: "BROWSER", today: "2026-12-08", weekday: "Tuesday", time: "11:30", brief, language: language ?? null });
const LINE_BRIEF = { client: "SunMed International", local_time: "Tuesday 8 December 2026, morning in Miami", callback_promise: "a SunMed coordinator calls back within one hour, 24/7", _crm_url: "https://sunmed.example/api/sharepoint" };
const FOLLOWUP_BRIEF = { client: "SunMed International", calling: "a hospital's billing office", organisation_to_reach: "Jackson Memorial Hospital", office: "Health Information and Billing", purpose: "documents still missing for a claim: operative report", _crm_url: "https://sunmed.example/api/sharepoint", _case_number: "SM-41167", _target: "provider" };

describe("SunMed agents", () => {
  it("are API-only, registered, and have every tool they name, with readable labels", () => {
    for (const agent of [sunmedOverseasLineAgent, sunmedClaimFollowupAgent]) {
      expect(getAgent(agent.id)?.id).toBe(agent.id);
      expect(agent.apiOnly).toBe(true);
      expect(agent.voice).toBe("eve");
      expect(listAgents().some((a) => a.id === agent.id)).toBe(false);
      expect(() => realtimeTools(agent.tools)).not.toThrow();
      for (const tool of agent.tools) expect(toolChipLabel(tool)).not.toMatch(/_/);
      expect(agent.tools).toContain("end_call");
    }
    expect(sunmedOverseasLineAgent.direction).toBe("inbound");
    expect(sunmedClaimFollowupAgent.direction).toBe("outbound");
  });

  it("every new tool carries the sunmed_ prefix and takes at most ten inputs", () => {
    for (const tool of SUNMED_TOOLS) {
      expect(tool.name).toMatch(/^sunmed_/);
      expect(Object.keys((tool.schema as unknown as { shape: Record<string, unknown> }).shape).length).toBeLessThanOrEqual(10);
    }
  });

  it("the overseas line discloses the AI and the recording in four languages and keeps the connector's address out", () => {
    const prompt = sunmedOverseasLineAgent.instructions(ctx(LINE_BRIEF));
    expect(prompt).toMatch(/You're speaking with SunMed's virtual assistant, an AI, and this call is recorded/);
    expect(prompt).toMatch(/una inteligencia artificial, y esta llamada se graba/);
    expect(prompt).toMatch(/uma inteligência artificial, e esta ligação é gravada/);
    expect(prompt).toMatch(/une intelligence artificielle, et cet appel est enregistré/);
    expect(prompt).not.toContain("sunmed.example");
    expect(prompt).toMatch(/Tuesday 8 December 2026, morning in Miami/);
    expect(prompt).toMatch(/NEVER say anything about a patient or a case before sunmed_identify_caller has placed the caller/);
    expect(prompt).toMatch(/Never say or imply that the office is closed/);
    expect(prompt).toMatch(/format examples only/);
  });

  it("the overseas line keeps to Spanish when the page chose it", () => {
    const prompt = sunmedOverseasLineAgent.instructions(ctx(LINE_BRIEF, "Spanish"));
    expect(prompt).toMatch(/Language for this call: Spanish \(usted, neutral Latin American\)/);
    expect(prompt).toMatch(/tool arguments stay in English/);
  });

  it("the follow-up call names no patient in its instructions and confirms the office first", () => {
    const prompt = sunmedClaimFollowupAgent.instructions(ctx(FOLLOWUP_BRIEF));
    expect(prompt).toMatch(/organisation_to_reach: Jackson Memorial Hospital/);
    expect(prompt).not.toContain("SM-41167");
    expect(prompt).not.toContain("sunmed.example");
    expect(prompt).toMatch(/NEVER name a patient before sunmed_confirm_office returns confirmed true/);
    expect(prompt).toMatch(/an AI, and this call is recorded/);
  });
});

describe("SunMed tools without the system", () => {
  it("recognise a patient-side caller in four languages", () => {
    expect(isPatientSide("family")).toBe(true);
    expect(isPatientSide("daughter of the patient")).toBe(true);
    expect(isPatientSide("soy la hija del paciente")).toBe(true);
    expect(isPatientSide("sou a filha")).toBe(true);
    expect(isPatientSide("la mère")).toBe(true);
    expect(isPatientSide("Seguros Andina del Pacífico")).toBe(false);
    expect(isPatientSide("claims handler")).toBe(false);
    expect(isPatientSide("patient accounts")).toBe(false);
    expect(isPatientSide("Patient Financial Services")).toBe(false);
  });

  const bare = (): ToolContext => ({ callId: "c1", callRef: "CALL-1900", conversationId: "v1", profileId: "p", channel: "BROWSER", caseId: null, patientId: null, setCase: async () => undefined, setOutcome: async (p) => void Object.assign(state.outcome, p), emit: () => undefined, actions: { hangup: async () => undefined, transfer: async () => ({ ok: false, message: "" }) } });

  it("say nothing about a case before the caller is placed, and fall back politely when the system is away", async () => {
    state.outcome = { brief: {} };
    expect(await sunmedCaseStatusTool.execute({ reference: "ANP-88213" }, bare())).toHaveProperty("error");
    expect(await sunmedNewRequestTool.execute({ request_type: "cost estimate", patient_name: "A B", details: "x", urgency: "routine" }, bare())).toHaveProperty("error");
    const down = (await sunmedIdentifyCallerTool.execute({ organisation: "Seguros Andina", caller_name: "Gabriela Ortiz" }, bare())) as { error?: string };
    expect(down.error).toMatch(/isn't answering/);
    expect(down.error).toMatch(/Say nothing about any patient or case/);
  });

  it("a relative needs the name, the date of birth and the insurer together", async () => {
    state.outcome = { brief: {} };
    const placed = (await sunmedIdentifyCallerTool.execute({ organisation: "family", caller_name: "Andrea Reid", caller_role: "daughter of the patient" }, bare())) as { caller: { type: string } };
    expect(placed.caller.type).toBe("patient");
    expect(await sunmedCaseStatusTool.execute({ patient_name: "Desmond Reid" }, bare())).toHaveProperty("error");
  });

  it("a wrong party on the follow-up call is recorded on the call only", async () => {
    state.outcome = { brief: { organisation_to_reach: "Jackson Memorial Hospital" } };
    const r = await sunmedRecordFollowupTool.execute({ result: "wrong_party", answer: "A private number answered" }, bare());
    expect(r).toMatchObject({ saved: true });
    expect((state.outcome.sunmedCall as { summary: string }).summary).toMatch(/Claim follow-up call to Jackson Memorial Hospital/);
  });
});

const POC = process.env.SUNMED_POC_URL;

describe.skipIf(!POC || !process.env.SUNMED_POC_SECRET)("SunMed tools against the POC's connector", () => {
  const run = (ref: string, brief: Record<string, unknown>): ToolContext => {
    state.outcome = { brief: { _crm_url: `${POC}/api/sharepoint`, ...brief } };
    return { callId: ref, callRef: ref, conversationId: "v1", profileId: "p", channel: "BROWSER", caseId: null, patientId: null, setCase: async () => undefined, setOutcome: async (p) => void Object.assign(state.outcome, p), emit: () => undefined, actions: { hangup: async () => undefined, transfer: async () => ({ ok: false, message: "call back" }) } };
  };
  const ref = () => `CALL-T${Math.floor(Math.random() * 90000 + 10000)}`;

  it("a client hears its own claim's status, and only its own", async () => {
    const c = run(ref(), {});
    const placed = (await sunmedIdentifyCallerTool.execute({ organisation: "Seguros Andina del Pacifico", caller_name: "Gabriela Ortiz", caller_role: "claims handler" }, c)) as { known: boolean; caller: { type: string; organisation: string } };
    expect(placed).toMatchObject({ known: true, caller: { type: "client", organisation: "Seguros Andina del Pacífico" } });
    const status = (await sunmedCaseStatusTool.execute({ reference: "A N P 8 8 2 1 3".replace(/ /g, "") }, c)) as { found: boolean; case: Record<string, unknown> };
    expect(status.found).toBe(true);
    expect(status.case.case_number).toBe("SM-41182");
    expect(JSON.stringify(status.case)).not.toMatch(/fracture|arthroplasty/i);
    // Another client's case, by its reference: nothing.
    const other = (await sunmedCaseStatusTool.execute({ reference: "CMI-7741" }, c)) as { found: boolean };
    expect(other.found).toBe(false);
    await sunmedRecordCallTool.execute({ outcome: "status_given", question: "Status of ANP-88213" }, c);
    expect((state.outcome.sunmedCall as { summary: string }).summary).toMatch(/Seguros Andina del Pacífico asked about SM-41182/);
  });

  it("a provider hears only about its own account; an unknown company gets nothing", async () => {
    const c = run(ref(), {});
    await sunmedIdentifyCallerTool.execute({ organisation: "Mount Sinai Medical Center", caller_name: "Karen", caller_role: "patient accounts" }, c);
    const status = (await sunmedCaseStatusTool.execute({ reference: "MS-INV-558210", patient_name: "Denise Campbell" }, c)) as { found: boolean; case: Record<string, unknown> };
    expect(status.found).toBe(true);
    expect(status.case).not.toHaveProperty("approved_by_you");
    expect(status.case).not.toHaveProperty("after_cost_containment");
    expect(await sunmedNewRequestTool.execute({ request_type: "other", patient_name: "Denise Campbell", details: "x", urgency: "routine" }, c)).toHaveProperty("error");

    const u = run(ref(), {});
    const unknown = (await sunmedIdentifyCallerTool.execute({ organisation: "Global Recovery Partners", caller_name: "Tom" }, u)) as { known: boolean };
    expect(unknown.known).toBe(false);
    expect(await sunmedCaseStatusTool.execute({ patient_name: "Rosa Elena Paredes" }, u)).toHaveProperty("error");
  });

  it("a client's new request becomes a new item; an urgent one from a family goes to the on-call coordinator", async () => {
    const c = run(ref(), {});
    await sunmedIdentifyCallerTool.execute({ organisation: "Istmo Assist", caller_name: "Laura Pineda" }, c);
    const made = (await sunmedNewRequestTool.execute({ request_type: "cost estimate", patient_name: "Ernesto Samudio", patient_date_of_birth: "1964-04-09", details: "cost estimates from two hospitals for a coronary bypass, planned for January", urgency: "routine", where: "Miami", callback_phone: "+507 555 0131", callback_email: "operaciones@istmoassist.example", their_reference: "IST-2310" }, c)) as { case: { number: string; spoken: string }; urgent: boolean };
    expect(made.case.number).toMatch(/^SM-\d{5}$/);
    expect(made.case.spoken).toMatch(/^S M, \d \d \d \d \d$/);
    expect(made.urgent).toBe(false);

    const f = run(ref(), {});
    await sunmedIdentifyCallerTool.execute({ organisation: "family", caller_name: "Andrea Reid", caller_role: "daughter of the patient" }, f);
    const urgent = (await sunmedNewRequestTool.execute({ request_type: "new case", patient_name: "Desmond Reid", patient_date_of_birth: "1952-06-22", details: "fell and broke his hip, in the emergency department, the hospital asks for a deposit", urgency: "emergency", where: "Jackson Memorial Hospital, Miami", callback_phone: "+1 876 555 0166", insurer: "Caribe Mutual" }, f)) as { urgent: boolean; say: string };
    expect(urgent.urgent).toBe(true);
    expect(urgent.say).toMatch(/hand_to_case_manager/);
  });

  it("the follow-up call gets the claim only from the right office, and writes the promise on it", async () => {
    const brief = { organisation_to_reach: "Jackson Memorial Hospital", _case_number: "SM-41167", _target: "provider" };
    const wrong = run(ref(), brief);
    const no = (await sunmedConfirmOfficeTool.execute({ organisation: "Tony's Pizza" }, wrong)) as { confirmed: boolean; claim?: unknown };
    expect(no.confirmed).toBe(false);
    expect(no.claim).toBeUndefined();

    const c = run(ref(), brief);
    const yes = (await sunmedConfirmOfficeTool.execute({ organisation: "Jackson Memorial, Health Information and Billing", person: "Monica" }, c)) as { confirmed: boolean; claim: Record<string, unknown> };
    expect(yes.confirmed).toBe(true);
    expect(yes.claim.patient).toBe("Mateo Villalobos");
    const saved = await sunmedRecordFollowupTool.execute({ result: "documents_promised", answer: "They e-mail the operative report by Friday", promised_date: "Friday", send_by: "e-mail", contact_name: "Monica", their_reference: "HIM-20417" }, c);
    expect(saved).toMatchObject({ saved: true });
  });
});
