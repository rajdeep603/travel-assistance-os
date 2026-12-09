import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { AudioFormat, FunctionCall, RealtimeSessionConfig, RealtimeSessionEvents } from "./xai-session";

// ---------------------------------------------------------------------------
// A voice session on Sarvam AI, for calls in Hindi and India's regional
// languages. Sarvam has no speech-to-speech socket, so one session is three
// parts working in a loop:
//
//   caller audio → Saaras (streaming recognition, with its own voice activity
//   detection) → a chat model with the agent's tools → Bulbul (streaming
//   voice) → agent audio.
//
// It emits the same events and takes the same calls as XaiRealtimeSession, so
// the bridge, the legs and the tools don't know which engine a call runs on.
//
//   One Bulbul socket per answer: an interruption closes it (nothing stale can
//   arrive afterwards), and the next one is opened ahead of time so an answer
//   never waits for a handshake.
// ---------------------------------------------------------------------------

export interface SarvamSessionOptions {
  apiKey: string;
  config: RealtimeSessionConfig;
  /** The call's language by its English name ("Tamil"), or null to detect it. */
  language?: string | null;
  llmModel?: string;
  sttModel?: string;
  ttsModel?: string;
  speaker?: string;
  /** "none" | "low" | …: only sent when set (not every chat model takes it). */
  reasoningEffort?: string;
  baseUrl?: string;
  connectTimeoutMs?: number;
}

/** Languages Sarvam both understands and speaks: English name → code. */
export const SARVAM_LANGUAGES: Record<string, string> = {
  English: "en-IN",
  Hindi: "hi-IN",
  Bengali: "bn-IN",
  Tamil: "ta-IN",
  Telugu: "te-IN",
  Marathi: "mr-IN",
  Gujarati: "gu-IN",
  Kannada: "kn-IN",
  Malayalam: "ml-IN",
  Punjabi: "pa-IN",
  Odia: "od-IN",
};

export const sarvamSpeaks = (language: string | null | undefined) => !language || language === "auto" || language in SARVAM_LANGUAGES;

const DEBUG = Boolean(process.env.VOICE_DEBUG);
const log = (msg: string) => {
  if (DEBUG) console.log(`[sarvam] ${new Date().toISOString().slice(11, 23)} ${msg}`);
};

/** The script a sentence is mostly written in → the voice's language. Null: Latin letters or none. */
const SCRIPTS: [RegExp, string][] = [
  [/[ऀ-ॿ]/g, "hi-IN"],
  [/[ঀ-৿]/g, "bn-IN"],
  [/[਀-੿]/g, "pa-IN"],
  [/[઀-૿]/g, "gu-IN"],
  [/[଀-୿]/g, "od-IN"],
  [/[஀-௿]/g, "ta-IN"],
  [/[ఀ-౿]/g, "te-IN"],
  [/[ಀ-೿]/g, "kn-IN"],
  [/[ഀ-ൿ]/g, "ml-IN"],
];

export function languageOfText(text: string, current: string): string | null {
  let best: string | null = null;
  let most = 0;
  for (const [re, code] of SCRIPTS) {
    const n = text.match(re)?.length ?? 0;
    if (n > most) {
      most = n;
      best = code;
    }
  }
  if (best && most >= 2) {
    // Marathi (and Nepali, read by the Hindi voice) share Devanagari with Hindi: keep Marathi if that is the call's language.
    if (best === "hi-IN" && current === "mr-IN") return "mr-IN";
    return best;
  }
  return /[A-Za-z]{2}/.test(text) ? "en-IN" : null;
}

