"use client";

import { useCallback, useEffect, useState } from "react";
import { AudioLines, Check, Loader2 } from "lucide-react";
import { Card, ErrorBanner, PageHeader, SectionTitle, Skeleton, TILE_TONES, readApiError } from "@/components/ui";
import { formatDateTime } from "@/lib/format";

interface Engine {
  id: "xai" | "openai";
  label: string;
  provider: string;
  model: string;
  configured: boolean;
  /** The server setting that is missing, when the engine isn't set up. */
  missing: string | null;
}

interface VoiceEngineState {
  engine: Engine["id"];
  active: Engine["id"];
  updatedBy: string | null;
  updatedAt: string | null;
  engines: Engine[];
  sarvam: boolean;
}

const ABOUT: Record<Engine["id"], string> = {
  xai: "The model the agents were tuned on. Recognises the names and references each agent expects.",
  openai: "OpenAI's speech-to-speech model. The same agents, tools and languages, with OpenAI's voices.",
};

export default function SettingsPage() {
  const [state, setState] = useState<VoiceEngineState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<Engine["id"] | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/settings/voice-engine");
    if (!res.ok) return setError(await readApiError(res, "The settings could not be loaded."));
    setState(await res.json());
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function choose(engine: Engine["id"]) {
    if (!state || saving || engine === state.engine) return;
    setSaving(engine);
    setError(null);
    setSaved(false);
    const res = await fetch("/api/settings/voice-engine", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ engine }),
    });
    setSaving(null);
    if (!res.ok) return setError(await readApiError(res, "The voice model could not be changed."));
    setState(await res.json());
    setSaved(true);
  }

  const chosen = state?.engines.find((e) => e.id === state.engine);
  const active = state?.engines.find((e) => e.id === state.active);

  return (
    <div>
      <PageHeader title="Settings" subtitle="Workspace choices that apply to everyone, from the next action on." />
      {error ? <ErrorBanner message={error} /> : null}

      <Card className="max-w-4xl p-5 md:p-6">
        <div className="flex items-start gap-3">
          <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${TILE_TONES.violet}`}>
            <AudioLines size={20} aria-hidden />
          </span>
          <div className="min-w-0">
            <SectionTitle>Voice model</SectionTitle>
            <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted">
              The speech model behind every voice agent: the hotline, outbound calls, browser sessions, the internal assistant&apos;s voice mode and the live interpreter. A change applies to calls that start from now on; a call in progress stays on its model.
            </p>
          </div>
        </div>

        {!state ? (
          <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-2">
            <Skeleton className="h-36" />
            <Skeleton className="h-36" />
          </div>
        ) : (
          <div role="radiogroup" aria-label="Voice model" className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-2">
            {state.engines.map((e) => {
              const selected = e.id === state.engine;
              return (
                <button
                  key={e.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!e.configured || Boolean(saving)}
                  onClick={() => void choose(e.id)}
                  className={`flex h-full flex-col rounded-2xl border p-4 text-start transition-colors duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed ${
                    selected ? "border-brand bg-brand/5 ring-1 ring-brand" : e.configured ? "border-line bg-surface hover:border-brand/40" : "border-line bg-canvas"
                  }`}
                >
                  <span className="flex w-full items-center justify-between gap-3">
                    <span className={`text-lg font-semibold ${e.configured ? "text-ink" : "text-muted"}`} translate="no">
                      {e.label}
                    </span>
                    <span
                      aria-hidden
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${selected ? "border-brand bg-brand text-white" : "border-line bg-surface"}`}
                    >
                      {saving === e.id ? <Loader2 size={12} className="animate-spin text-brand" /> : selected ? <Check size={12} strokeWidth={3} /> : null}
                    </span>
                  </span>
                  <span className="mt-0.5 text-xs font-medium text-muted tabular-nums" translate="no">
                    {e.provider} · {e.model}
                  </span>
                  <span className="mt-2.5 text-sm leading-relaxed text-slate-600">{ABOUT[e.id]}</span>
                  <span className="mt-auto pt-3 text-xs font-medium">
                    {e.configured ? (
                      <span className={selected ? "text-brand" : "text-muted"}>{selected ? "In use for new calls" : "Ready to use"}</span>
                    ) : (
                      <span className="text-amber-700">
                        Not set up on this server: <span translate="no">{e.missing}</span> is missing
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {state && chosen && active && active.id !== chosen.id ? (
          <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-800">
            <span translate="no">{chosen.label}</span> has no key on this server, so calls run on <span translate="no">{active.label}</span> until it is set up.
          </p>
        ) : null}
        {saved && chosen ? (
          <p role="status" className="mt-4 animate-fade-up text-sm font-medium text-brand">
            Saved. Calls that start from now on use <span translate="no">{chosen.label}</span>.
          </p>
        ) : null}
        {state ? (
          <p className="mt-4 text-xs leading-relaxed text-muted">
            {state.updatedAt ? (
              <>
                Last changed {formatDateTime(state.updatedAt)}
                {state.updatedBy ? <> by {state.updatedBy}</> : null}.{" "}
              </>
            ) : null}
            {state.sarvam ? "Calls that ask for the Indian-language engine in their brief keep using it." : null}
          </p>
        ) : null}
      </Card>
    </div>
  );
}
