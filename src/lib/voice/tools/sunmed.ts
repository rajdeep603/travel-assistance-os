import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { emailServiceFor } from "@/lib/services/email";
import { crmCall, CrmUnavailable } from "./crm-connector";
import { defineTool, type ToolContext, type VoiceTool } from "./types";

// ---------------------------------------------------------------------------
// Tools of SunMed International's lines (the SunMed POC), working in SunMed's
// own system of record through crmCall: the Cases list and each case's
// document library in SharePoint stay there. The overseas line places the
// caller first (a client insurer or assistance company, a US provider, or a
// patient's family) and reads a case's status with the minimum that caller
// may know; new requests become a new item in the Cases list; urgent ones go
// to the on-call coordinator. The claim follow-up call learns the patient and
// the claim only once the right office is on the line, and writes the answer
// and the promised date on the claim.
// Every tool takes a few plain-text inputs; SunMed's system parses them.
// ---------------------------------------------------------------------------

interface Brief {
  client?: string;
  callback_promise?: string;
  organisation_to_reach?: string;
  _crm_url?: string;
  /** The follow-up call: the claim it is about, and who is called (provider or payer). */
  _case_number?: string;
  _target?: string;
}

interface CallerOnCall {
  type: "client" | "provider" | "patient" | "unknown";
  organisation?: string | null;
  name?: string | null;
  role?: string | null;
}

interface State {
  brief: Brief;
  caller: CallerOnCall | null;
  office: { confirmed?: boolean; attempts?: number } | null;
  caseNumber: string | null;
}

async function stateOf(ctx: ToolContext): Promise<State> {
  const call = await prisma.call.findUnique({ where: { id: ctx.callId }, select: { outcome: true } });
  const outcome = (call?.outcome as Record<string, unknown> | null) ?? {};
  return {
    brief: (outcome.brief as Brief | undefined) ?? {},
    caller: (outcome.caller as CallerOnCall | undefined) ?? null,
    office: (outcome.office as State["office"] | undefined) ?? null,
    caseNumber: typeof outcome.sunmedCase === "string" ? outcome.sunmedCase : null,
  };
}

const SYSTEM_DOWN_LINE = { error: "SunMed's system isn't answering just now. Apologise, take the caller's name, organisation and call-back number, and say a SunMed coordinator will call them back within the hour. If it is a medical emergency, tell them to call the local emergency number now. Say nothing about any patient or case." };
const SYSTEM_DOWN_FOLLOWUP = { error: "SunMed's system isn't answering just now. Apologise for the trouble, say a SunMed claims coordinator will call back today, and end the call politely. Name no patient." };

async function system<T>(ctx: ToolContext, brief: Brief, action: string, args: Record<string, unknown>, down: { error: string }): Promise<T | { error: string }> {
  try {
    return await crmCall<T>(brief._crm_url, ctx.callRef, action, args);
  } catch (err) {
    if (err instanceof CrmUnavailable) {
      console.warn(`[sunmed] ${ctx.callRef} ${action}: ${err.message}`);
      return down;
    }
    throw err;
  }
}

/** "family", "daughter of the patient", "the patient himself" → a patient-side caller; "patient accounts" or "patient financial services" is a hospital office. */
export function isPatientSide(text: string | undefined): boolean {
  const t = (text ?? "").toLowerCase();
  if (/accounts?|financial|services?|billing|office|department|relations|cuentas|facturaci|servicios|faturamento|comptes/.test(t)) return false;
  return /patient|family|famil|relative|daughter|\bson\b|wife|husband|mother|father|spouse|hij[ao]|espos[ao]|madre|padre|paciente|filh[ao]|m[aã]e|\bpai\b|fille|fils|m[eè]re|p[eè]re|[eé]poux|[eé]pouse/.test(t);
}

// ---- the overseas line ----

