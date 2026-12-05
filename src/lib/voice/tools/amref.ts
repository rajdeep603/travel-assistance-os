import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { dobMatches, parseDob } from "./collections";
import { crmCall, CrmUnavailable } from "./crm-connector";
import { fullNameMatches, nameWords } from "./hero";
import { defineTool, type ToolContext, type VoiceTool } from "./types";

// ---------------------------------------------------------------------------
// Tools of AMREF Flying Doctors' control-centre lines (the AMREF POC), working
// in the client's own CRM ("Microsoft Dynamics (demo)") through crmCall:
// cases, missions and memberships stay there. The first line opens the case
// with what the caller said and, when it is urgent, hands the call to the
// duty coordinator with a summary; routine status questions are answered from
// the case after a light check (case reference + who is calling), membership
// questions after member number + full name + date of birth. The AI never
// gives a medical opinion, a price or a promise of cover or of a flight.
// ---------------------------------------------------------------------------

interface Brief {
  client?: string;
  callback_promise?: string;
  urgent_promise?: string;
  _crm_url?: string;
  _collector_number?: string;
  /** The hospital call: the case it is about. */
  _case_number?: string;
}

interface CallState {
  brief: Brief;
  caseNumber: string | null;
  urgency: string | null;
  statusChecks: number;
  member: { verified?: boolean; attempts?: number; member_number?: string; locked?: boolean };
  hospitalConfirmed: boolean;
}

async function stateOf(ctx: ToolContext): Promise<CallState> {
  const call = await prisma.call.findUnique({ where: { id: ctx.callId }, select: { outcome: true } });
  const o = (call?.outcome as Record<string, unknown> | null) ?? {};
  const opened = o.caseOpened as { case_number?: string; urgency?: string } | undefined;
  return {
    brief: (o.brief as Brief | undefined) ?? {},
    caseNumber: opened?.case_number ?? null,
    urgency: opened?.urgency ?? null,
    statusChecks: typeof o.amrefStatusChecks === "number" ? o.amrefStatusChecks : 0,
    member: (o.identity as CallState["member"] | undefined) ?? {},
    hospitalConfirmed: o.amrefHospitalConfirmed === true,
  };
}

const DOWN_CALLER = {
  error:
    "The control centre's system isn't answering just now. Don't keep the caller waiting: if this is urgent, call amref_transfer_to_coordinator at once with what you have; otherwise take their name and number and say a coordinator calls them back shortly. Give no case number.",
};
const DOWN_HOSPITAL = { error: "The control centre's system isn't answering just now. Apologise, note what they told you, and say the duty coordinator will call the hospital back shortly." };

async function system<T>(ctx: ToolContext, brief: Brief, action: string, args: Record<string, unknown>, down: { error: string }): Promise<T | { error: string }> {
  try {
    return await crmCall<T>(brief._crm_url, ctx.callRef, action, args);
  } catch (err) {
    if (err instanceof CrmUnavailable) {
      console.warn(`[amref] ${ctx.callRef} ${action}: ${err.message}`);
      return down;
    }
    throw err;
  }
}

const DIGIT_WORDS: Record<string, string> = {
  zero: "0", oh: "0", o: "0", nought: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  // Swahili
  sifuri: "0", moja: "1", mbili: "2", tatu: "3", nne: "4", tano: "5", sita: "6", saba: "7", nane: "8", tisa: "9",
  // French
  "zéro": "0", un: "1", une: "1", deux: "2", trois: "3", quatre: "4", cinq: "5", sept: "7", huit: "8", neuf: "9",
};

/** "AFD-41184", "A F D four one one eight four", "M P mbili sifuri nne…" → the digits. */
export function amrefDigits(input: string | undefined | null): string {
  if (!input) return "";
  return input
    .toLowerCase()
    .split(/[^a-z0-9à-ÿ]+/)
    .map((t) => (/^\d+$/.test(t) ? t : (DIGIT_WORDS[t] ?? "")))
    .join("");
}

