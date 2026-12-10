import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { OpenAiRealtimeSession, openAiVoice } from "@/lib/voice/realtime/openai-session";

// The GPT Realtime session against a scripted stand-in for OpenAI's endpoint:
// what it sends to configure a call, and how the server's events come out as
// the events the bridge listens to.

type Ev = Record<string, any>;

async function fake() {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const received: Ev[] = [];
  const headers: Record<string, unknown>[] = [];
  let socket: WebSocket | null = null;
  let url = "";
  wss.on("connection", (ws, req) => {
    socket = ws;
    url = req.url ?? "";
    headers.push(req.headers);
    ws.on("message", (raw) => {
      const e = JSON.parse(raw.toString());
      received.push(e);
      if (e.type === "session.update") ws.send(JSON.stringify({ type: "session.updated" }));
    });
    ws.send(JSON.stringify({ type: "session.created", session: { id: "sess_1" } }));
  });
  return {
    port: (wss.address() as { port: number }).port,
    received,
    headers,
    get url() {
      return url;
    },
    send: (e: Ev) => socket!.send(JSON.stringify(e)),
    of: (type: string) => received.filter((e) => e.type === type),
    close: () => new Promise<void>((r) => wss.close(() => r())),
  };
}

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
let server: Awaited<ReturnType<typeof fake>> | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function open(config: Partial<ConstructorParameters<typeof OpenAiRealtimeSession>[0]["config"]> = {}) {
  server = await fake();
  const session = new OpenAiRealtimeSession({
    apiKey: "sk-test",
    model: "gpt-realtime-test",
    url: `ws://127.0.0.1:${server.port}`,
    config: {
      instructions: "You are Ada.",
      voice: "eve",
      input: { type: "audio/pcmu" },
      output: { type: "audio/pcmu" },
      tools: [{ type: "function", name: "end_call", description: "Ends the call", parameters: { type: "object", properties: {} } }],
      languageHint: "pt-BR",
      keyterms: ["CASE", "Kadıköy"],
      ...config,
    },
  });
  await session.connect();
  return { session, server };
}