export const sunmedIdentifyCallerTool = defineTool({
  name: "sunmed_identify_caller",
  description:
    "Place the caller before anything else is said about a case: check the organisation they call from against SunMed's client list (overseas insurers, assistance companies, cruise lines) and its provider list (US hospitals). Call it as soon as you have the organisation's name and the caller's name. For a patient or a family member, pass organisation 'patient' or 'family'. Returns the caller's type (client, provider, patient) or that the organisation is unknown, with what to do next.",
  schema: z.object({
    organisation: z.string().describe("The company or hospital they call from, as they named it; 'patient' or 'family' for a patient or a relative"),
    caller_name: z.string().describe("The caller's name"),
    caller_role: z.string().optional().describe("e.g. claims handler, case coordinator, patient accounts, daughter of the patient"),
  }),
  async execute(args, ctx) {
    const { brief, caller } = await stateOf(ctx);
    if (caller && caller.type !== "unknown") return { known: true, caller, note: "Already placed on this call." };
    if (isPatientSide(args.organisation) || isPatientSide(args.caller_role)) {
      const entry: CallerOnCall = { type: "patient", organisation: null, name: args.caller_name, role: args.caller_role ?? null };
      await ctx.setOutcome({ caller: entry as unknown as Prisma.InputJsonValue });
      return {
        known: true,
        caller: entry,
        next: "A patient or a relative. For anything about an existing case you need three things that must all match: the patient's full name, the patient's date of birth, and the name of their insurance or assistance company; then sunmed_case_status. For a new need, take the request with sunmed_new_request (the insurer's name goes in 'insurer').",
      };
    }
    const found = await system<{ caller: { type: "client" | "provider"; organisation: string; country?: string; city?: string; language?: string } | null }>(ctx, brief, "find_caller", { organisation: args.organisation, caller_name: args.caller_name, caller_role: args.caller_role ?? null }, SYSTEM_DOWN_LINE);
    if ("error" in found) return found;
    if (!found.caller) {
      await ctx.setOutcome({ caller: { type: "unknown", organisation: args.organisation, name: args.caller_name, role: args.caller_role ?? null } as Prisma.InputJsonValue });
      return {
        known: false,
        say: "This organisation is not among SunMed's clients or providers. Say politely that you can't help with case information on this line, say nothing about any patient (not even whether a case exists), and offer to take a message with a call-back number for a SunMed coordinator. Then sunmed_record_call (not_identified or message_taken) and end politely.",
      };
    }
    const entry: CallerOnCall = { type: found.caller.type, organisation: found.caller.organisation, name: args.caller_name, role: args.caller_role ?? null };
    await ctx.setOutcome({ caller: entry as unknown as Prisma.InputJsonValue });
    ctx.emit({ type: "provider", provider: entry.organisation });
    return {
      known: true,
      caller: entry,
      next:
        found.caller.type === "client"
          ? "A SunMed client. For a status: ask for their reference or the SunMed case number, or the patient's full name; then sunmed_case_status. For something new (a new case, an appointment, a second opinion, a cost estimate, an evacuation): take it with sunmed_new_request."
          : "A provider on SunMed's cases. They may hear only about their own account: ask for their account or invoice number, or the patient's full name and date of birth; then sunmed_case_status. A provider cannot open a request; take a message for the claims coordinators instead.",
    };
  },
});

