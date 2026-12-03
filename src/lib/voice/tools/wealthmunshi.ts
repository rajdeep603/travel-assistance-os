import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { crmCall, CrmUnavailable } from "./crm-connector";
import { defineTool, type ToolContext } from "./types";

// ---------------------------------------------------------------------------
// Tools of Wealth Munshi's lead call-back and evening line (the Wealth Munshi
// POC), working in Wealth Munshi's own CRM through crmCall: leads, discovery
// calls and WhatsApp messages stay there. The call-back knows its lead from
// the brief (brief.lead.ref); the evening line records the caller as a new
// lead first (save_investor_profile with lead_ref null) and keeps the returned
// reference on the call (outcome.lead.ref) for the later steps. Inputs are
// plain strings where a list would do (goals, questions): the voice model
// drops fields from long structured inputs, and the CRM splits them.
// ---------------------------------------------------------------------------

interface Brief {
  client?: string;
  callback_promise?: string;
  lead?: { ref?: string; name?: string } | null;
  _crm_url?: string;
  _collector_number?: string;
}

interface LeadOnCall {
  ref?: string;
  name?: string;
  address_as?: string | null;
}

async function stateOf(ctx: ToolContext): Promise<{ brief: Brief; lead: LeadOnCall | null; profileSaved: boolean }> {
  const call = await prisma.call.findUnique({ where: { id: ctx.callId }, select: { outcome: true } });
  const outcome = (call?.outcome as Record<string, unknown> | null) ?? {};
  return { brief: (outcome.brief as Brief | undefined) ?? {}, lead: (outcome.lead as LeadOnCall | undefined) ?? null, profileSaved: Boolean(outcome.investorProfile) };
}

/** Seen live (in Telugu): the agent said it was saving the profile and booked without calling the tool. */
const SAVE_FIRST =
  "You haven't saved what they told you yet. Call save_investor_profile now (goals, lives_in, investing_now, monthly_amount or lump_sum, horizon, questions_for_rm), without saying so, and carry on.";

/** The lead this call works on: the one saved on the call, else the brief's (call-back). */
const leadRefOf = (brief: Brief, lead: LeadOnCall | null): string | null => lead?.ref ?? (typeof brief.lead?.ref === "string" && brief.lead.ref ? brief.lead.ref : null);

const SYSTEM_DOWN = {
  error:
    "Wealth Munshi's CRM isn't answering just now. Apologise briefly, make sure you have their name and mobile number, and say a relationship manager will call them at half past nine tomorrow morning to fix the discovery call. Don't promise a time.",
};

async function system<T>(ctx: ToolContext, brief: Brief, action: string, args: Record<string, unknown>): Promise<T | { error: string }> {
  try {
    return await crmCall<T>(brief._crm_url, ctx.callRef, action, args);
  } catch (err) {
    if (err instanceof CrmUnavailable) {
      console.warn(`[wealthmunshi] ${ctx.callRef} ${action}: ${err.message}`);
      return SYSTEM_DOWN;
    }
    throw err;
  }
}

async function requireLead(ctx: ToolContext): Promise<{ brief: Brief; leadRef: string; profileSaved: boolean } | { error: string }> {
  const { brief, lead, profileSaved } = await stateOf(ctx);
  const leadRef = leadRefOf(brief, lead);
  if (!leadRef) return { error: "There's no lead on this call yet. Ask for their name and the mobile number on WhatsApp (read it back), call save_investor_profile with lead_ref null, then try again." };
  return { brief, leadRef, profileSaved };
}

