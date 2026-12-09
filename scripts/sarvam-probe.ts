// ---------------------------------------------------------------------------
// Drives the Sarvam voice engine (src/lib/voice/realtime/sarvam-session.ts)
// directly, without a database or a bridge: an agent's real instructions and
// tool definitions, a scripted caller, and canned tool results.
//
//   npx tsx scripts/sarvam-probe.ts --language Tamil --lang ta \
//     --say "வணக்கம், …" --text "My number is 98400 55123" --save out.wav
//
// --say speaks the turn with a macOS voice through the recogniser (the whole
// loop); --text types it (chat model and voice only). --channel PHONE (μ-law
// 8 kHz, default) or BROWSER (PCM 24 kHz). --agent picks the agent (default
// the East West Rescue alarm centre). Prints what was heard, what was said,
// the tools called and the delay from the end of the caller's turn to the
// first sound of the answer. Needs SARVAM_API_KEY; --say needs macOS.
// ---------------------------------------------------------------------------

import "dotenv/config";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getAgent } from "@/lib/voice/agents/registry";
import { mulawToLinear } from "@/lib/voice/g711";
import { SarvamVoiceSession } from "@/lib/voice/realtime/sarvam-session";
import type { AudioFormat } from "@/lib/voice/realtime/xai-session";
import { realtimeTools } from "@/lib/voice/tools/registry";

const VOICES: Record<string, string> = { en: "Tara", hi: "Lekha", ta: "Vani", te: "Geeta", bn: "Piya" };

const a = process.argv.slice(2);
const opts = { agent: "inbound-ewr-alarm-centre", language: "", lang: "hi", channel: "PHONE", save: "", hold: 4000, turns: [] as { text: string; typed: boolean }[] };
for (let i = 0; i < a.length; i++) {
  const v = a[i + 1];
  if (a[i] === "--agent") opts.agent = v;
  else if (a[i] === "--language") opts.language = v;
  else if (a[i] === "--lang") opts.lang = v;
  else if (a[i] === "--channel") opts.channel = v;
  else if (a[i] === "--save") opts.save = v;
  else if (a[i] === "--hold") opts.hold = Number(v);
  else if (a[i] === "--say") opts.turns.push({ text: v, typed: false });
  else if (a[i] === "--text") opts.turns.push({ text: v, typed: true });
  else continue;
  i++;
}

const phone = opts.channel !== "BROWSER";
const format: AudioFormat = phone ? { type: "audio/pcmu" } : { type: "audio/pcm", rate: 24_000 };
const FRAME_MS = 20;
const frameBytes = phone ? 160 : 960;
const silence = Buffer.alloc(frameBytes, phone ? 0xff : 0);
const dir = mkdtempSync(path.join(tmpdir(), "sarvam-probe-"));