// ---- the first line ----

export const amrefOpenCaseTool = defineTool({
  name: "amref_open_case",
  description:
    "Open the case in the control centre's CRM (Microsoft Dynamics) with what the caller has told you: an evacuation or medical transfer request, a quote request, or a message for the team. For anything urgent call it as soon as you have the caller's name, a call-back number, where the patient is and what happened; you can call it again later on the same call to add details (it updates the same case). Returns the case number to read back, the urgency as graded, and what to do next. All text in English whatever the call's language.",
  schema: z.object({
    request_type: z.enum(["evacuation", "transfer", "quote", "general"]).describe("evacuation: someone needs to be flown or driven out now; transfer: a planned hospital-to-hospital move; quote: a price for a transfer or flight; general: a message for the team"),
    caller_name: z.string().describe("The caller's name as given"),
    callback_number: z.string().describe("The number to call them back on, with country code if they gave it"),
    caller_role: z.string().optional().describe("Who they are, in plain words: 'wife of the patient', 'nurse at Kisumu County Referral Hospital', 'case handler at an assistance company in Madrid', 'manager of a camp in the Maasai Mara', 'member'"),
    patient: z.string().optional().describe("The patient's name and age, e.g. 'Daniel Ochieng, 54'"),
    location: z.string().optional().describe("Where the patient is now: place, and the nearest airstrip or the hospital they are in"),
    what_happened: z.string().optional().describe("What happened and how the patient is now, in the caller's own words, in English. No interpretation."),
    destination: z.string().optional().describe("Where they want the patient taken, if they said"),
    payer: z.string().optional().describe("Who pays, if known: a membership number, an insurer or assistance company, self-pay"),
    urgency: z.enum(["red", "amber", "green"]).describe("red: life may be in danger now; amber: urgent, needs a coordinator soon; green: routine"),
  }),
  async execute(args, ctx) {
    const { brief, caseNumber } = await stateOf(ctx);
    const result = await system<{ case?: { number: string; spoken?: string; urgency?: string; updated?: boolean }; red_flags?: string[]; next?: string }>(ctx, brief, "open_case", { ...args, case_number: caseNumber }, DOWN_CALLER);
    if ("error" in result) return result;
    if (!result.case?.number) return { error: "The case could not be opened. If it is urgent, call amref_transfer_to_coordinator at once; otherwise say a coordinator calls them back shortly." };
    const urgency = (result.case.urgency ?? args.urgency).toLowerCase();
    await ctx.setOutcome({
      caseOpened: { case_number: result.case.number, incident: args.what_happened ?? args.request_type, care_type: args.request_type, urgency } as Prisma.InputJsonValue,
    });
    ctx.emit({ type: "case_opened", caseNumber: result.case.number, urgency });
    const urgent = urgency === "red" || urgency === "amber";
    return {
      opened: true,
      case: result.case,
      urgency,
      red_flags: result.red_flags ?? [],
      next: urgent
        ? "This is urgent. Tell the caller in one sentence that you are connecting them to the duty coordinator now, and call amref_transfer_to_coordinator immediately. Give the case number only if they ask; don't slow the transfer down."
        : (result.next ?? "Read the case number back slowly, letter by letter and digit by digit, and say what happens next."),
    };
  },
});