/** What the chat model must know because its words are read aloud by another model. */
const SPOKEN_OUTPUT = `

# How your words reach the caller
- Everything you write is read aloud by a text-to-speech voice, exactly as written. Write only what should be spoken: no markdown, no lists, no asterisks, no emojis, no stage directions, nothing in brackets.
- Write each language in its own script (Hindi in Devanagari, Tamil in Tamil script, and so on). English words used inside an Indian-language sentence (hospital, ambulance, insurance, case number) stay in Latin letters. Urdu: write it in Devanagari. Never write an Indian language in Latin letters.
- Answer in the language of the caller's latest message, whatever language the call was opened in. If their latest message is in English, your whole answer is in English; if it is in Hindi, in Hindi; and so on. Saying "we can continue in English" and then carrying on in the previous language is a mistake.
- Keep each turn short: one or two sentences, then wait. The caller cannot see anything.
- Write numbers the way they must be said: a phone or case number digit by digit with spaces ("9 8 4 0 0, 5 5 1 2 3"), amounts in words.
- What the caller said reaches you as a transcript made by a speech recogniser: it can mishear names and numbers, so read those back and wait for a yes.
- A user message in square brackets is a system cue, not the caller: act on it, never read it out.
- To use a tool, call it; never say the name of a tool or that you are "calling a function".`;

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

/** 24 kHz → 16 kHz PCM16 (the browser leg's rate to the recogniser's), keeping its place between chunks. */
class Downsampler {
  private pos = 0;
  private last = 0;
  private hasLast = false;
  constructor(private readonly ratio: number) {}

  process(input: Buffer): Buffer {
    const n = Math.floor(input.length / 2);
    if (!n) return Buffer.alloc(0);
    const at = (i: number) => (i < 0 ? this.last : input.readInt16LE(i * 2));
    const out: number[] = [];
    // `pos` is measured from the first sample of this chunk; -1 is the previous chunk's last sample.
    let p = this.pos;
    if (!this.hasLast && p < 0) p = 0;
    for (; p <= n - 1; p += this.ratio) {
      const i = Math.floor(p);
      const frac = p - i;
      const a = at(i);
      const b = i + 1 < n ? at(i + 1) : a;
      out.push(Math.round(a + (b - a) * frac));
    }
    this.pos = p - n;
    this.last = input.readInt16LE((n - 1) * 2);
    this.hasLast = true;
    const buf = Buffer.alloc(out.length * 2);
    out.forEach((v, i) => buf.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2));
    return buf;
  }
}

/** One answer's voice: a Bulbul socket that is configured, fed sentences, flushed and closed. */
class Utterance {
  private ws: WebSocket;
  private opened: Promise<void>;
  private configured: string | null = null;
  private doneResolve: () => void = () => undefined;
  private carry: Buffer = Buffer.alloc(0);
  readonly done: Promise<void>;
  private finished = false;
  private timer: NodeJS.Timeout | null = null;
  private ping: NodeJS.Timeout;
  spoke = false;

