import { z } from "zod";
import { json, withErrorHandling } from "@/lib/api";
import { getOperator } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { VOICE_ENGINES, activeVoiceEngine, chosenVoiceEngine, setVoiceEngine, voiceEngines } from "@/lib/voice/engine";

export const dynamic = "force-dynamic";

async function state() {
  const chosen = await chosenVoiceEngine();
  return {
    engine: chosen.engine,
    /** The engine a call starting now runs on (the other one when the chosen engine has no key). */
    active: await activeVoiceEngine(),
    updatedBy: chosen.updatedBy,
    updatedAt: chosen.updatedAt,
    engines: voiceEngines().map(({ keyName: _keyName, ...e }) => ({ ...e, missing: e.configured ? null : _keyName })),
    sarvam: Boolean(env.sarvamApiKey),
  };
}

/** Which voice model runs the agents, and which ones this server can use. */
export const GET = withErrorHandling(async () => json(await state()));

const Body = z.object({ engine: z.enum(VOICE_ENGINES) });

/** Chooses the voice model for every agent; calls starting from now on use it. */
export const PUT = withErrorHandling(async (req: Request) => {
  const body = Body.parse(await req.json().catch(() => ({})));
  await setVoiceEngine(body.engine, await getOperator(req));
  return json(await state());
});