export const amrefCaseStatusTool = defineTool({
  name: "amref_case_status",
  description:
    "Look up an ongoing case or mission for a routine status question. A light check first: the case reference AND who is calling (their name and their organisation or relation to the patient) must fit the case. Returns the status to tell them, or matched false with what to say. Nothing about a case may be said unless it returns matched true. After two failed tries it locks.",
  schema: z.object({
    case_number: z.string().describe("The case reference as given, e.g. the format AFD-12345"),
    caller_name: z.string().describe("The caller's name"),
    caller_organisation: z.string().describe("Their organisation (hospital, insurer, assistance company, lodge) or their relation to the patient ('wife', 'son')"),
  }),
  async execute(args, ctx) {
    const { brief, statusChecks } = await stateOf(ctx);
    if (statusChecks >= 2) return { matched: false, locked: true, say: "You can't confirm anything on this call. Apologise, take their name and number, and say a coordinator calls them back; then amref_record_call (not_verified)." };
    const digits = amrefDigits(args.case_number);
    if (digits.length !== 5) return { matched: false, reason: "That isn't a full case reference. Ask for it again: the letters A F D, then five digits. This did not count as a try." };
    const res = await system<{ matched: boolean; case?: Record<string, unknown> }>(ctx, brief, "case_status", { case_number: `AFD-${digits}`, caller_name: args.caller_name, caller_organisation: args.caller_organisation }, DOWN_CALLER);
    if ("error" in res) return res;
    if (!res.matched || !res.case) {
      const tries = statusChecks + 1;
      await ctx.setOutcome({ amrefStatusChecks: tries });
      return tries >= 2
        ? { matched: false, locked: true, say: "The details still don't fit a case. Don't say whether the case exists. Apologise, take their name and number, and say a coordinator calls them back; then amref_record_call (not_verified)." }
        : { matched: false, reason: "The reference and the caller don't fit a case on file. Don't say whether the case exists or which detail was wrong. Ask for the case reference again, digit by digit, and their organisation." };
    }
    await ctx.setOutcome({ statusGiven: { caseRef: String(res.case.number ?? `AFD-${digits}`) } });
    ctx.emit({ type: "case_status", caseNumber: res.case.number });
    return { matched: true, case: res.case, say: "Tell them where it stands in two short sentences, from 'status' and 'timing' only. No medical detail beyond what is written there, no promise of a time that isn't there." };
  },
});

export const amrefCheckMembershipTool = defineTool({
  name: "amref_check_membership",
  description:
    "Answer a membership question from the member's record: is the cover active, which plan, where it applies, until when. Three factors first: the member number (two letters and six digits, e.g. the format MP-123456), the member's full name, and their date of birth. Call it once you have all three. Returns verified true with the membership, or verified false with what to do. After two failed attempts it locks. Never used to delay an emergency: an urgent request is opened and transferred first.",
  schema: z.object({
    member_number: z.string().describe("The member number as given"),
    full_name: z.string().describe("The member's first name and surname"),
    date_of_birth: z.string().describe("YYYY-MM-DD"),
  }),
  async execute(args, ctx) {
    const { brief, member } = await stateOf(ctx);
    if (member.locked || (!member.verified && (member.attempts ?? 0) >= 2)) {
      return { verified: false, locked: true, say: "The membership check is locked after two attempts. Apologise, say the membership team calls them back, take their number, and say nothing about any membership." };
    }
    const digits = amrefDigits(args.member_number);
    if (digits.length !== 6) return { verified: false, reason: "That isn't a full member number. Ask again: two letters, then six digits. This did not count as an attempt." };
    if (nameWords(args.full_name).length < 2) return { verified: false, reason: "Ask for the member's first name and surname. This did not count as an attempt." };
    if (!parseDob(args.date_of_birth)) return { verified: false, reason: "Ask for the date of birth again: day, month and year. This did not count as an attempt." };
    const found = await system<{ member: { number: string; name: string; dob: string } | null }>(ctx, brief, "find_member", { digits, given: args.member_number }, DOWN_CALLER);
    if ("error" in found) return found;
    const m = found.member;
    const attempts = (member.attempts ?? 0) + 1;
    const checks = { number: Boolean(m), name: Boolean(m && fullNameMatches(args.full_name, m.name)), dob: Boolean(m && dobMatches(args.date_of_birth, m.dob)) };
    const verified = checks.number && checks.name && checks.dob;
    await ctx.setOutcome({ identity: (verified ? { verified: true, attempts, member_number: m!.number, checks } : { verified: false, attempts, locked: attempts >= 2, checks }) as Prisma.InputJsonValue, identityVerified: verified });
    ctx.emit({ type: "identity", verified, attempts });
    void system(ctx, brief, "identity_result", { verified, attempts, checks, member_number: verified ? m!.number : null, given: args.member_number }, DOWN_CALLER).catch(() => undefined);
    if (!verified) {
      return attempts >= 2
        ? { verified: false, locked: true, say: "The details still don't match. Don't say which one. Apologise, say the membership team calls them back, and take their number. Say nothing about any membership." }
        : { verified: false, reason: "The details don't match the membership records. Don't say which one. Ask for all three again, slowly: the member number, the full name, the date of birth." };
    }
    const file = await system<{ membership?: Record<string, unknown> }>(ctx, brief, "member_file", { member_number: m!.number }, DOWN_CALLER);
    if ("error" in file) return file;
    return { verified: true, membership: file.membership ?? null, say: "Answer their question from 'membership' only, in two short sentences. Whether a particular evacuation is covered is decided by the control centre's team, not by you: say so if they ask." };
  },
});