export const sunmedCaseStatusTool = defineTool({
  name: "sunmed_case_status",
  description:
    "Read a case's status from SunMed's system for the caller you placed with sunmed_identify_caller. Pass the reference they gave (their own reference, a SunMed case number, or a provider's account or invoice number) and/or the patient's full name; for a patient or a relative also the patient's date of birth and their insurer. Returns only what this kind of caller may hear, or that nothing matches. Answer status questions only from what it returns.",
  schema: z.object({
    reference: z.string().optional().describe("The reference as given, e.g. the format ABC-12345 or SM-12345"),
    patient_name: z.string().optional().describe("The patient's first name and surname"),
    patient_date_of_birth: z.string().optional().describe("YYYY-MM-DD; needed for a patient or a relative"),
    insurer: z.string().optional().describe("For a patient or a relative: the patient's insurance or assistance company"),
  }),
  async execute(args, ctx) {
    const { brief, caller } = await stateOf(ctx);
    if (!caller || caller.type === "unknown") return { error: "The caller isn't placed yet. Use sunmed_identify_caller first; say nothing about any case until then." };
    if (!args.reference && !args.patient_name) return { error: "Ask for a reference or the patient's full name first." };
    if (caller.type === "patient" && (!args.patient_name || !args.patient_date_of_birth || !args.insurer)) {
      return { error: "For a patient or a relative you need all three: the patient's full name, date of birth, and their insurance or assistance company. Ask for what is missing." };
    }
    const res = await system<{ case: Record<string, unknown> | null; say?: string }>(
      ctx,
      brief,
      "case_status",
      { as: caller.type, organisation: caller.organisation ?? null, reference: args.reference ?? null, patient_name: args.patient_name ?? null, date_of_birth: args.patient_date_of_birth ?? null, client: args.insurer ?? null },
      SYSTEM_DOWN_LINE
    );
    if ("error" in res) return res;
    if (!res.case) return { found: false, say: res.say ?? "Nothing matches. Don't say whether any case exists; offer to take a message for a coordinator." };
    const number = typeof res.case.case_number === "string" ? res.case.case_number : null;
    if (number) await ctx.setOutcome({ sunmedCase: number });
    ctx.emit({ type: "member_file", memberNumber: number, topic: "status" });
    return { found: true, case: res.case };
  },
});

export const sunmedNewRequestTool = defineTool({
  name: "sunmed_new_request",
  description:
    "File a new request in SunMed's system for the coordinators: a new case (a patient admitted or about to be), a medical appointment, a second opinion, a cost estimate, a medical evacuation, or anything else a client or a patient's family asks SunMed to arrange. Collect the details one question at a time first. Returns the new case number to read back and what happens next. If it is urgent, it says to hand the call to the on-call coordinator.",
  schema: z.object({
    request_type: z.string().describe("In English: new case, appointment, second opinion, cost estimate, medical evacuation or other"),
    patient_name: z.string().describe("The patient's first name and surname"),
    details: z.string().describe("In English: what they need and why, e.g. 'cost estimates from two hospitals for a coronary bypass, planned for January'"),
    urgency: z.string().describe("In English: emergency, urgent or routine"),
    patient_date_of_birth: z.string().optional().describe("YYYY-MM-DD"),
    where: z.string().optional().describe("The hospital or the city where the patient is or wants care, e.g. 'Jackson Memorial Hospital, Miami'"),
    callback_phone: z.string().optional().describe("With the country code"),
    callback_email: z.string().optional(),
    their_reference: z.string().optional().describe("The client's own reference, as given"),
    insurer: z.string().optional().describe("For a patient or a relative: the patient's insurance or assistance company"),
  }),
  async execute(args, ctx) {
    const { brief, caller } = await stateOf(ctx);
    if (!caller || caller.type === "unknown") return { error: "The caller isn't placed yet. Use sunmed_identify_caller first." };
    if (caller.type === "provider") return { error: "A provider cannot open a request. Take a message for the claims coordinators (who, which account, what they need, a call-back number) and save it with sunmed_record_call (message_taken)." };
    const call = await prisma.call.findUnique({ where: { id: ctx.callId }, select: { language: true } });
    const res = await system<{ case: { number: string; spoken: string }; urgent?: boolean; next_steps?: string[]; say?: string }>(
      ctx,
      brief,
      "new_request",
      {
        as: caller.type,
        organisation: caller.organisation ?? null,
        client: args.insurer ?? null,
        caller_name: caller.name ?? null,
        request_type: args.request_type,
        patient_name: args.patient_name,
        patient_date_of_birth: args.patient_date_of_birth ?? null,
        details: args.details,
        urgency: args.urgency,
        where: args.where ?? null,
        callback_phone: args.callback_phone ?? null,
        callback_email: args.callback_email ?? null,
        client_reference: args.their_reference ?? null,
        language: call?.language ?? null,
      },
      SYSTEM_DOWN_LINE
    );
    if ("error" in res) return res;
    await ctx.setOutcome({ sunmedCase: res.case.number, sunmedRequest: { case_number: res.case.number, type: args.request_type, urgency: args.urgency, urgent: Boolean(res.urgent) } as Prisma.InputJsonValue });
    ctx.emit({ type: "case_opened", caseNumber: res.case.number });
    return res;
  },
});