export const saveInvestorProfileTool = defineTool({
  name: "save_investor_profile",
  description:
    "Record the person in Wealth Munshi's CRM with what they told you. On the call-back, use the lead_ref from the brief's lead; on the evening line, the first time use lead_ref null with their name and the mobile number they confirmed (a new lead is created and its reference kept on the call). Call it once discovery is done, and again only if something important changes. Everything in English; amounts as rough ranges in words they used.",
  schema: z.object({
    lead_ref: z.string().nullable().describe("The brief's lead.ref (WM-…) on a call-back; null on the evening line the first time"),
    name: z.string().optional().describe("Full name as given"),
    phone: z.string().optional().describe("Mobile number on WhatsApp as confirmed, with the country code if abroad, e.g. '+971 50 123 4567'"),
    lives_in: z.string().optional().describe("City and country, e.g. 'Gachibowli, Hyderabad', 'Dubai, UAE', 'Dallas, USA'"),
    occupation: z.string().optional().describe("e.g. 'IT professional', 'doctor', 'business owner'"),
    goals: z.string().optional().describe("Comma-separated, e.g. 'child education, retirement', 'buying a home', 'growing wealth', 'saving tax'"),
    investing_now: z.string().optional().describe("What they invest in today, e.g. 'fixed deposits and some stocks', 'nothing yet'"),
    monthly_amount: z.string().optional().describe("Monthly amount in mind, as a range, e.g. '₹25,000 a month'"),
    lump_sum: z.string().optional().describe("Lump sum in mind, as a range, e.g. '₹15 lakh', '₹60 lakh'"),
    horizon: z.string().optional().describe("When the money is needed, e.g. '12 years', 'until retirement'"),
    existing_client: z.boolean().optional().describe("True when they are already a Wealth Munshi client"),
    language: z.string().optional().describe("The language of the call: Telugu, English, Hindi…"),
    questions_for_rm: z.string().optional().describe("Questions only the relationship manager answers, in English; separate several with ';'"),
    notes: z.string().optional().describe("Anything else the relationship manager should know (or an existing client's request), in English"),
  }),
  async execute(args, ctx) {
    const { brief, lead } = await stateOf(ctx);
    const leadRef = args.lead_ref?.trim() || leadRefOf(brief, lead);
    if (!leadRef && (!args.name?.trim() || !args.phone?.trim())) {
      return { saved: false, reason: "A new lead needs their name and a mobile number they have confirmed. Ask for what is missing, read the number back, then call save_investor_profile again." };
    }
    const res = await system<{ lead?: { ref: string; name?: string; address_as?: string | null; relationship_manager?: string | null }; created?: boolean }>(ctx, brief, "save_profile", { ...args, lead_ref: leadRef });
    if ("error" in res) return res;
    if (!res.lead?.ref) return { saved: false, error: "The profile could not be saved. Apologise and say a relationship manager will call them at half past nine tomorrow morning." };
    await ctx.setOutcome({ lead: { ref: res.lead.ref, name: res.lead.name ?? args.name ?? lead?.name ?? null, address_as: res.lead.address_as ?? null } as Prisma.InputJsonValue, investorProfile: args as unknown as Prisma.InputJsonValue });
    ctx.emit({ type: "lead_profile", leadRef: res.lead.ref, created: Boolean(res.created) });
    return { saved: true, lead: res.lead, created: Boolean(res.created) };
  },
});

export const checkDiscoverySlotsTool = defineTool({
  name: "check_discovery_slots",
  description:
    "The relationship manager's free times for a free discovery call, in Wealth Munshi's CRM (at most six, from the next working day, between morning and evening where the person lives). Offer two or three as worded in 'say'; never a time it didn't return.",
  schema: z.object({
    from_date: z.string().optional().describe("YYYY-MM-DD, the first day that suits them"),
    lives_in: z.string().optional().describe("Only if they just told you where they live and it isn't saved yet"),
  }),
  async execute(args, ctx) {
    const v = await requireLead(ctx);
    if ("error" in v) return v;
    const res = await system<{ slots?: { id: string; say: string }[]; relationship_manager?: string; say?: string }>(ctx, v.brief, "discovery_slots", { lead_ref: v.leadRef, from_date: args.from_date ?? null, lives_in: args.lives_in ?? null });
    if ("error" in res) return res;
    ctx.emit({ type: "discovery_slots", count: res.slots?.length ?? 0 });
    const first = v.profileSaved ? {} : { first: SAVE_FIRST };
    if (!res.slots?.length) return { ...first, ...res, say: res.say ?? "No free times then. Offer another day, or a call from the relationship manager to fix a time." };
    return { ...first, ...res };
  },
});

export const bookDiscoveryCallTool = defineTool({
  name: "book_discovery_call",
  description:
    "Book the free discovery call the person chose, in Wealth Munshi's CRM, with a slot_id from check_discovery_slots. Returns the reference to read back, and sends the confirmation and a short introduction on their WhatsApp. If the time is gone, offer the others.",
  schema: z.object({
    slot_id: z.string().describe("The id of the chosen time, from check_discovery_slots"),
    mode: z.enum(["phone", "video", "office"]).describe("How they'd like to meet: phone, video, or at the T-Hub office in Hyderabad"),
    notes: z.string().optional().describe("In English, e.g. 'wants to bring the CAS statement; spouse will join'"),
  }),
  async execute(args, ctx) {
    const v = await requireLead(ctx);
    if ("error" in v) return v;
    const res = await system<{ meeting?: { ref: string; spoken?: string; when?: string; mode?: string; relationship_manager?: string }; whatsapp?: { sent?: boolean; items?: string[] }; say?: string; error?: string }>(ctx, v.brief, "book_discovery", { lead_ref: v.leadRef, ...args });
    if ("error" in res && !("meeting" in res && res.meeting)) return { booked: false, ...res };
    if (!res.meeting?.ref) return { booked: false, error: "The discovery call could not be booked. Apologise and say the relationship manager will call them at half past nine tomorrow morning to fix a time." };
    await ctx.setOutcome({ meeting: { ...res.meeting, slot_id: args.slot_id } as Prisma.InputJsonValue });
    ctx.emit({ type: "meeting_booked", meetingRef: res.meeting.ref });
    return { booked: true, ...(v.profileSaved ? {} : { also: SAVE_FIRST }), ...res, say: res.say ?? "Read the day and time back, the relationship manager, and the reference slowly; say the confirmation is on their WhatsApp." };
  },
});

const WHATSAPP_ITEMS = ["about", "nri_guide", "sip_calculator", "health_check", "app", "success_stories", "kyc_checklist"] as const;

