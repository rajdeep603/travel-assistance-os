import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { dobMatches, parseDob } from "./collections";
import { crmCall, CrmUnavailable } from "./crm-connector";
import { editDistance } from "./tpa";
import { defineTool, type ToolContext, type VoiceTool } from "./types";

// ---------------------------------------------------------------------------
// Tools of East West Rescue's lines (the East West Rescue POC), working in
// the client's case system ("CareTrack (demo)" there) through crmCall:
//  - the alarm centre line opens a case from a caller's request and answers
//    status questions after a check (case number + patient name or date of birth);
//  - the client line checks the calling company against the client list,
//    opens the case it refers under its own reference and gives the status
//    of that company's own cases;
//  - the hospital update call confirms the hospital before the patient is
//    named, then writes the update onto the case.
// Inputs are few and in plain words (the voice model drops fields from long
// structured tools); the client's system parses them.
// ---------------------------------------------------------------------------

interface Brief {
  _crm_url?: string;
  _collector_number?: string;
  /** The hospital update call: the case it is about. */
  _case_number?: string;
  callback_promise?: string;
  emergency_promise?: string;
}

interface Check {
  verified?: boolean;
  attempts?: number;
  locked?: boolean;
  case_number?: string;
}

interface ClientOnCall {
  name: string;
  caller: string;
  known: boolean;
}

interface State {
  brief: Brief;
  check: Check;
  client: ClientOnCall | null;
  hospital: { confirmed?: boolean; contact?: string } | null;
}

async function stateOf(ctx: ToolContext): Promise<State> {
  const call = await prisma.call.findUnique({ where: { id: ctx.callId }, select: { outcome: true } });
  const outcome = (call?.outcome as Record<string, unknown> | null) ?? {};
  return {
    brief: (outcome.brief as Brief | undefined) ?? {},
    check: (outcome.identity as Check | undefined) ?? {},
    client: (outcome.insurer as ClientOnCall | undefined) ?? null,
    hospital: (outcome.hospitalConfirmed as State["hospital"] | undefined) ?? null,
  };
}

const DOWN = { error: "The case system isn't answering just now. Apologise, take the caller's name and phone number, and say a duty coordinator of East West Rescue calls back within 15 minutes. If it is an emergency, tell them to call the local emergency number (112 in India) or go to the nearest emergency room now." };
const DOWN_HOSPITAL = { error: "The case system isn't answering just now. Apologise, say East West Rescue's coordinator will call the hospital back shortly, and end politely. Say nothing about any patient." };

async function system<T>(ctx: ToolContext, brief: Brief, action: string, args: Record<string, unknown>, down: { error: string } = DOWN): Promise<T | { error: string }> {
  try {
    return await crmCall<T>(brief._crm_url, ctx.callRef, action, args);
  } catch (err) {
    if (err instanceof CrmUnavailable) {
      console.warn(`[ewr] ${ctx.callRef} ${action}: ${err.message}`);
      return down;
    }
    throw err;
  }
}

const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "shri", "smt", "sri", "kumari", "herr", "frau", "monsieur", "madame", "ji"]);