export const amrefTransferToCoordinatorTool = defineTool({
  name: "amref_transfer_to_coordinator",
  description:
    "Hand the call to the duty coordinator in the control centre, with a summary: every red or amber request right after amref_open_case, and whenever the caller asks for a person, is in distress, complains, or needs a decision you cannot make. Say in one sentence what you are doing first. The summary is what the coordinator sees and hears before taking over.",
  schema: z.object({
    reason: z.enum(["emergency", "urgent_request", "asked_for_person", "distress", "complaint", "cannot_help"]),
    summary: z.string().describe("In English, three short sentences at most: who is calling and their number; who the patient is and where; what happened and what they ask for"),
  }),
  async execute(args, ctx) {
    const { brief, caseNumber } = await stateOf(ctx);
    await ctx.setOutcome({ handoff: { target: "duty_coordinator", reason: args.reason, summary: args.summary, at: new Date().toISOString() } });
    ctx.emit({ type: "handoff", target: "duty_coordinator", reason: args.reason, summary: args.summary });
    void system(ctx, brief, "handover", { case_number: caseNumber, reason: args.reason, summary: args.summary, channel: ctx.channel }, DOWN_CALLER).catch(() => undefined);
    if (ctx.channel === "PHONE" && brief._collector_number) {
      const result = await ctx.actions.transfer("collector", args.summary);
      if (result.ok) return { transferring: true, say: "Say you are connecting them to the duty coordinator now, that the coordinator already has the details, and to stay on the line." };
      return { transferring: false, say: `${result.message} Say the duty coordinator has the details on screen and ${brief.urgent_promise ?? "calls them back within minutes on the number they gave"}; confirm the number. Then amref_record_call, a short goodbye and end_call.` };
    }
    return {
      transferring: false,
      say: `Say the duty coordinator has the details on screen now and ${brief.urgent_promise ?? "calls them back within minutes on the number they gave"}; confirm that number once. Then amref_record_call, a short goodbye and end_call: nobody else joins this line.`,
    };
  },
});

const CALL_OUTCOMES = ["urgent_transferred", "case_opened", "quote_requested", "status_given", "membership_answered", "message_taken", "not_verified", "wrong_number"] as const;

export const amrefRecordCallTool = defineTool({
  name: "amref_record_call",
  description: "Save how the call ended in the control centre's CRM: the outcome, what the caller wanted, and a short summary in English. Call it once on every call, before your goodbye (on a transfer: right after amref_transfer_to_coordinator).",
  schema: z.object({
    outcome: z.enum(CALL_OUTCOMES),
    caller_request: z.string().describe("What the caller wanted, in a few English words"),
    summary: z.string().describe("Two sentences in English: who called about whom and where, and what was done"),
    call_language: z.string().optional().describe("The language the caller spoke: English, Swahili, French…"),
  }),
  async execute(args, ctx) {
    const { brief, caseNumber } = await stateOf(ctx);
    await ctx.setOutcome({ amrefCall: { ...args, case_number: caseNumber } as Prisma.InputJsonValue });
    ctx.emit({ type: "amref_call", outcome: args.outcome });
    void system(ctx, brief, "call_outcome", { ...args, case_number: caseNumber }, DOWN_CALLER).catch(() => undefined);
    return { saved: true };
  },
});