  constructor(
    url: string,
    apiKey: string,
    private readonly settings: { speaker: string; codec: "mulaw" | "alaw" | "linear16"; rate: number },
    private readonly onAudio: (base64: string) => void,
    private readonly onError: (err: Error) => void
  ) {
    this.ws = new WebSocket(url, { headers: { "Api-Subscription-Key": apiKey } });
    this.done = new Promise((resolve) => (this.doneResolve = resolve));
    this.opened = new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", (err) => reject(err));
    });
    this.opened.catch(() => this.finish());
    this.ws.on("message", (data) => this.onMessage(data.toString()));
    this.ws.on("close", () => this.finish());
    this.ws.on("error", (err) => log(`tts socket error: ${err.message}`));
    // An idle socket is closed after 60 s; the spare one waits for the next answer.
    this.ping = setInterval(() => this.send({ type: "ping" }), 25_000);
  }

  get alive(): boolean {
    return !this.finished && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING);
  }

  private send(msg: Record<string, unknown>): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private onMessage(raw: string): void {
    let msg: { type?: string; data?: { audio?: string; event_type?: string; message?: string; code?: number | string } };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "audio" && msg.data?.audio) {
      if (this.finished) return;
      this.spoke = true;
      if (this.settings.codec !== "linear16") return this.onAudio(msg.data.audio);
      // PCM16 must leave in whole samples.
      const buf = Buffer.concat([this.carry, Buffer.from(msg.data.audio, "base64")]);
      const whole = buf.length - (buf.length % 2);
      this.carry = buf.subarray(whole);
      if (whole) this.onAudio(buf.subarray(0, whole).toString("base64"));
    } else if (msg.type === "event" && msg.data?.event_type === "final") {
      log("tts final");
      this.close();
    } else if (msg.type === "error") {
      log(`tts error ${msg.data?.code ?? ""} ${msg.data?.message ?? ""}`);
      this.onError(new Error(`Sarvam voice: ${msg.data?.message ?? "error"}`));
      this.close();
    }
  }

  /** Speaks one piece of text in `language` (a change of language is a new configuration). */
  async say(text: string, language: string): Promise<void> {
    await this.opened.catch(() => undefined);
    if (this.finished) return;
    if (this.configured !== language) {
      this.configured = language;
      this.send({
        type: "config",
        data: {
          language_code: language,
          speaker: this.settings.speaker,
          speech_sample_rate: String(this.settings.rate),
          output_audio_codec: this.settings.codec,
          enable_preprocessing: true,
          min_buffer_size: 30,
          max_chunk_length: 150,
        },
      });
    }
    this.send({ type: "text", data: { text } });
  }

  /** No more text: resolves `done` when the last audio has arrived (or after a wait, should the end never be signalled). */
  async end(): Promise<void> {
    await this.opened.catch(() => undefined);
    if (this.finished) return;
    if (!this.configured) return this.close();
    this.send({ type: "flush" });
    this.timer = setTimeout(() => this.close(), 12_000);
  }

  close(): void {
    this.finish();
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.timer) clearTimeout(this.timer);
    clearInterval(this.ping);
    this.doneResolve();
  }
}

export class SarvamVoiceSession extends EventEmitter<RealtimeSessionEvents> {
  private stt: WebSocket | null = null;
  private ready = false;
  private closed = false;
  private readonly base: string;
  private readonly history: ChatMessage[];
  /** The language the voice speaks in now. */
  private language: string;
  private readonly sttLanguage: string;
  private readonly down: Downsampler | null;
  private readonly sessionId = randomUUID();

  private spare: Utterance | null = null;
  private current: Utterance | null = null;
  private abort: AbortController | null = null;
  private gen = 0;
  private running = false;
  private needsTurn = false;
  private pendingCalls = new Set<string>();
  private continueAfterCalls = true;
  /** Utterances for which "speech_started" has been emitted. */
  private heard = new Set<number>();

  constructor(private readonly opts: SarvamSessionOptions) {
    super();
    this.base = (opts.baseUrl ?? "https://api.sarvam.ai").replace(/\/$/, "");
    const chosen = opts.language && opts.language !== "auto" ? SARVAM_LANGUAGES[opts.language] : undefined;
    this.language = chosen ?? "en-IN";
    // A chosen language is recognised as that language (callers who mix in English are still understood); otherwise it is detected.
    this.sttLanguage = process.env.SARVAM_STT_LANGUAGE || (chosen ? (chosen === "od-IN" ? "or-IN" : chosen) : "auto");
    this.history = [{ role: "system", content: opts.config.instructions + SPOKEN_OUTPUT }];
    const input = opts.config.input;
    this.down = input.type === "audio/pcm" && input.rate !== 16_000 && input.rate !== 8_000 ? new Downsampler(input.rate / 16_000) : null;
  }

  get isReady(): boolean {
    return this.ready && !this.closed;
  }

  private get wsBase(): string {
    return this.base.replace(/^http/, "ws");
  }