/** Lower-case letters only, accents and titles dropped. */
export function nameWords(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z\s'-]/g, " ")
    .split(/[\s'-]+/)
    .filter((w) => w.length > 1 && !TITLES.has(w));
}

const close = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 4 && editDistance(a, b) <= (Math.max(a.length, b.length) >= 7 ? 2 : 1));

/** A family member says "Emily Carter" or "Miss Carter": the surname must be there (the case number is the other factor); a phone line garbles a letter or two. */
export function patientNameMatches(given: string, record: string): boolean {
  const g = nameWords(given);
  const r = nameWords(record);
  if (!g.length || !r.length) return false;
  if (close(g.join(""), r.join(""))) return true;
  const surname = r[r.length - 1];
  return g.some((w) => close(w, surname));
}

/** "EW-41827", "E W four one eight two seven", "ई डब्ल्यू चार एक आठ दो सात" → the digits. */
const DIGIT_WORDS: Record<string, string> = {
  zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  shunya: "0", sunya: "0", ek: "1", do: "2", teen: "3", tin: "3", char: "4", chaar: "4", paanch: "5", panch: "5", chhah: "6", chhe: "6", cheh: "6", saat: "7", sat: "7", aath: "8", ath: "8", nau: "9",
  "शून्य": "0", "एक": "1", "दो": "2", "तीन": "3", "चार": "4", "पाँच": "5", "पांच": "5", "छह": "6", "छः": "6", "सात": "7", "आठ": "8", "नौ": "9",
};
const DEVANAGARI_DIGITS = "०१२३४५६७८९";
export function caseDigits(input: string | undefined): string {
  if (!input) return "";
  return input
    .toLowerCase()
    .replace(/[०-९]/g, (d) => String(DEVANAGARI_DIGITS.indexOf(d)))
    .split(/[^a-z0-9ऀ-ॿ]+/)
    .map((t) => (/^\d+$/.test(t) ? t : DIGIT_WORDS[t] ?? ""))
    .join("");
}

// ---- the alarm centre line ----

export const ewrOpenCaseTool = defineTool({
  name: "ewr_open_case",
  description:
    "Open a new case in East West Rescue's case system for a caller's request on the alarm centre line, once you have: who is calling and a call-back number, the patient (name, and age and nationality if known), where they are, what happened, what is needed, and who pays if the caller knows. Pass every field in plain English words. Returns the case number to read back and what happens next. Never use it for a life-threatening emergency before you have told them to call the local emergency number.",
  schema: z.object({
    caller: z.string().describe("Caller's name, then role and place, e.g. 'Rakesh Bisht, duty manager, Ganga Riverside Camp' or 'Emma Clarke, the patient's wife'"),
    callback_number: z.string().describe("The number to call back, with country code if given, as read back and confirmed"),
    patient: z.string().describe("The patient's full name"),
    patient_details: z.string().optional().describe("Age or date of birth (YYYY-MM-DD) and nationality, e.g. '30, Russian'"),
    where: z.string().describe("Where the patient is now: hotel, hospital or address, then the city and country, e.g. 'Ganga Riverside Camp, Shivpuri, Rishikesh, India'"),
    what_happened: z.string().describe("In English, in the caller's words, e.g. 'injured right shoulder while rafting one hour ago, strong pain, cannot move the arm'"),
    service_needed: z.string().describe("In English: doctor visit, hospital admission, road ambulance, air ambulance or evacuation, repatriation, medical escort, mortal remains, or other"),
    urgency: z.string().optional().describe("'emergency', 'urgent' or 'routine'"),
    payer: z.string().optional().describe("In English: the insurer or assistance company and policy number as given, or 'pays themselves', 'employer pays', 'not known'"),
    language: z.string().optional().describe("The language the caller speaks, e.g. Hindi"),
  }),
  async execute(args, ctx) {
    const { brief } = await stateOf(ctx);
    const res = await system<{ case?: { number: string; spoken: string }; next_step?: string; say?: string }>(ctx, brief, "open_case", args);
    if ("error" in res) return res;
    if (!res.case?.number) return { error: "The case could not be opened. Apologise and say a duty coordinator opens it and calls back within 15 minutes; make sure you have their number." };
    await ctx.setOutcome({ caseOpened: { case_number: res.case.number, incident: args.what_happened, care_type: args.service_needed } as Prisma.InputJsonValue });
    ctx.emit({ type: "case_opened", caseNumber: res.case.number });
    return { opened: true, ...res };
  },
});

export const ewrCheckCaseTool = defineTool({
  name: "ewr_check_case",
  description:
    "For a caller asking about an existing case: check them on the case number plus the patient's full name or date of birth, then get what may be said about the case. Call it once you have the case number and at least one of the two. Returns verified true with the case status, or verified false with what to do. Say nothing about any case or patient before it returns verified true. After two failed attempts it locks.",
  schema: z.object({
    case_number: z.string().describe("The case number as given, e.g. 'EW-41234' or 'E W four one two three four'"),
    patient_name: z.string().optional().describe("The patient's name as given"),
    date_of_birth: z.string().optional().describe("The patient's date of birth, YYYY-MM-DD"),
  }),
  async execute(args, ctx) {
    const { brief, check } = await stateOf(ctx);
    if (check.locked || (!check.verified && (check.attempts ?? 0) >= 2)) {
      return { verified: false, locked: true, say: "The check is locked after two attempts. Apologise, say that to protect the patient's details you can't go further on this call, and offer a call-back from a duty coordinator (take their name and number). Say nothing about any case." };
    }
    const digits = caseDigits(args.case_number);
    if (digits.length < 5) return { verified: false, reason: "That isn't a full case number. Ask for it again: E W, then five digits, one by one. This did not count as an attempt." };
    const dobGiven = args.date_of_birth ? parseDob(args.date_of_birth) : null;
    if (!args.patient_name?.trim() && !dobGiven) return { verified: false, reason: "Ask for the patient's full name or date of birth. This did not count as an attempt." };
    const found = await system<{ case: { number: string; patient_name: string; dob: string | null } | null }>(ctx, brief, "find_case", { case_number: digits });
    if ("error" in found) return found;
    const attempts = (check.attempts ?? 0) + 1;
    const nameOk = Boolean(found.case && args.patient_name && patientNameMatches(args.patient_name, found.case.patient_name));
    const dobOk = Boolean(found.case && args.date_of_birth && found.case.dob && dobMatches(args.date_of_birth, found.case.dob));
    const verified = Boolean(found.case) && (nameOk || dobOk);
    await ctx.setOutcome({ identity: { verified, attempts, locked: !verified && attempts >= 2, ...(verified ? { case_number: found.case!.number } : {}), by: "case_number" } as Prisma.InputJsonValue, identityVerified: verified });
    ctx.emit({ type: "identity", verified, attempts });
    void system(ctx, brief, "check_result", { verified, attempts, case_number: verified ? found.case!.number : null }).catch(() => undefined);
    if (!verified) {
      // Never say which detail failed, or whether the case exists.
      return attempts >= 2
        ? { verified: false, locked: true, say: "The details still don't match. Apologise, say that to protect the patient's details you can't go further on this call, and offer a call-back from a duty coordinator (take their name and number). Don't say which detail was wrong or whether the case exists." }
        : { verified: false, reason: "The details don't match the records. Don't say which one. Ask for the case number again, digit by digit, and the patient's full name or date of birth." };
    }
    const status = await system<Record<string, unknown>>(ctx, brief, "case_status", { case_number: found.case!.number });
    if ("error" in status) return status;
    await ctx.setOutcome({ statusGiven: { caseRef: found.case!.number } });
    return { verified: true, case: status };
  },
});

// ---- the client line ----

export const ewrVerifyClientTool = defineTool({
  name: "ewr_verify_client",
  description:
    "Check that the calling assistance company, insurer or corporate client is on East West Rescue's client list, first thing once you have the company's name and the caller's name. Returns known true (then take the referral or the status question), or what to do for a company that isn't on the list.",
  schema: z.object({
    company: z.string().describe("The company calling, as they named it"),
    caller_name: z.string().describe("The caller's name"),
  }),
  async execute(args, ctx) {
    const { brief, client } = await stateOf(ctx);
    if (client?.known) return { known: true, client: { name: client.name }, note: "Already checked on this call." };
    const found = await system<{ client: { name: string; type?: string; country?: string; reference_format?: string } | null }>(ctx, brief, "find_client", { company: args.company, caller: args.caller_name });
    if ("error" in found) return found;
    if (!found.client) {
      await ctx.setOutcome({ insurer: { name: args.company, caller: args.caller_name, known: false } as Prisma.InputJsonValue });
      return { known: false, say: "This company isn't on East West Rescue's client list. Say so politely, take the caller's name, company, number and e-mail, and say the duty coordinator calls them back to set the case up. If a patient needs help now, say care is never delayed: the coordinator calls within 15 minutes. Open nothing and give no case information. Then ewr_hand_to_duty_coordinator with a summary." };
    }
    await ctx.setOutcome({ insurer: { name: found.client.name, caller: args.caller_name, known: true } as Prisma.InputJsonValue });
    ctx.emit({ type: "provider", provider: found.client.name });
    return {
      known: true,
      client: found.client,
      next: "Thank them. A new referral: ask one at a time (skip what they already said) their own reference; the patient's full name, date of birth and nationality; where the patient is now (hospital or hotel, city, country); what happened; the service they ask East West Rescue to arrange and how urgent; whether they give a guarantee of payment now and for how much; the patient's phone if they have it. Then ewr_open_client_case. A status or cost question on a case they already have: ask their reference or the East West Rescue case number, then ewr_client_case_status.",
    };
  },
});

export const ewrOpenClientCaseTool = defineTool({
  name: "ewr_open_client_case",
  description:
    "Open the case a client company is referring, under their own reference, once ewr_verify_client returned known true and you have the details. Pass every field in plain English words. Returns the East West Rescue case number to read back and what happens next. It records what the client says about a guarantee of payment; it never commits East West Rescue to costs or acceptance.",
  schema: z.object({
    client_reference: z.string().describe("The client's own case reference, as read back and confirmed, e.g. 'AR-771204'"),
    patient: z.string().describe("The patient's full name"),
    patient_details: z.string().optional().describe("Date of birth (YYYY-MM-DD) or age, and nationality, e.g. '1968-02-11, German'"),
    where: z.string().describe("Where the patient is: hospital or hotel, city, country, e.g. 'SNM Hospital, Leh, India'"),
    what_happened: z.string().describe("In English, as the client gave it"),
    service_requested: z.string().describe("In English, the service and how urgent, e.g. 'air ambulance evacuation Leh to New Delhi, emergency' or 'medical monitoring and daily reports, routine'"),
    guarantee: z.string().optional().describe("What they said about the guarantee of payment, e.g. 'guarantee up to USD 5000' or 'to follow by e-mail'"),
    patient_phone: z.string().optional(),
    notes: z.string().optional().describe("Anything else the coordinator should know, in English"),
  }),
  async execute(args, ctx) {
    const { brief, client } = await stateOf(ctx);
    if (!client?.known) return { error: "Check the company first with ewr_verify_client (its name and the caller's name)." };
    const res = await system<{ case?: { number: string; spoken: string }; next_step?: string; say?: string }>(ctx, brief, "client_case", { company: client.name, handler: client.caller, ...args });
    if ("error" in res) return res;
    if (!res.case?.number) return { error: "The case could not be opened. Apologise and say the duty coordinator opens it and confirms by e-mail within 30 minutes." };
    await ctx.setOutcome({
      referral: { insurer: client.name, client_reference: args.client_reference, insured: args.patient, case_number: res.case.number, care_requested: args.service_requested.split(",")[0] } as Prisma.InputJsonValue,
      caseOpened: { case_number: res.case.number, incident: args.what_happened, care_type: args.service_requested } as Prisma.InputJsonValue,
    });
    ctx.emit({ type: "case_opened", caseNumber: res.case.number });
    return { opened: true, ...res };
  },
});

export const ewrClientCaseStatusTool = defineTool({
  name: "ewr_client_case_status",
  description:
    "For a verified client company asking about one of its own cases: the stage, the latest hospital update, expected discharge, fit to fly as the treating doctor said, the guarantee of payment on file and the cost estimate on file. Look it up by their own reference or the East West Rescue case number. Only that company's cases are returned.",
  schema: z.object({ reference: z.string().describe("Their own reference or the East West Rescue case number, as given") }),
  async execute(args, ctx) {
    const { brief, client } = await stateOf(ctx);
    if (!client?.known) return { error: "Check the company first with ewr_verify_client." };
    const res = await system<{ case: Record<string, unknown> | null; say?: string }>(ctx, brief, "client_cases", { company: client.name, reference: args.reference });
    if ("error" in res) return res;
    if (res.case?.case_number) await ctx.setOutcome({ statusGiven: { caseRef: String(res.case.case_number) } });
    return res;
  },
});

// ---- the hospital update call (outbound) ----

export const ewrConfirmHospitalTool = defineTool({
  name: "ewr_confirm_hospital",
  description:
    "On the hospital update call: record whether you have reached the right hospital and department, and who you are speaking with, BEFORE naming any patient. Returns the patient and what to ask when it is the right place; for a wrong number it returns nothing and you end politely without naming anyone.",
  schema: z.object({
    right_place: z.enum(["yes", "no"]).describe("'yes' only if the person confirmed the hospital named in the brief (and can help or put you through to the ward)"),
    contact: z.string().describe("Name and role of the person on the line, e.g. 'Sister Anita, ward 4B nurse'"),
  }),
  async execute(args, ctx) {
    const { brief } = await stateOf(ctx);
    if (!brief._case_number) return { error: "This call has no case. Apologise for the disturbance and end politely." };
    const confirmed = args.right_place === "yes";
    const res = await system<{ confirmed: boolean; patient?: Record<string, unknown>; ask_for?: string[]; report_to?: string }>(ctx, brief, "hospital_file", { case_number: brief._case_number, confirmed, contact: args.contact }, DOWN_HOSPITAL);
    if ("error" in res) return res;
    await ctx.setOutcome({ hospitalConfirmed: { confirmed, contact: args.contact } as Prisma.InputJsonValue, identityVerified: confirmed });
    if (!confirmed) return { confirmed: false, say: "Apologise for the disturbance, say nothing about any patient, then ewr_record_call (wrong_party), goodbye and end_call." };
    return { ...res, next: "Now name the patient and ask for today's update, one question at a time (see 'ask_for'). Then ewr_record_hospital_update." };
  },
});

export const ewrRecordHospitalUpdateTool = defineTool({
  name: "ewr_record_hospital_update",
  description:
    "Write the hospital's update onto the case: condition, what they said, the treating doctor, the plan, expected discharge, whether the treating doctor says the patient can fly, the current bill estimate, and whether the medical report will be e-mailed. Call it once after ewr_confirm_hospital returned confirmed true and you have the update. Plain English words; leave out what they didn't know.",
  schema: z.object({
    condition: z.string().describe("One word: stable, improving, deteriorating, critical or discharged"),
    update: z.string().describe("Two or three sentences in English: how the patient is today and treatment so far, as the hospital said it"),
    treating_doctor: z.string().optional().describe("e.g. 'Dr Rathore'"),
    plan: z.string().optional().describe("The plan for the next days, in English"),
    expected_discharge: z.string().optional().describe("As they said it, e.g. 'Friday 11 December' or 'in 3 to 4 days'"),
    fit_to_fly: z.string().optional().describe("What the treating doctor says about flying home, in English, if they said it"),
    bill_estimate: z.string().optional().describe("Amount and currency as said, e.g. 'INR 540000' or '5.4 lakh rupees'"),
    report_by_email: z.string().optional().describe("e.g. 'will send today' or 'needs a written request'"),
  }),
  async execute(args, ctx) {
    const { brief, hospital } = await stateOf(ctx);
    if (!hospital?.confirmed) return { error: "Confirm the hospital first with ewr_confirm_hospital; say nothing about the patient until then." };
    const res = await system<{ logged?: boolean; case?: { number: string }; say?: string }>(ctx, brief, "hospital_update", { case_number: brief._case_number, contact: hospital.contact ?? "the hospital", ...args }, DOWN_HOSPITAL);
    if ("error" in res) return res;
    await ctx.setOutcome({ medicalUpdate: { case_number: res.case?.number ?? brief._case_number ?? null, condition: args.condition.toLowerCase() } as Prisma.InputJsonValue });
    ctx.emit({ type: "medical_update", caseNumber: res.case?.number, condition: args.condition });
    return res;
  },
});

// ---- shared by the three lines ----

export const ewrHandToDutyCoordinatorTool = defineTool({
  name: "ewr_hand_to_duty_coordinator",
  description:
    "Pass the call to East West Rescue's duty coordinator with a summary: a life-threatening emergency (after telling the caller to call the local emergency number), the caller asks for a person, a complaint or dispute, a medical question, or anything you cannot do. It leaves a task in the case system and, on a phone line, connects the caller when a coordinator's number is set. Say what you are doing first.",
  schema: z.object({
    reason: z.enum(["emergency", "asked_for_person", "medical_question", "complaint", "cannot_help", "other"]),
    summary: z.string().describe("Two or three sentences in English: who is calling, the patient and place, what they need"),
    caller: z.string().optional().describe("Caller's name and role"),
    callback_number: z.string().optional(),
    case_number: z.string().optional().describe("The case number if there is one"),
  }),
  async execute(args, ctx) {
    const { brief } = await stateOf(ctx);
    await ctx.setOutcome({ handoff: { target: "case_manager", reason: args.reason, summary: args.summary, at: new Date().toISOString() } });
    ctx.emit({ type: "handoff", target: "case_manager", reason: args.reason, summary: args.summary });
    void system(ctx, brief, "handover", { reason: args.reason, summary: args.summary, caller: args.caller ?? null, callback_number: args.callback_number ?? null, case_number: args.case_number ? caseDigits(args.case_number) || args.case_number : null }).catch(() => undefined);
    if (ctx.channel === "PHONE" && brief._collector_number) {
      const result = await ctx.actions.transfer("collector", args.summary);
      if (result.ok) return { transferring: true, say: "Say you are connecting them to the duty coordinator now and that you have passed on a summary." };
      return { transferring: false, say: result.message };
    }
    const promise = args.reason === "emergency" ? brief.emergency_promise ?? "the duty coordinator and the duty doctor call back within 5 minutes" : brief.callback_promise ?? "a duty coordinator calls back within 15 minutes";
    return { transferring: false, say: `Say the duty coordinator has the summary and that ${promise}; make sure you have their phone number, and thank them.` };
  },
});

export const ewrRecordCallTool = defineTool({
  name: "ewr_record_call",
  description: "Save how the call ended, in English whatever the call's language: the outcome, what the caller wanted, and notes for the team. Call it once, before your goodbye and end_call.",
  schema: z.object({
    outcome: z.enum(["case_opened", "status_given", "emergency_escalated", "escalated", "callback_requested", "hospital_update_logged", "wrong_party", "not_verified", "client_unknown", "no_answer"]),
    caller_question: z.string().describe("What they called about, in a few English words"),
    notes: z.string().optional().describe("In English"),
  }),
  async execute(args, ctx) {
    // memberCall carries the outcome too, so the client's screens read every call the same way.
    await ctx.setOutcome({ ewrCall: args as Prisma.InputJsonValue, memberCall: { outcome: args.outcome, member_question: args.caller_question, notes: args.notes ?? null } as Prisma.InputJsonValue });
    ctx.emit({ type: "member_call", memberCall: args });
    return { saved: true };
  },
});

export const EWR_TOOLS: VoiceTool[] = [ewrOpenCaseTool, ewrCheckCaseTool, ewrVerifyClientTool, ewrOpenClientCaseTool, ewrClientCaseStatusTool, ewrConfirmHospitalTool, ewrRecordHospitalUpdateTool, ewrHandToDutyCoordinatorTool, ewrRecordCallTool] as VoiceTool[];
