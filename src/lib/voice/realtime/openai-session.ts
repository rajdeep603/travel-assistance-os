import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { AudioFormat, FunctionCall, RealtimeSessionEvents, RealtimeSessionOptions } from "./xai-session";

// ---------------------------------------------------------------------------
// Client for the OpenAI Realtime API (GPT Realtime, speech-to-speech over
// WebSocket). It emits the same events and takes the same calls as
// XaiRealtimeSession, so the bridge, the legs and the tools don't change.
//
//   connect() → session.created → session.update → session.updated ("ready")
//
// Where it differs from Grok Voice:
//   - the session is configured on "session.created", and its shape carries
//     `type: "realtime"`, the voice under audio.output and turn detection
//     under audio.input;
//   - voices have other names (the agents' Grok voices are mapped);
//   - the recogniser takes a free-text prompt instead of a list of key terms,
//     and sends the caller's words as increments, then once in full;
//   - asking for a response while one is being generated is an error, so the
//     request waits for the current response to finish.
// ---------------------------------------------------------------------------

export const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";

/** VOICE_DEBUG=1 logs every model event except audio and transcript deltas. */
const DEBUG = Boolean(process.env.VOICE_DEBUG);

/** The agents name Grok voices; each gets the OpenAI voice closest in kind. */
const VOICES: Record<string, string> = { ara: "marin", eve: "marin", rex: "cedar", sal: "cedar", leo: "cedar" };
const OPENAI_VOICES = new Set(["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"]);

export function openAiVoice(voice: string, override?: string): string {
  if (override) return override;
  const v = voice.toLowerCase();
  return OPENAI_VOICES.has(v) ? v : (VOICES[v] ?? "marin");
}

function openAiFormat(format: AudioFormat): Record<string, unknown> {
  // OpenAI speaks 24 kHz PCM or 8 kHz G.711; the browser leg is 24 kHz.
  return format.type === "audio/pcm" ? { type: "audio/pcm", rate: 24000 } : { type: format.type };
}

/** Errors that say a request came at the wrong moment, not that the call is in trouble. */
const BENIGN_ERRORS = new Set(["response_cancel_not_active", "conversation_already_has_active_response"]);

export interface OpenAiSessionOptions extends RealtimeSessionOptions {
  /** One OpenAI voice for every agent, instead of the mapping. */
  voice?: string;
  /** The recogniser that writes down what the caller says. */
  transcriptionModel?: string;
}

interface ServerEvent {
  type?: string;
  delta?: string;
  transcript?: string;
  call_id?: string;
  item_id?: string;
  name?: string;
  arguments?: string;
  item?: { type?: string; call_id?: string; name?: string; arguments?: string };
  response?: { status?: string; status_details?: { error?: { message?: string } } };
  error?: { message?: string; code?: string };
}

export class OpenAiRealtimeSession extends EventEmitter<RealtimeSessionEvents> {
  private ws: WebSocket | null = null;
  private ready = false;
  private closed = false;
  private configured = false;
  private seenCalls = new Set<string>();
  /** Function calls of the current turn still waiting for an output. */
  private pendingCalls = new Set<string>();
  private turnHadCalls = false;
  private responseInFlight = false;
  /** A response was asked for while another was being generated. */
  private responseWanted = false;
  /** response.create was sent and response.created hasn't come back yet. */
  private awaitingCreated = false;
  private agentText = "";
  /** What the caller has said so far, by item. */
  private userLines = new Map<string, string>();
  private anonItems = 0;
  private currentUserItem: string | null = null;

  constructor(private readonly opts: OpenAiSessionOptions) {
    super();
  }

  get isReady(): boolean {
    return this.ready && !this.closed;
  }