const LINE_OUTCOMES = ["status_given", "request_filed", "urgent_handover", "message_taken", "not_identified"] as const;

export const sunmedRecordCallTool = defineTool({
  name: "sunmed_record_call",
  description: "Save how the call on SunMed's line ended: the outcome, what the caller wanted in a few English words, and any message for the coordinators with the call-back number. Call it once, before the goodbye.",
  schema: z.object({
    outcome: z.enum(LINE_OUTCOMES),
    question: z.string().describe("In English: what they wanted, in a few words"),
    notes: z.string().optional().describe("In English: a message for the coordinators, the call-back number, anything promised"),
  }),
  async execute(args, ctx) {
    const { brief, caller, caseNumber } = await stateOf(ctx);
    const who = caller?.organisation ?? (caller?.type === "patient" ? "A patient's family" : caller?.type === "unknown" ? "An unidentified caller" : "A caller");
    const what: Record<(typeof LINE_OUTCOMES)[number], string> = {
      status_given: `asked about ${caseNumber ?? "a case"}; status given from SunMed's system`,
      request_filed: `asked for a new request; filed as ${caseNumber ?? "a new item"} for the coordinators`,
      urgent_handover: `called about an urgent matter${caseNumber ? ` (${caseNumber})` : ""}; handed to the on-call coordinator`,
      message_taken: "left a message for the coordinators",
      not_identified: "could not be placed; nothing was disclosed",
    };
    const summary = `${who} ${what[args.outcome]}: ${args.question.replace(/[.\s]+$/, "")}.`;
    await ctx.setOutcome({ sunmedCall: { ...args, caller_type: caller?.type ?? "unknown", case_number: caseNumber, summary } as Prisma.InputJsonValue });
    ctx.emit({ type: "member_call", memberCall: { outcome: args.outcome } });
    void system(ctx, brief, "call_result", { outcome: args.outcome, caller_type: caller?.type ?? "unknown", question: args.question, notes: args.notes ?? null, case_number: caseNumber }, SYSTEM_DOWN_LINE).catch(() => undefined);
    return { saved: true, next: "Say goodbye, then end_call." };
  },
});

// ---- the claim follow-up call ----

export const sunmedConfirmOfficeTool = defineTool({
  name: "sunmed_confirm_office",
  description:
    "On a claim follow-up call: once the person who answered has said which organisation and office this is, check it is the one you were asked to reach. Only then does it return the patient and the claim to ask about. If it is not the right organisation, it returns nothing and you end the call without naming anyone.",
  schema: z.object({
    organisation: z.string().describe("The organisation as the person who answered named it"),
    person: z.string().optional().describe("Their name and office, if they gave it"),
  }),
  async execute(args, ctx) {
    const { brief, office } = await stateOf(ctx);
    if ((office?.attempts ?? 0) >= 2 && !office?.confirmed) return { confirmed: false, say: "This is not the office you were asked to reach. Apologise for the trouble and end the call. Name no patient." };
    const res = await system<{ confirmed: boolean; claim?: Record<string, unknown>; say?: string }>(ctx, brief, "followup_file", { case_number: brief._case_number ?? null, target: brief._target ?? null, organisation: args.organisation, person: args.person ?? null }, SYSTEM_DOWN_FOLLOWUP);
    if ("error" in res) return res;
    await ctx.setOutcome({ office: { confirmed: res.confirmed, attempts: (office?.attempts ?? 0) + 1, organisation: args.organisation, person: args.person ?? null } as Prisma.InputJsonValue, ...(res.confirmed && brief._case_number ? { sunmedCase: brief._case_number } : {}) });
    ctx.emit({ type: "identity", verified: res.confirmed, attempts: (office?.attempts ?? 0) + 1 });
    return res;
  },
});

const FOLLOWUP_RESULTS = ["documents_promised", "already_sent", "payment_scheduled", "in_review", "needs_something", "callback_arranged", "wrong_party", "no_answer"] as const;