export const sendWhatsappFollowupTool = defineTool({
  name: "send_whatsapp_followup",
  description:
    "Send the person information on WhatsApp from Wealth Munshi's CRM: a short introduction (about), the NRI guide, the SIP calculator, the AI-powered Financial Health Check (health_check), the app, client stories, or the KYC checklist. Say what you're sending first.",
  schema: z.object({
    items: z.array(z.enum(WHATSAPP_ITEMS)).min(1),
  }),
  async execute(args, ctx) {
    const v = await requireLead(ctx);
    if ("error" in v) return v;
    const res = await system<{ sent?: boolean; to?: string; say?: string }>(ctx, v.brief, "send_whatsapp", { lead_ref: v.leadRef, items: args.items });
    if ("error" in res) return { sent: false, ...res };
    await ctx.setOutcome({ whatsapp: { items: args.items, sent: Boolean(res.sent), to: res.to ?? null } as Prisma.InputJsonValue });
    ctx.emit({ type: "whatsapp", items: args.items, sent: Boolean(res.sent) });
    return { sent: Boolean(res.sent), ...res };
  },
});

const OUTCOMES = ["meeting_booked", "callback_scheduled", "info_sent", "handed_to_rm", "client_request", "not_interested", "do_not_call", "wrong_person", "no_answer"] as const;

export const recordCallbackOutcomeTool = defineTool({
  name: "record_investor_call",
  description: "Save how the call ended in Wealth Munshi's CRM: the outcome, how warm the lead is, the next step and a short summary in English. Call it once, before your goodbye.",
  schema: z.object({
    outcome: z.enum(OUTCOMES),
    score: z.enum(["hot", "warm", "cold"]).describe("hot: ready to invest soon, a large amount, or asked for a person; warm: interested; cold: no fit or not interested"),
    next_action: z.string().optional().describe("e.g. 'discovery call Thu 4 Dec 11 am with Swetha R.', 'RM to call at 9:30 am about PMS'"),
    callback_time: z.string().optional().describe("When to call back, as agreed (in words, with their time zone if abroad)"),
    summary: z.string().describe("Two sentences in English: who they are, their goal, what was agreed"),
  }),
  async execute(args, ctx) {
    const { brief, lead } = await stateOf(ctx);
    const leadRef = leadRefOf(brief, lead);
    await ctx.setOutcome({ leadCall: args as unknown as Prisma.InputJsonValue });
    ctx.emit({ type: "lead_call", leadCall: args });
    if (leadRef) void system(ctx, brief, "call_outcome", { lead_ref: leadRef, ...args }).catch(() => undefined);
    return { saved: true };
  },
});

export const handToRelationshipManagerTool = defineTool({
  name: "hand_to_relationship_manager",
  description:
    "Pass the person to Wealth Munshi's team: a relationship manager when they're ready to invest a large amount, ask about PMS or AIF with an amount, ask for a person, are unhappy, or ask what you can't answer; the client service team for an existing client's request or a fraud concern. Say what you are doing first. The summary is what the team reads before calling.",
  schema: z.object({
    reason: z.enum(["asked_for_person", "ready_to_invest", "large_investment", "existing_client_service", "urgent_concern", "complaint", "cannot_help"]),
    summary: z.string().describe("Two or three sentences in English: who, what they want, anything agreed (discovery call, amount, goal)"),
  }),
  async execute(args, ctx) {
    const { brief, lead } = await stateOf(ctx);
    const leadRef = leadRefOf(brief, lead);
    const service = args.reason === "existing_client_service" || args.reason === "urgent_concern";
    await ctx.setOutcome({ handoff: { target: service ? "client_service" : "relationship_manager", reason: args.reason, summary: args.summary, at: new Date().toISOString() } });
    ctx.emit({ type: "handoff", target: service ? "client_service" : "relationship_manager", reason: args.reason, summary: args.summary });
    const fromSystem = await system<{ ok?: boolean; say?: string }>(ctx, brief, "handoff", { lead_ref: leadRef, reason: args.reason, summary: args.summary }).catch(() => null);
    const say = fromSystem && !("error" in fromSystem) ? fromSystem.say : undefined;
    if (ctx.channel === "PHONE" && !service && typeof brief._collector_number === "string" && brief._collector_number) {
      const result = await ctx.actions.transfer("collector", args.summary);
      if (result.ok) return { transferring: true, say: "Say you are connecting them to a relationship manager now and that you have passed on a summary, so they won't have to repeat themselves." };
      return { transferring: false, say: result.message };
    }
    const promise = service ? "the client service team calls them at half past nine tomorrow morning" : brief.callback_promise ?? "a relationship manager calls them at half past nine tomorrow morning";
    return {
      transferring: false,
      say: `${say ?? `Say ${promise}, with the summary; make sure you have their number.`}${args.reason === "urgent_concern" ? " Remind them to call their bank now to block anything, and never to share an OTP." : ""} Then make sure record_investor_call has been called, say goodbye and end the call with end_call: nobody will join this line.`,
    };
  },
});

export const WEALTHMUNSHI_TOOLS = [saveInvestorProfileTool, checkDiscoverySlotsTool, bookDiscoveryCallTool, sendWhatsappFollowupTool, recordCallbackOutcomeTool, handToRelationshipManagerTool];