  private sttUrl(): string {
    const input = this.opts.config.input;
    const q = new URLSearchParams({
      language_code: this.sttLanguage,
      model: this.opts.sttModel ?? "saaras:v4",
      encoding: input.type === "audio/pcmu" ? "mulaw" : input.type === "audio/pcma" ? "alaw" : "linear16",
      sample_rate: input.type === "audio/pcm" ? (input.rate === 8_000 ? "8000" : "16000") : "8000",
      // "codemix": English words and sentences come back in Latin letters, the rest in the language's own script, so the chat model sees when a caller changes to English.
      mode: process.env.SARVAM_STT_MODE || "codemix",
      stream_type: process.env.SARVAM_STT_STREAM || "balanced",
      // How long a pause ends the caller's turn.
      silence_duration_ms: process.env.SARVAM_STT_SILENCE_MS || "600",
    });
    return `${this.wsBase}/speech-to-text-realtime/ws?${q}`;
  }

  private newUtterance(): Utterance {
    const out: AudioFormat = this.opts.config.output;
    const q = new URLSearchParams({ model: this.opts.ttsModel ?? "bulbul:v3", send_completion_event: "true" });
    return new Utterance(
      `${this.wsBase}/text-to-speech/ws?${q}`,
      this.opts.apiKey,
      {
        speaker: this.opts.speaker ?? "priya",
        codec: out.type === "audio/pcmu" ? "mulaw" : out.type === "audio/pcma" ? "alaw" : "linear16",
        rate: out.type === "audio/pcm" ? out.rate : 8_000,
      },
      (b64) => this.emit("audio", b64),
      (err) => this.emit("error", err)
    );
  }

