import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { json, withErrorHandling } from "@/lib/api";
import { requireApiCaller } from "@/lib/auth/api-keys";
import { gatewaySecret, signToken } from "@/lib/auth/tokens";
import { prisma } from "@/lib/db";
import { voiceConfigured } from "@/lib/voice/engine";
import { ApiError, badRequest } from "@/lib/errors";
import { withRef } from "@/lib/refs";
import { placeOutboundCall } from "@/lib/services/outbound-calls";
import { gatewayBase } from "@/lib/voice/gateway-url";
import { INTERPRETER_LANGUAGES } from "@/lib/voice/interpreter-prompt";

export const dynamic = "force-dynamic";

const Body = z.object({
  /** E.164; must be approved for AI calls (POST /api/v1/approved-numbers). */
  to: z.string().min(6).max(24),
  /** The other side's language, as a code from INTERPRETER_LANGUAGES ("ar", "ru", "es-ES", "tr"…). */
  language: z.string().min(2).max(8),
  /** The browser side's language, same codes ("es-MX" for an agent in Mexico); English by default. */
  managerLanguage: z.string().min(2).max(8).optional(),
  /** Your own reference, returned in the call.completed webhook of the phone leg. */
  clientRef: z.string().max(80).optional(),
  /** What the conversation is ("a debt collector speaking with a former patient about a hospital invoice"); a hospital call otherwise. */
  context: z.string().max(200).optional(),
  /** Who is calling, for the line the other side hears first ("Hello, I'm calling from Global Excel…"). */
  client: z.string().max(80).optional(),
  /** Names on this call the recogniser should expect: the patient, the insurer, the doctor, the hotel… */
  keyterms: z.array(z.string().max(50)).max(30).optional(),
});

/**
 * POST /api/v1/interpreter: starts an interpreted call for a client app.
 * CareTrail dials the number; the client's browser joins through the returned
 * WebSocket URL (same protocol as the Call Center's interpreter card: send
 * {type:"audio",data} PCM16 24 kHz base64 and {type:"played",mark}; receive
 * audio, clear, mark, bridge_status and caption events). The browser's origin
 * must be in the gateway's VOICE_ALLOWED_ORIGINS.
 */
export const POST = withErrorHandling(async (req: Request) => {
  const caller = await requireApiCaller(req);
  if (!(await voiceConfigured())) throw new ApiError("Voice is not configured on this server (the voice model's API key is missing).", 503, "VOICE_NOT_CONFIGURED");
  const body = Body.parse(await req.json().catch(() => ({})));
  const known = (c: string | undefined) => (c && INTERPRETER_LANGUAGES[c] ? c : c === "es" ? "es-ES" : null);
  const managerCode = body.managerLanguage ? known(body.managerLanguage) : "en";
  if (!managerCode) throw badRequest(`Unknown managerLanguage: use one of ${Object.keys(INTERPRETER_LANGUAGES).join(", ")}.`);
  const code = known(body.language);
  if (!code || code === managerCode)
    throw badRequest(`Choose the other side's language: ${Object.keys(INTERPRETER_LANGUAGES).filter((c) => c !== managerCode).join(", ")}.`);
  const bridgeId = randomUUID();
  const placedBy = `api:${caller.name}`;

  // The phone leg is placed first; it fails fast on allowlist/telephony problems.
  const phoneCall = await placeOutboundCall({
    profileId: "interpreter",
    to: body.to,
    placedBy,
    bridgeId,
    amd: false,
    clientRef: body.clientRef ?? null,
    extraOutcome: { languages: { manager: managerCode, hospital: code }, ...(body.context ? { context: body.context } : {}), ...(body.client ? { client: body.client } : {}), ...(body.keyterms?.length ? { keyterms: body.keyterms } : {}) },
  });
  const managerCall = await withRef("call", (ref) =>
    prisma.call.create({
      data: {
        ref,
        direction: "OUTBOUND",
        channel: "BROWSER",
        agentProfile: "interpreter",
        status: "RINGING",
        placedBy,
        bridgeId,
        outcome: (body.clientRef ? { clientRef: body.clientRef } : {}) as Prisma.InputJsonValue,
      },
    })
  );
  const ticket = await signToken({ kind: "interpreter-manager", bridgeId }, gatewaySecret(), 120);
  return json(
    {
      bridgeId,
      calls: { manager: managerCall.ref, phone: phoneCall.ref },
      languages: [INTERPRETER_LANGUAGES[managerCode], INTERPRETER_LANGUAGES[code]],
      url: `${gatewayBase(req)}/ws/interpreter?ticket=${encodeURIComponent(ticket)}`,
    },
    { status: 201 }
  );
});