export const sunmedRecordFollowupTool = defineTool({
  name: "sunmed_record_followup",
  description:
    "Save what the office said on the claim follow-up call, on the claim in SunMed's system: the result, their answer in a sentence, the date they promised, how they send it, who you spoke to and their reference. Call it once, before the goodbye (also when it was the wrong office or nobody could help).",
  schema: z.object({
    result: z.enum(FOLLOWUP_RESULTS),
    answer: z.string().describe("In English, one sentence: what they said"),
    promised_date: z.string().optional().describe("The date they gave, as YYYY-MM-DD if you can, else their words ('Friday')"),
    send_by: z.string().optional().describe("e-mail, upload, fax or bank transfer"),
    contact_name: z.string().optional(),
    their_reference: z.string().optional().describe("A reference they gave for the request or the payment"),
  }),
  async execute(args, ctx) {
    const { brief, office } = await stateOf(ctx);
    await ctx.setOutcome({ sunmedFollowup: args as Prisma.InputJsonValue, sunmedCall: { outcome: args.result, summary: `Claim follow-up call to ${brief.organisation_to_reach ?? "the office"}: ${args.answer.replace(/[.\s]+$/, "")}${args.promised_date ? `, promised for ${args.promised_date}` : ""}.` } as Prisma.InputJsonValue });
    ctx.emit({ type: "member_call", memberCall: { outcome: args.result } });
    // Nothing is written on the claim when the right office was never on the line.
    if (!office?.confirmed || args.result === "wrong_party" || args.result === "no_answer") return { saved: true, next: "Say goodbye, then end_call." };
    const res = await system<{ saved: boolean; say?: string }>(ctx, brief, "followup_result", { case_number: brief._case_number ?? null, ...args }, SYSTEM_DOWN_FOLLOWUP);
    if ("error" in res) return { saved: true, note: "Saved on the call; SunMed's system will take it from the call record.", next: "Say goodbye, then end_call." };
    return { saved: true, say: res.say ?? "Thank them and end the call politely.", next: "Say goodbye, then end_call." };
  },
});

export const sunmedSendInstructionsTool = defineTool({
  name: "sunmed_send_instructions",
  description: "E-mail the office how to send the documents for this claim (reply with the document attached, the SunMed case number in the subject). Offer it when they ask where to send something. Read the address back to them first.",
  schema: z.object({ to: z.string().describe("Their e-mail address, read back and confirmed") }),
  async execute(args, ctx) {
    const { brief, office } = await stateOf(ctx);
    if (!office?.confirmed) return { sent: false, reason: "Confirm the office first with sunmed_confirm_office." };
    const client = brief.client ?? "SunMed International";
    const caseNumber = brief._case_number ?? "";
    let sent = false;
    try {
      await emailServiceFor(args.to).send({
        to: args.to,
        subject: `${client}: documents for case ${caseNumber}`.trim(),
        text: `Thank you for your time on the phone.\n\nPlease reply to this e-mail with the documents attached, keeping the case number ${caseNumber} in the subject line. If the file is too large for e-mail, tell us and we will send a secure upload link.\n\n${client}, Claims Department (sent by the AI assistant; a coordinator reads every reply)`,
        fromName: `${client} Claims`,
      });
      sent = true;
    } catch (err) {
      console.warn(`[sunmed] ${ctx.callRef} instructions e-mail: ${err instanceof Error ? err.message.slice(0, 160) : "failed"}`);
    }
    await ctx.setOutcome({ instructionsSent: { to: args.to, sent } as Prisma.InputJsonValue });
    void system(ctx, brief, "send_instructions", { case_number: caseNumber, to: args.to, sent }, SYSTEM_DOWN_FOLLOWUP).catch(() => undefined);
    return sent ? { sent: true } : { sent: false, reason: "The e-mail could not be sent just now. Say a SunMed coordinator e-mails the instructions today." };
  },
});

export const SUNMED_TOOLS: VoiceTool[] = [sunmedIdentifyCallerTool, sunmedCaseStatusTool, sunmedNewRequestTool, sunmedRecordCallTool, sunmedConfirmOfficeTool, sunmedRecordFollowupTool, sunmedSendInstructionsTool] as VoiceTool[];