  /** Opens the socket and resolves once the session is configured. */
  connect(): Promise<void> {
    const base = this.opts.url ?? OPENAI_REALTIME_URL;
    const url = /[?&](model|deployment)=/.test(base) ? base : `${base}${base.includes("?") ? "&" : "?"}model=${encodeURIComponent(this.opts.model)}`;
    // Azure OpenAI hosts the same API behind an "api-key" header.
    const azure = /\.azure\.com/i.test(base);
    const ws = new WebSocket(url, { headers: azure ? { "api-key": this.opts.apiKey } : { Authorization: `Bearer ${this.opts.apiKey}` } });
    this.ws = ws;

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Voice model connection timed out"));
        ws.terminate();
      }, this.opts.connectTimeoutMs ?? 10_000);

      const fail = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };

      ws.on("message", (data) => {
        let msg: ServerEvent;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (DEBUG && msg.type && !msg.type.endsWith(".delta") && msg.type !== "rate_limits.updated") {
          const ids = [msg.item_id, msg.call_id ?? msg.item?.call_id, msg.name ?? msg.item?.name].filter(Boolean).join(" ");
          const args = msg.arguments ?? msg.item?.arguments;
          console.log(`[openai] ${new Date().toISOString().slice(11, 23)} ${msg.type}${ids ? ` ${ids}` : ""}${msg.transcript ? ` “${msg.transcript.slice(0, 60)}”` : ""}${args ? ` ${args.slice(0, 300)}` : ""}${msg.error ? ` ${msg.error.code ?? ""} ${msg.error.message ?? ""}` : ""}`);
        }
        if (msg.type === "session.created" && !this.configured) {
          this.configured = true;
          this.send(this.sessionUpdate());
          return;
        }
        if (msg.type === "session.updated" && !this.ready) {
          this.ready = true;
          clearTimeout(timer);
          resolve();
          this.emit("ready");
          return;
        }
        if (msg.type === "error" && !this.ready) {
          fail(new Error(msg.error?.message ?? "Voice model rejected the session"));
          return;
        }
        this.handle(msg);
      });
      ws.on("unexpected-response", (_req, res) => {
        fail(new Error(`Voice model refused the connection (HTTP ${res.statusCode})`));
        ws.terminate();
      });
      ws.on("error", (err) => {
        if (!this.ready) fail(err);
        else this.emit("error", err);
      });
      ws.on("close", (code) => {
        if (!this.ready) fail(new Error(`Voice model closed the connection (${code})`));
        this.closed = true;
        this.ready = false;
        this.emit("closed", code);
      });
    });
  }

  private send(event: Record<string, unknown>): void {
    if (DEBUG && event.type !== "input_audio_buffer.append") console.log(`[openai] ${new Date().toISOString().slice(11, 23)} → ${String(event.type)}`);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  private sessionUpdate(): Record<string, unknown> {
    const c = this.opts.config;
    const transcription: Record<string, unknown> = { model: this.opts.transcriptionModel || "gpt-4o-transcribe" };
    // ISO-639-1 only ("pt-BR" → "pt").
    const language = c.languageHint?.split("-")[0]?.toLowerCase();
    if (language && /^[a-z]{2,3}$/.test(language)) transcription.language = language;
    const terms = [...new Set((c.keyterms ?? []).filter(Boolean).map((k) => k.slice(0, 50)))].slice(0, 100);
    if (terms.length) transcription.prompt = `Names and terms that may be said: ${terms.join(", ")}.`;
    return {
      type: "session.update",
      session: {
        type: "realtime",
        instructions: c.instructions,
        output_modalities: ["audio"],
        audio: {
          input: {
            format: openAiFormat(c.input),
            transcription,
            // The same turn-taking as on Grok Voice; the bridge re-engages
            // silent callers itself, so no idle timeout here either.
            turn_detection: { type: "server_vad", create_response: true, interrupt_response: true },
          },
          output: { format: openAiFormat(c.output), voice: openAiVoice(c.voice, this.opts.voice) },
        },
        ...(c.tools?.length ? { tools: c.tools, tool_choice: "auto" } : {}),
      },
    };
  }

  private handle(msg: ServerEvent): void {
    switch (msg.type) {
      case "response.created":
        this.awaitingCreated = false;
        this.responseInFlight = true;
        this.turnHadCalls = false;
        this.agentText = "";
        this.emit("response_started");
        break;
      case "response.output_audio.delta":
      case "response.audio.delta":
        if (msg.delta) this.emit("audio", msg.delta);
        break;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        if (msg.delta) {
          this.agentText += msg.delta;
          this.emit("agent_transcript_delta", msg.delta);
        }
        break;
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        const text = msg.transcript ?? this.agentText;
        this.agentText = "";
        if (text?.trim()) this.emit("agent_transcript_done", text.trim());
        break;
      }
      case "conversation.item.input_audio_transcription.delta":
        if (msg.delta) {
          const id = this.userItem(msg.item_id);
          this.onUserTranscript(id, (this.userLines.get(id) ?? "") + msg.delta);
        }
        break;
      case "conversation.item.input_audio_transcription.completed":
        if (typeof msg.transcript === "string") this.onUserTranscript(this.userItem(msg.item_id), msg.transcript);
        break;
      case "conversation.item.input_audio_transcription.failed":
        // The call goes on (the model heard the caller), but its transcript has a gap.
        this.emit("error", new Error(`The caller's words could not be written down (${msg.error?.code ?? msg.error?.message ?? "transcription failed"})`));
        break;
      case "input_audio_buffer.speech_started":
        this.currentUserItem = msg.item_id ?? `item_${++this.anonItems}`;
        this.emit("speech_started");
        break;
      case "input_audio_buffer.speech_stopped":
        this.emit("speech_stopped");
        break;
      case "response.function_call_arguments.done":
        this.onFunctionCall(msg.call_id, msg.name, msg.arguments);
        break;
      case "response.output_item.done":
        if (msg.item?.type === "function_call") this.onFunctionCall(msg.item.call_id, msg.item.name, msg.item.arguments);
        break;
      case "response.done": {
        this.responseInFlight = false;
        const status = msg.response?.status;
        if (status === "cancelled") this.emit("response_cancelled");
        if (status === "failed") this.emit("error", new Error(msg.response?.status_details?.error?.message ?? "The voice model could not answer"));
        this.emit("response_done");
        this.maybeContinue();
        break;
      }
      case "error":
        if (msg.error?.code && BENIGN_ERRORS.has(msg.error.code)) break;
        // A refused response.create never becomes a response: don't wait for it.
        if (this.awaitingCreated) {
          this.awaitingCreated = false;
          this.responseInFlight = false;
        }
        this.emit("error", new Error(msg.error?.message ?? "Voice model error"));
        break;
      default:
        break;
    }
  }

  private userItem(itemId: string | undefined): string {
    return itemId ?? this.currentUserItem ?? `item_${++this.anonItems}`;
  }

  private onUserTranscript(id: string, raw: string): void {
    const before = this.userLines.get(id);
    this.userLines.set(id, raw);
    const text = raw.trim();
    if (text && text !== before?.trim()) this.emit("user_transcript", text, id);
  }

  private onFunctionCall(callId: string | undefined, name: string | undefined, raw: string | undefined) {
    if (!callId || !name || this.seenCalls.has(callId)) return;
    this.seenCalls.add(callId);
    this.pendingCalls.add(callId);
    this.turnHadCalls = true;
    let args: Record<string, unknown> = {};
    try {
      args = raw ? JSON.parse(raw) : {};
    } catch {
      args = {};
    }
    this.emit("function_call", { callId, name, args, rawArguments: raw ?? "" } satisfies FunctionCall);
  }

  /** Asks for a response now, or as soon as the one being generated has finished. */
  private createResponse(): void {
    if (this.responseInFlight) {
      this.responseWanted = true;
      return;
    }
    this.responseWanted = false;
    // Until response.created arrives, a second request would be refused.
    this.responseInFlight = true;
    this.awaitingCreated = true;
    this.send({ type: "response.create" });
  }

  /** Once the turn is over and every call has an output, let the agent continue. */
  private maybeContinue(): void {
    if (this.responseInFlight) return;
    if (this.turnHadCalls && this.pendingCalls.size === 0) {
      this.turnHadCalls = false;
      this.createResponse();
    } else if (this.responseWanted && this.pendingCalls.size === 0) {
      this.createResponse();
    }
  }

  /** Stops the response being generated (its audio already sent is not recalled). */
  cancelResponse(): void {
    if (this.responseInFlight) this.send({ type: "response.cancel" });
  }

  appendAudio(base64: string): void {
    if (this.ready) this.send({ type: "input_audio_buffer.append", audio: base64 });
  }

  /** Adds a user text message (typed input, or a bracketed cue) and asks for a reply. */
  sendText(text: string, { respond = true }: { respond?: boolean } = {}): void {
    this.send({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    if (respond) this.createResponse();
  }

  /** Asks the agent to speak now (greeting, outbound opener). */
  respond(): void {
    this.createResponse();
  }

  sendFunctionResult(callId: string, output: unknown, { respond = true }: { respond?: boolean } = {}): void {
    this.send({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: typeof output === "string" ? output : JSON.stringify(output),
      },
    });
    this.pendingCalls.delete(callId);
    if (!respond) this.turnHadCalls = false;
    this.maybeContinue();
  }

  close(): void {
    this.closed = true;
    this.ready = false;
    this.ws?.close();
  }
}