  /** Opens the recogniser (and a first voice socket) and resolves once it listens. */
  connect(): Promise<void> {
    const ws = new WebSocket(this.sttUrl(), { headers: { "Api-Subscription-Key": this.opts.apiKey } });
    this.stt = ws;
    this.spare = this.newUtterance();

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Voice model connection timed out"));
        ws.terminate();
      }, this.opts.connectTimeoutMs ?? 10_000);
      const begin = () => {
        if (this.ready) return;
        this.ready = true;
        clearTimeout(timer);
        resolve();
        this.emit("ready");
      };
      ws.on("open", () => log(`stt open (${this.sttLanguage})`));
      ws.on("message", (data) => {
        let msg: SttEvent;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        const type = msg.type ?? msg.event;
        if (type === "session.begin") return begin();
        if (type === "error" && !this.ready) {
          clearTimeout(timer);
          return reject(new Error(`Sarvam recognition: ${msg.message ?? msg.code ?? "rejected the session"}`));
        }
        this.onStt(type, msg);
      });
      ws.on("error", (err) => {
        if (!this.ready) {
          clearTimeout(timer);
          reject(err);
        } else this.emit("error", err);
      });
      ws.on("close", (code) => {
        log(`stt closed ${code}`);
        if (!this.ready) {
          clearTimeout(timer);
          reject(new Error(`Sarvam recognition closed the connection (${code})`));
        }
        const was = this.closed;
        this.closed = true;
        this.ready = false;
        this.stopSpeaking();
        this.spare?.close();
        if (!was) this.emit("closed", code);
      });
    });
  }

  private onStt(type: string | undefined, msg: SttEvent): void {
    const idx = msg.utterance_idx ?? -1;
    switch (type) {
      case "transcript.partial":
        if (msg.text?.trim()) {
          this.callerSpeaks(idx);
          this.emit("user_transcript", msg.text.trim(), `u${idx}`);
        }
        break;
      case "transcript.final": {
        const text = msg.text?.trim();
        log(`heard [${msg.language ?? this.sttLanguage}] “${text ?? ""}”`);
        if (!text) break;
        this.callerSpeaks(idx);
        this.emit("user_transcript", text, `u${idx}`);
        this.addUser(text);
        this.requestTurn();
        break;
      }
      case "vad.speech_end":
        if (this.heard.has(idx)) this.emit("speech_stopped");
        break;
      case "error":
        log(`stt error ${msg.code ?? ""} ${msg.message ?? ""}`);
        if (msg.is_fatal) this.emit("error", new Error(`Sarvam recognition: ${msg.message ?? msg.code}`));
        break;
      default:
        break;
    }
  }

  /**
   * The caller has said words (not just made a noise): the agent stops. Voice
   * activity alone doesn't count, or a cough or a door would cut the agent off.
   */
  private callerSpeaks(idx: number): void {
    if (this.heard.has(idx)) return;
    this.heard.add(idx);
    this.stopSpeaking();
    this.emit("speech_started");
  }

  private addUser(text: string): void {
    const last = this.history[this.history.length - 1];
    if (last?.role === "user" && typeof last.content === "string") last.content += `\n${text}`;
    else this.history.push({ role: "user", content: text });
  }

  /** Cuts the answer being generated or voiced. */
  private stopSpeaking(): void {
    if (!this.running && !this.current) return;
    this.gen += 1;
    this.abort?.abort();
    this.current?.close();
    this.current = null;
  }

  private requestTurn(): void {
    this.needsTurn = true;
    if (this.running) this.stopSpeaking();
    this.pump();
  }

  private pump(): void {
    if (this.closed || this.running || !this.needsTurn || this.pendingCalls.size) return;
    this.needsTurn = false;
    void this.run();
  }

  private async run(): Promise<void> {
    this.running = true;
    const my = ++this.gen;
    const live = () => my === this.gen && !this.closed;
    this.abort = new AbortController();
    const utter = this.spare?.alive ? this.spare : this.newUtterance();
    this.current = utter;
    this.spare = this.newUtterance();
    this.emit("response_started");

    let text = "";
    let pending = "";
    const calls: { id: string; name: string; args: string }[] = [];
    const speak = (piece: string) => {
      const clean = piece.replace(/[*_#`]+/g, "").replace(/\[[^\]]*\]/g, "").trim();
      if (!clean) return;
      this.language = languageOfText(clean, this.language) ?? this.language;
      void utter.say(clean, this.language);
    };

    try {
      const started = Date.now();
      let first = 0;
      for await (const delta of this.chat(this.abort.signal)) {
        if (!live()) break;
        if (delta.content) {
          if (!first) first = Date.now() - started;
          text += delta.content;
          pending += delta.content;
          this.emit("agent_transcript_delta", delta.content);
          // Hand over whole sentences, so the voice starts while the rest is still being written.
          const cut = Math.max(pending.lastIndexOf(". "), pending.lastIndexOf("? "), pending.lastIndexOf("! "), pending.lastIndexOf("। "), pending.lastIndexOf("\n"));
          if (cut >= 12) {
            speak(pending.slice(0, cut + 1));
            pending = pending.slice(cut + 1);
          }
        }
        for (const c of delta.tool_calls ?? []) {
          const slot = (calls[c.index ?? 0] ??= { id: "", name: "", args: "" });
          if (c.id) slot.id = c.id;
          if (c.function?.name) slot.name += c.function.name;
          if (c.function?.arguments) slot.args += c.function.arguments;
        }
      }
      log(`llm ${Date.now() - started} ms (first words ${first} ms)${calls.length ? `, tools: ${calls.map((c) => c.name).join(", ")}` : ""}`);
    } catch (err) {
      if (live()) {
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
        if (!text) speak(this.language === "hi-IN" ? "माफ़ कीजिए, एक पल।" : "Sorry, one moment please.");
      }
    }

    if (!live()) {
      // Interrupted: what was already said stays in the conversation, the rest is dropped.
      if (text.trim()) this.history.push({ role: "assistant", content: `${text.trim()} …` });
      utter.close();
      this.running = false;
      this.emit("response_cancelled");
      this.emit("response_done");
      this.pump();
      return;
    }

    if (pending.trim()) speak(pending);
    const toolCalls = calls.filter((c) => c && c.name).map((c) => ({ id: c.id || `call_${randomUUID().slice(0, 8)}`, name: c.name, args: c.args }));
    const said = text.trim();
    if (said || toolCalls.length) {
      this.history.push({
        role: "assistant",
        content: said || null,
        ...(toolCalls.length ? { tool_calls: toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.args || "{}" } })) } : {}),
      });
    }
    if (said) this.emit("agent_transcript_done", said);

    // The audio of this answer has all been handed to the leg before a tool runs: a tool may end or transfer the call.
    await utter.end();
    await utter.done;
    if (this.current === utter) this.current = null;

    if (!live() && toolCalls.length) {
      // Cut off before the tools ran: the conversation must not hold calls without results.
      const last = this.history[this.history.length - 1];
      if (last?.role === "assistant" && last.tool_calls) {
        if (last.content) delete last.tool_calls;
        else this.history.pop();
      }
    }
    if (live() && toolCalls.length) {
      this.continueAfterCalls = true;
      for (const c of toolCalls) this.pendingCalls.add(c.id);
      for (const c of toolCalls) {
        let args: Record<string, unknown> = {};
        try {
          args = c.args ? JSON.parse(c.args) : {};
        } catch {
          args = {};
        }
        const call: FunctionCall = { callId: c.id, name: c.name, args, rawArguments: c.args };
        this.emit("function_call", call);
      }
    }
    this.running = false;
    this.emit("response_done");
    this.pump();
  }

  /** The chat model's answer as it is written: text and tool calls. */
  private async *chat(signal: AbortSignal): AsyncGenerator<ChatDelta> {
    const tools = this.opts.config.tools ?? [];
    const res = await fetch(`${this.base}/v2/chat/completions`, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", "api-subscription-key": this.opts.apiKey, "x-session-affinity": this.sessionId },
      body: JSON.stringify({
        model: this.opts.llmModel ?? "sarvam-105b-conversations",
        messages: this.history,
        stream: true,
        temperature: 0.3,
        max_tokens: 700,
        ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })), tool_choice: "auto" } : {}),
        ...(this.opts.reasoningEffort ? { reasoning_effort: this.opts.reasoningEffort } : {}),
      }),
    });
    if (!res.ok || !res.body) throw new Error(`Sarvam chat model: ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return;
        try {
          const delta = (JSON.parse(data) as { choices?: { delta?: ChatDelta }[] }).choices?.[0]?.delta;
          if (delta) yield delta;
        } catch {
          // a keep-alive or a partial line
        }
      }
    }
  }

  /** Stops the response being generated (its audio already sent is not recalled). */
  cancelResponse(): void {
    this.stopSpeaking();
  }

  appendAudio(base64: string): void {
    if (!this.ready || !this.stt || this.stt.readyState !== WebSocket.OPEN) return;
    const audio = this.down ? this.down.process(Buffer.from(base64, "base64")).toString("base64") : base64;
    if (audio) this.stt.send(JSON.stringify({ event: "audio_input", audio }));
  }

  /** Adds a user text message (typed input, or a bracketed cue) and asks for a reply. */
  sendText(text: string, { respond = true }: { respond?: boolean } = {}): void {
    this.addUser(text);
    if (respond) this.requestTurn();
  }

  /** Asks the agent to speak now (greeting, outbound opener). */
  respond(): void {
    this.requestTurn();
  }

  sendFunctionResult(callId: string, output: unknown, { respond = true }: { respond?: boolean } = {}): void {
    this.history.push({ role: "tool", tool_call_id: callId, content: typeof output === "string" ? output : JSON.stringify(output) });
    this.pendingCalls.delete(callId);
    if (!respond) this.continueAfterCalls = false;
    if (this.pendingCalls.size === 0) {
      if (this.continueAfterCalls) this.needsTurn = true;
      this.pump();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.stopSpeaking();
    this.spare?.close();
    try {
      this.stt?.send(JSON.stringify({ event: "end" }));
    } catch {
      // not open
    }
    this.stt?.close();
  }
}

interface SttEvent {
  type?: string;
  event?: string;
  utterance_idx?: number;
  text?: string;
  language?: string;
  code?: string;
  message?: string;
  is_fatal?: boolean;
}

interface ChatDelta {
  content?: string | null;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
}