/** A caller's turn as raw audio in the leg's format. */
function spoken(text: string, n: number): Buffer {
  const aiff = path.join(dir, `t${n}.aiff`);
  const wav = path.join(dir, `t${n}.wav`);
  execFileSync("say", ["-v", VOICES[opts.lang] ?? "Tara", "-o", aiff, text]);
  execFileSync("afconvert", ["-f", "WAVE", "-d", phone ? "ulaw@8000" : "LEI16@24000", "-c", "1", aiff, wav]);
  const file = readFileSync(wav);
  const at = file.indexOf(Buffer.from("data"));
  return file.subarray(at + 8);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(14, 23);

async function main() {
  const profile = getAgent(opts.agent);
  if (!profile) throw new Error(`Unknown agent ${opts.agent}`);
  if (!process.env.SARVAM_API_KEY) throw new Error("SARVAM_API_KEY is not set");
  const now = new Date();
  const instructions = profile.instructions({
    callRef: "CALL-PROBE",
    channel: phone ? "PHONE" : "BROWSER",
    today: now.toISOString().slice(0, 10),
    weekday: now.toLocaleDateString("en-GB", { weekday: "long" }),
    time: now.toISOString().slice(11, 16),
    linkedCase: null,
    brief: {
      client: "East West Rescue",
      about: "medical assistance and air ambulance company in New Delhi, India; alarm centre open 24 hours a day, every day of the year",
      callback_promise: "a duty coordinator calls back within 15 minutes",
      local_emergency_number: "112 in India",
      ...(opts.language ? { opening_language: opts.language } : {}),
    },
    language: null,
    rehearsal: null,
    operatingFor: null,
  });

  const session = new SarvamVoiceSession({
    apiKey: process.env.SARVAM_API_KEY,
    config: { instructions, voice: profile.voice, input: format, output: format, tools: realtimeTools(profile.tools) },
    language: opts.language || null,
    llmModel: process.env.SARVAM_CHAT_MODEL || undefined,
    ttsModel: process.env.SARVAM_VOICE_MODEL || undefined,
    speaker: process.env.SARVAM_SPEAKER || undefined,
    reasoningEffort: process.env.SARVAM_REASONING_EFFORT || undefined,
  });

  const audio: Buffer[] = [];
  let audioBytes = 0;
  let busy = false;
  let turnEndedAt = 0;
  let waitingFirstAudio = false;
  /** When the agent's audio received so far will have finished playing. */
  let playUntil = 0;
  const bytesPerMs = phone ? 8 : 48;

  session.on("audio", (b64) => {
    const buf = Buffer.from(b64, "base64");
    audio.push(buf);
    audioBytes += buf.length;
    playUntil = Math.max(playUntil, Date.now()) + buf.length / bytesPerMs;
    if (waitingFirstAudio && turnEndedAt) {
      console.log(`      ⏱  first sound ${Date.now() - turnEndedAt} ms after the caller stopped`);
      waitingFirstAudio = false;
    }
  });
  session.on("response_started", () => (busy = true));
  session.on("response_done", () => (busy = false));
  session.on("response_cancelled", () => console.log(`${stamp()}   (answer cut off)`));
  session.on("speech_started", () => console.log(`${stamp()}   (caller speaks)`));
  session.on("agent_transcript_done", (t) => console.log(`${stamp()} AGENT  ${t}`));
  const heard = new Map<string, string>();
  session.on("user_transcript", (t, id) => heard.set(id, t));
  session.on("error", (err) => console.log(`${stamp()} ERROR  ${err.message}`));
  session.on("closed", (code) => console.log(`${stamp()} closed ${code}`));
  session.on("function_call", ({ callId, name, args }) => {
    console.log(`${stamp()} TOOL   ${name} ${JSON.stringify(args)}`);
    const result =
      name === "ewr_open_case"
        ? { ok: true, case_number: "EW-41830", say: "The case is open. A duty coordinator calls back within 15 minutes." }
        : name === "end_call"
          ? { ok: true }
          : { ok: true, recorded: true };
    setTimeout(() => session.sendFunctionResult(callId, result, { respond: name !== "end_call" && name !== "ewr_record_call" }), 150);
  });

  const t0 = Date.now();
  await session.connect();
  console.log(`${stamp()} ready in ${Date.now() - t0} ms (${opts.language || "language detected"}, ${opts.channel})`);

  // The leg: a steady stream of frames, speech when there is some, silence otherwise.
  let queue: Buffer = Buffer.alloc(0);
  let speaking = false;
  const ticker = setInterval(() => {
    if (queue.length >= frameBytes) {
      session.appendAudio(queue.subarray(0, frameBytes).toString("base64"));
      queue = queue.subarray(frameBytes);
      if (queue.length < frameBytes && speaking) {
        speaking = false;
        turnEndedAt = Date.now();
        waitingFirstAudio = true;
      }
    } else session.appendAudio(silence.toString("base64"));
  }, FRAME_MS);

  const settle = async (max = 40_000) => {
    const until = Date.now() + max;
    await sleep(600);
    while (Date.now() < until && (busy || Date.now() < playUntil || speaking)) await sleep(100);
    await sleep(400);
  };

  turnEndedAt = Date.now();
  waitingFirstAudio = true;
  session.sendText(profile.openingCue);
  await settle();

  let n = 0;
  for (const turn of opts.turns) {
    n += 1;
    const before = heard.size;
    if (turn.typed) {
      console.log(`${stamp()} CALLER (typed) ${turn.text}`);
      turnEndedAt = Date.now();
      waitingFirstAudio = true;
      session.sendText(turn.text);
    } else {
      console.log(`${stamp()} CALLER (spoken) ${turn.text}`);
      queue = Buffer.concat([queue, spoken(turn.text, n)]);
      speaking = true;
      while (speaking) await sleep(50);
      // Wait for the recogniser's final.
      for (let i = 0; i < 60 && heard.size === before && !busy; i++) await sleep(100);
      console.log(`${stamp()}   heard ▷ ${[...heard.values()].slice(before).join(" | ") || "(nothing)"}`);
    }
    await settle();
  }
  await sleep(opts.hold);
  clearInterval(ticker);
  session.close();

  if (opts.save && audioBytes) {
    const raw = Buffer.concat(audio);
    const pcm = phone ? Buffer.alloc(raw.length * 2) : raw;
    if (phone) for (let i = 0; i < raw.length; i++) pcm.writeInt16LE(mulawToLinear(raw[i]), i * 2);
    const rate = phone ? 8000 : 24_000;
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    writeFileSync(opts.save, Buffer.concat([header, pcm]));
    console.log(`saved ${opts.save} (${(pcm.length / 2 / rate).toFixed(1)} s)`);
  }
  await sleep(300);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
