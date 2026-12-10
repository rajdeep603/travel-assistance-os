const DEFAULT_MAX_UPLOAD_MB = 10;

export const env = {
  get databaseUrl(): string {
    return process.env.DATABASE_URL ?? "";
  },
  get aiApiKey(): string {
    return process.env.AI_API_KEY ?? "";
  },
  get aiModel(): string {
    return process.env.AI_MODEL || "claude-opus-5-5";
  },
  get appUrl(): string {
    return process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
  },
  get uploadDir(): string {
    return process.env.UPLOAD_DIR || "./uploads";
  },
  /** xAI key for Grok Voice (voice agents). Empty = voice features unavailable. */
  get xaiApiKey(): string {
    return process.env.XAI_API_KEY ?? "";
  },
  /** Pinned so xAI's "-latest" auto-migration can't change behaviour mid-event. */
  get xaiVoiceModel(): string {
    return process.env.XAI_VOICE_MODEL || "grok-voice-3.0";
  },
  /** OpenAI key for GPT Realtime, the other speech-to-speech engine. Empty = it can't be chosen in Settings. */
  get openaiApiKey(): string {
    return process.env.OPENAI_API_KEY ?? "";
  },
  get openaiRealtimeModel(): string {
    return process.env.OPENAI_REALTIME_MODEL || "gpt-realtime-2.1";
  },
  /** The endpoint, when it isn't OpenAI's own (an Azure OpenAI resource, a proxy). */
  get openaiRealtimeUrl(): string {
    return process.env.OPENAI_REALTIME_URL || "wss://api.openai.com/v1/realtime";
  },
  /** One OpenAI voice for every agent (marin, cedar…); empty = each agent's voice is mapped. */
  get openaiVoice(): string {
    return process.env.OPENAI_VOICE ?? "";
  },
  /**
   * The recogniser that writes down what the caller says. An Azure resource
   * only has whisper-1 without a deployment of its own (the others answer
   * "DeploymentNotFound" and the transcript stays empty).
   */
  get openaiTranscriptionModel(): string {
    return process.env.OPENAI_TRANSCRIPTION_MODEL || (/\.azure\.com/i.test(this.openaiRealtimeUrl) ? "whisper-1" : "gpt-4o-transcribe");
  },
  /** The voice engine when Settings hasn't chosen one: "xai" (Grok Voice) or "openai" (GPT Realtime). */
  get voiceEngineDefault(): string {
    return process.env.VOICE_ENGINE ?? "";
  },
  /** Sarvam AI key: the second voice engine, for Hindi and India's regional languages. Empty = those calls stay on Grok Voice. */
  get sarvamApiKey(): string {
    return process.env.SARVAM_API_KEY ?? "";
  },
  /** The chat model behind a Sarvam call: it must call tools. */
  get sarvamChatModel(): string {
    return process.env.SARVAM_CHAT_MODEL || "sarvam-105b-conversations";
  },
  get sarvamVoiceModel(): string {
    return process.env.SARVAM_VOICE_MODEL || "bulbul:v3";
  },
  get sarvamSpeaker(): string {
    return process.env.SARVAM_SPEAKER || "priya";
  },
  get sarvamReasoningEffort(): string {
    return process.env.SARVAM_REASONING_EFFORT ?? "";
  },
  get xaiRealtimeUrl(): string {
    return process.env.XAI_REALTIME_URL || "wss://api.x.ai/v1/realtime";
  },
  /**
   * Where browsers reach the voice gateway. Empty = same origin under /ws
   * (production, behind nginx); in development e.g. ws://localhost:8080.
   */
  get voiceGatewayPublicUrl(): string {
    return process.env.VOICE_GATEWAY_PUBLIC_URL ?? "";
  },
  /** Externally reachable https:// base URL (Twilio webhooks are signed against it). */
  get publicBaseUrl(): string {
    return (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
  },
  get twilioPhoneNumber(): string {
    return process.env.TWILIO_PHONE_NUMBER ?? "";
  },
  /** Who emergencies are warm-transferred to (E.164). */
  get onCallDoctorNumber(): string {
    return process.env.ON_CALL_DOCTOR_NUMBER ?? "";
  },
  get caseManagerNumber(): string {
    return process.env.CASE_MANAGER_NUMBER ?? "";
  },
  /** Agent profile that answers the hotline number. */
  get hotlineAgent(): string {
    return process.env.HOTLINE_AGENT || "inbound-hotline";
  },
  /** The adaptive noise gate on phone calls (room noise never starts a turn or cuts the agent off); "off" disables it. */
  get phoneNoiseGate(): boolean {
    return (process.env.VOICE_PHONE_NOISE_GATE ?? "on").trim().toLowerCase() !== "off";
  },
  /** Cap on simultaneous AI phone calls (cost and capacity guard). */
  get maxConcurrentCalls(): number {
    const n = Number(process.env.MAX_CONCURRENT_CALLS);
    return Number.isFinite(n) && n > 0 ? n : 5;
  },
  /** E.164 numbers outbound AI calls may dial (toll-fraud and demo-safety allowlist). */
  get outboundAllowedNumbers(): string[] {
    return (process.env.OUTBOUND_ALLOWED_NUMBERS ?? "")
      .split(",")
      .map((n) => n.replace(/[^\d+]/g, ""))
      .filter((n) => /^\+\d{8,15}$/.test(n));
  },
  /** Minutes before an unanswered outbound call is retried (once). */
  get outboundRetryMinutes(): number {
    const n = Number(process.env.OUTBOUND_RETRY_MINUTES);
    return Number.isFinite(n) && n > 0 ? n : 30;
  },
  /** How the app reaches the gateway inside the stack (AMD notifications). */
  /** Where the voice gateway reaches the app for work it can't do itself (rendering PDFs). Empty = in-process. */
  get appInternalUrl(): string {
    return (process.env.APP_INTERNAL_URL ?? "").replace(/\/$/, "");
  },
  get voiceGatewayInternalUrl(): string {
    return (process.env.VOICE_GATEWAY_INTERNAL_URL || "http://voice-gateway:8080").replace(/\/$/, "");
  },
  get sendgridApiKey(): string {
    return process.env.SENDGRID_API_KEY ?? "";
  },
  /**
   * Amazon SES over SMTP, set up as in CareTrack. The user and password are SES
   * SMTP credentials, not an IAM key pair; the region is in the host. All five
   * must be set, or SES stays off.
   */
  get sesSmtp(): { host: string; port: number; user: string; password: string; from: string; fromName: string } | null {
    const host = process.env.SES_SMTP_HOST ?? "";
    const port = Number(process.env.SES_SMTP_PORT ?? "");
    const user = process.env.SES_SMTP_USER ?? "";
    const password = process.env.SES_SMTP_PASSWORD ?? "";
    const from = process.env.SES_MAIL_FROM ?? "";
    if (!host || !port || !user || !password || !from) return null;
    return { host, port, user, password, from, fromName: process.env.SES_MAIL_FROM_NAME || "" };
  },
  /**
   * Where a visitor's reply to a meeting follow-up goes (a presenter's own
   * mailbox), since the sender address doesn't take mail. Empty: no Reply-To.
   */
  get followUpReplyTo(): string {
    return (process.env.FOLLOW_UP_REPLY_TO ?? "").trim();
  },
  /**
   * Microsoft 365, for Teams calls proposed from a quotation: an Entra app
   * with the Graph application permission Calendars.ReadWrite (limited in
   * Exchange Online to the organiser's mailbox), and that mailbox. The invite
   * goes out from the organiser's Outlook calendar. All four must be set.
   */
  get microsoftMeetings(): { tenantId: string; clientId: string; clientSecret: string; organizer: string } | null {
    const tenantId = (process.env.MS_TENANT_ID ?? "").trim();
    const clientId = (process.env.MS_CLIENT_ID ?? "").trim();
    const clientSecret = (process.env.MS_CLIENT_SECRET ?? "").trim();
    const organizer = (process.env.MS_MEETING_ORGANIZER ?? "").trim().toLowerCase();
    if (!tenantId || !clientId || !clientSecret || !organizer) return null;
    return { tenantId, clientId, clientSecret, organizer };
  },
  /** Sender for e-mail replies and Letters of Guarantee. */
  get emailFrom(): string {
    return process.env.EMAIL_FROM || "claims@demo-assistance.example";
  },
  /** Shared secret in the inbound e-mail/fax webhook paths. */
  get inboundEmailSecret(): string {
    return process.env.INBOUND_EMAIL_SECRET ?? "";
  },
  get inboundFaxSecret(): string {
    return process.env.INBOUND_FAX_SECRET ?? "";
  },
  /** Letters of Guarantee up to this amount (EUR) are approved without a human. */
  get logAutoApproveLimitEur(): number {
    const n = Number(process.env.LOG_AUTO_APPROVE_LIMIT);
    return Number.isFinite(n) && n >= 0 ? n : 10000;
  },
  /** Days a Letter of Guarantee stays valid. */
  get logValidDays(): number {
    const n = Number(process.env.LOG_VALID_DAYS);
    return Number.isFinite(n) && n > 0 ? n : 7;
  },
  /** Days phone transcripts of real callers are kept before being purged. */
  get callRetentionDays(): number {
    const n = Number(process.env.CALL_DATA_RETENTION_DAYS);
    return Number.isFinite(n) && n > 0 ? n : 30;
  },
  get maxUploadBytes(): number {
    const mb = Number(process.env.MAX_UPLOAD_MB);
    return (Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_UPLOAD_MB) * 1024 * 1024;
  },
};
