import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { badRequest } from "@/lib/errors";
import { OpenAiRealtimeSession } from "./realtime/openai-session";
import { XaiRealtimeSession, type RealtimeSessionConfig } from "./realtime/xai-session";

// ---------------------------------------------------------------------------
// Which speech-to-speech model runs the voice agents: Grok Voice (xAI) or GPT
// Realtime (OpenAI). One choice for the whole workspace, made in Settings and
// kept in the database, because the app and the voice gateway are separate
// processes; a call reads it as it starts, so a change applies from the next
// call on. (Sarvam is not a workspace choice: it only speaks Indian languages,
// and a call asks for it in its brief.)
// ---------------------------------------------------------------------------

export const VOICE_ENGINES = ["xai", "openai"] as const;
export type VoiceEngine = (typeof VOICE_ENGINES)[number];

export const isVoiceEngine = (v: unknown): v is VoiceEngine => typeof v === "string" && (VOICE_ENGINES as readonly string[]).includes(v);

const SETTING_KEY = "voice.engine";

export interface VoiceEngineInfo {
  id: VoiceEngine;
  label: string;
  provider: string;
  model: string;
  /** Whether this server holds the engine's API key. */
  configured: boolean;
  /** The setting that holds the key, for the "not set up" hint. */
  keyName: string;
}

export function voiceEngines(): VoiceEngineInfo[] {
  return [
    { id: "xai", label: "Grok Voice", provider: "xAI", model: env.xaiVoiceModel, configured: Boolean(env.xaiApiKey), keyName: "XAI_API_KEY" },
    { id: "openai", label: "GPT Realtime", provider: "OpenAI", model: env.openaiRealtimeModel, configured: Boolean(env.openaiApiKey), keyName: "OPENAI_API_KEY" },
  ];
}

const engineKey = (engine: VoiceEngine) => (engine === "openai" ? env.openaiApiKey : env.xaiApiKey);

/** The engine chosen in Settings; before anyone chose, VOICE_ENGINE, else Grok Voice. */
export async function chosenVoiceEngine(): Promise<{ engine: VoiceEngine; updatedBy: string | null; updatedAt: Date | null }> {
  const row = await prisma.appSetting.findUnique({ where: { key: SETTING_KEY } }).catch(() => null);
  if (row && isVoiceEngine(row.value)) return { engine: row.value, updatedBy: row.updatedBy, updatedAt: row.updatedAt };
  return { engine: isVoiceEngine(env.voiceEngineDefault) ? env.voiceEngineDefault : "xai", updatedBy: null, updatedAt: null };
}

/**
 * The engine a call starting now runs on: the chosen one, or the other when
 * the chosen one has no key on this server (a call is never refused for that).
 */
export async function activeVoiceEngine(): Promise<VoiceEngine> {
  const { engine } = await chosenVoiceEngine();
  if (engineKey(engine)) return engine;
  const other = VOICE_ENGINES.find((e) => e !== engine && engineKey(e));
  return other ?? engine;
}

/** Whether any voice call can start on this server. */
export async function voiceConfigured(): Promise<boolean> {
  return Boolean(engineKey(await activeVoiceEngine()));
}

export async function setVoiceEngine(engine: VoiceEngine, by: string | null): Promise<void> {
  const info = voiceEngines().find((e) => e.id === engine);
  if (!info?.configured) throw badRequest(`${info?.label ?? "This voice model"} isn't set up on this server yet (${info?.keyName ?? "its key"} is missing).`);
  await prisma.appSetting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, value: engine, updatedBy: by },
    update: { value: engine, updatedBy: by },
  });
}

export type SpeechSession = XaiRealtimeSession | OpenAiRealtimeSession;

/** A session on the given engine; `override` is the tests' and probes' hook for the connection. */
export function createSpeechSession(
  engine: VoiceEngine,
  config: RealtimeSessionConfig,
  override?: { url?: string; apiKey?: string; name?: string }
): SpeechSession {
  if (engine === "openai") {
    return new OpenAiRealtimeSession({
      apiKey: override?.apiKey ?? env.openaiApiKey,
      model: override?.name ?? env.openaiRealtimeModel,
      url: override?.url ?? env.openaiRealtimeUrl,
      voice: env.openaiVoice || undefined,
      transcriptionModel: env.openaiTranscriptionModel,
      config,
    });
  }
  return new XaiRealtimeSession({
    apiKey: override?.apiKey ?? env.xaiApiKey,
    model: override?.name ?? env.xaiVoiceModel,
    url: override?.url ?? env.xaiRealtimeUrl,
    config,
  });
}