// ---- the call to a hospital ----

export const amrefLogHospitalUpdateTool = defineTool({
  name: "amref_log_hospital_update",
  description:
    "On the call to a referring or receiving hospital: save what the hospital told you on the case, once the right hospital and department are confirmed. For a receiving hospital: whether the bed is confirmed, the ward and the accepting doctor. For a referring hospital: how the patient is now, in their words. All text in English. Returns what to tell them next.",
  schema: z.object({
    right_party: z.enum(["yes", "no"]).describe("yes once the person confirmed the hospital (and department) named in the brief"),
    bed_confirmed: z.enum(["yes", "no", "pending", "not_asked"]).describe("The receiving hospital's answer on the bed"),
    ward: z.string().optional().describe("Ward or unit, e.g. 'ICU', 'HDU bed 4'"),
    accepting_doctor: z.string().optional().describe("The doctor accepting or treating, as named"),
    patient_status: z.string().optional().describe("How the patient is now, in the hospital's words, in English. No interpretation."),
    contact_name: z.string().optional().describe("Who you spoke to and their role"),
    callback_number: z.string().optional().describe("A direct number for the control centre to call back"),
    notes: z.string().optional().describe("Anything else the duty coordinator should know, in English"),
  }),
  async execute(args, ctx) {
    const { brief } = await stateOf(ctx);
    if (args.right_party !== "yes") return { saved: false, say: "You haven't reached the right hospital or department. Give no patient details. Apologise for the disturbance, then amref_record_hospital_call (wrong_party) and end_call." };
    await ctx.setOutcome({ amrefHospitalConfirmed: true, amrefHospitalUpdate: args as unknown as Prisma.InputJsonValue });
    const res = await system<{ logged?: boolean; say?: string }>(ctx, brief, "hospital_update", { case_number: brief._case_number ?? null, ...args }, DOWN_HOSPITAL);
    if ("error" in res) return res;
    ctx.emit({ type: "hospital_update", caseNumber: brief._case_number ?? null, bed: args.bed_confirmed });
    return { saved: true, say: res.say ?? "Thank them and say the duty coordinator has the update on the case now." };
  },
});

const HOSPITAL_OUTCOMES = ["bed_confirmed", "bed_declined", "bed_pending", "status_received", "callback_arranged", "wrong_party", "no_answer"] as const;

export const amrefRecordHospitalCallTool = defineTool({
  name: "amref_record_hospital_call",
  description: "Save how the call to the hospital ended, with a short summary in English. Call it once on every call, before your goodbye.",
  schema: z.object({
    outcome: z.enum(HOSPITAL_OUTCOMES),
    summary: z.string().describe("Two sentences in English: who you reached and what they said"),
  }),
  async execute(args, ctx) {
    const { brief } = await stateOf(ctx);
    await ctx.setOutcome({ amrefHospitalCall: { ...args, case_number: brief._case_number ?? null } as Prisma.InputJsonValue });
    ctx.emit({ type: "amref_hospital_call", outcome: args.outcome });
    void system(ctx, brief, "call_outcome", { ...args, case_number: brief._case_number ?? null, line: "hospital" }, DOWN_HOSPITAL).catch(() => undefined);
    return { saved: true };
  },
});

export const AMREF_TOOLS: VoiceTool[] = [
  amrefOpenCaseTool,
  amrefCaseStatusTool,
  amrefCheckMembershipTool,
  amrefTransferToCoordinatorTool,
  amrefRecordCallTool,
  amrefLogHospitalUpdateTool,
  amrefRecordHospitalCallTool,
] as VoiceTool[];