describe("GPT Realtime session", () => {
  it("configures the call in OpenAI's shape", async () => {
    const { session, server } = await open();
    expect(server.url).toBe("/?model=gpt-realtime-test");
    expect(server.headers[0].authorization).toBe("Bearer sk-test");
    const s = server.of("session.update")[0].session;
    expect(s.type).toBe("realtime");
    expect(s.instructions).toBe("You are Ada.");
    expect(s.audio.input.format).toEqual({ type: "audio/pcmu" });
    expect(s.audio.output).toEqual({ format: { type: "audio/pcmu" }, voice: "marin" });
    expect(s.audio.input.turn_detection.type).toBe("server_vad");
    expect(s.audio.input.transcription.language).toBe("pt");
    expect(s.audio.input.transcription.prompt).toContain("Kadıköy");
    expect(s.tools[0].name).toBe("end_call");
    session.close();
  });

  it("maps the agents' voices and keeps the browser at 24 kHz", async () => {
    expect(openAiVoice("ara")).toBe("marin");
    expect(openAiVoice("rex")).toBe("cedar");
    expect(openAiVoice("unknown")).toBe("marin");
    expect(openAiVoice("eve", "coral")).toBe("coral");
    const { session, server } = await open({ input: { type: "audio/pcm", rate: 24000 }, output: { type: "audio/pcm", rate: 24000 } });
    expect(server.of("session.update")[0].session.audio.input.format).toEqual({ type: "audio/pcm", rate: 24000 });
    session.close();
  });

  it("turns a spoken answer and the caller's words into the bridge's events", async () => {
    const { session, server } = await open();
    const seen: string[] = [];
    session.on("response_started", () => seen.push("started"));
    session.on("audio", (b) => seen.push(`audio:${b}`));
    session.on("agent_transcript_done", (t) => seen.push(`agent:${t}`));
    session.on("user_transcript", (t, id) => seen.push(`user:${id}:${t}`));
    session.on("response_cancelled", () => seen.push("cancelled"));
    session.on("response_done", () => seen.push("done"));

    session.sendText("[The call has connected.]");
    await tick();
    expect(server.of("response.create")).toHaveLength(1);
    server.send({ type: "response.created" });
    server.send({ type: "response.output_audio.delta", delta: "AAAA" });
    server.send({ type: "response.output_audio_transcript.delta", delta: "Hello" });
    server.send({ type: "response.output_audio_transcript.done", transcript: "Hello there." });
    server.send({ type: "response.done", response: { status: "completed" } });
    server.send({ type: "input_audio_buffer.speech_started", item_id: "i1" });
    server.send({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", delta: "I need " });
    server.send({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", delta: "a doctor" });
    server.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "i1", transcript: "I need a doctor." });
    server.send({ type: "response.created" });
    server.send({ type: "response.done", response: { status: "cancelled" } });
    await tick();
    expect(seen).toEqual(["started", "audio:AAAA", "agent:Hello there.", "done", "user:i1:I need", "user:i1:I need a doctor", "user:i1:I need a doctor.", "started", "cancelled", "done"]);
    session.close();
  });

  it("answers function calls once, and continues when every call has its result", async () => {
    const { session, server } = await open();
    const calls: string[] = [];
    session.on("function_call", (c) => calls.push(`${c.name}:${c.callId}:${JSON.stringify(c.args)}`));
    server.send({ type: "response.created" });
    server.send({ type: "response.function_call_arguments.done", call_id: "c1", name: "search", arguments: '{"q":"a"}' });
    server.send({ type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "search", arguments: '{"q":"a"}' } });
    server.send({ type: "response.output_item.done", item: { type: "function_call", call_id: "c2", name: "lookup", arguments: "{}" } });
    server.send({ type: "response.done", response: { status: "completed" } });
    await tick();
    expect(calls).toEqual(['search:c1:{"q":"a"}', "lookup:c2:{}"]);
    session.sendFunctionResult("c1", { ok: true });
    await tick();
    expect(server.of("response.create")).toHaveLength(0);
    session.sendFunctionResult("c2", "done");
    await tick();
    expect(server.of("response.create")).toHaveLength(1);
    const outputs = server.of("conversation.item.create").map((e) => e.item);
    expect(outputs).toEqual([
      { type: "function_call_output", call_id: "c1", output: '{"ok":true}' },
      { type: "function_call_output", call_id: "c2", output: "done" },
    ]);
    session.close();
  });

  it("holds a request for a response until the one being generated has finished", async () => {
    const { session, server } = await open();
    const errors: string[] = [];
    session.on("error", (e) => errors.push(e.message));
    server.send({ type: "response.created" });
    await tick();
    session.sendText("[The caller typed on the keypad: 42]");
    await tick();
    expect(server.of("response.create")).toHaveLength(0);
    server.send({ type: "response.done", response: { status: "completed" } });
    await tick();
    expect(server.of("response.create")).toHaveLength(1);
    // Asking to cancel when nothing is being generated is not a fault of the call.
    server.send({ type: "error", error: { code: "response_cancel_not_active", message: "no active response" } });
    // A refused request doesn't leave the session waiting for ever.
    server.send({ type: "error", error: { code: "invalid_request_error", message: "bad" } });
    await tick();
    expect(errors).toEqual(["bad"]);
    session.respond();
    await tick();
    expect(server.of("response.create")).toHaveLength(2);
    session.close();
  });

  it("rejects when the endpoint refuses the session", async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    wss.on("connection", (ws) => ws.send(JSON.stringify({ type: "error", error: { message: "Incorrect API key" } })));
    const session = new OpenAiRealtimeSession({
      apiKey: "bad",
      model: "m",
      url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`,
      config: { instructions: "", voice: "eve", input: { type: "audio/pcmu" }, output: { type: "audio/pcmu" } },
    });
    await expect(session.connect()).rejects.toThrow("Incorrect API key");
    session.close();
    await new Promise<void>((r) => wss.close(() => r()));
  });
});
