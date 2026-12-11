import { useEffect, useRef, useState } from "react";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Link } from "wouter";
import { SEO } from "@/components/SEO";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const pagePath = "/admin/owner-passkey";
const apiPath = "/api/admin/auth/owner-passkey";
const passkeyStates = ["disabled", "google_required", "enroll", "authenticate"] as const;
type PasskeyState = typeof passkeyStates[number];
type RegistrationOptions = Parameters<typeof startRegistration>[0]["optionsJSON"];
type AuthenticationOptions = Parameters<typeof startAuthentication>[0]["optionsJSON"];

async function passkeyRequest<T>(endpoint: string, signal: AbortSignal, body?: object): Promise<T> {
  const headers = new Headers({ Accept: "application/json" });
  const request: RequestInit = {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers,
    signal,
  };
  if (body !== undefined) {
    request.method = "POST";
    headers.set("Content-Type", "application/json");
    request.body = JSON.stringify(body);
  }
  const response = await fetch(`${apiPath}/${endpoint}`, request);
  if (!response.ok) throw new Error("Owner passkey request failed");
  return response.json();
}

async function readPasskeyState(signal: AbortSignal): Promise<PasskeyState> {
  const { state } = await passkeyRequest<{ state: unknown }>("status", signal);
  const current = passkeyStates.find(value => value === state);
  if (current === undefined) throw new Error("Owner passkey status unavailable");
  return current;
}

export default function AdminOwnerPasskey() {
  const [state, setState] = useState<PasskeyState | "loading" | "unavailable">("loading");
  const [enrollmentCode, setEnrollmentCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string }>();
  const activeRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const request = new AbortController();
    void readPasskeyState(request.signal).then(
      current => { if (!request.signal.aborted) setState(current); },
      () => { if (!request.signal.aborted) setState("unavailable"); },
    );
    return () => {
      request.abort();
      activeRequest.current?.abort();
    };
  }, []);

  const supportsPasskeys = typeof window !== "undefined" && window.isSecureContext && !!window.PublicKeyCredential;
  const needsPasskeys = state === "google_required" || state === "enroll" || state === "authenticate";

  async function usePasskey(action: "enroll" | "authenticate") {
    if (activeRequest.current || !supportsPasskeys) return;
    const code = enrollmentCode.trim();
    setEnrollmentCode("");
    const controller = new AbortController();
    activeRequest.current = controller;
    const { signal } = controller;
    setBusy(true);
    setFeedback(undefined);

    try {
      if (action === "enroll") {
        const optionsJSON = await passkeyRequest<RegistrationOptions>("register/options", signal, { enrollmentCode: code });
        const response = await startRegistration({ optionsJSON });
        const result = await passkeyRequest<{ state: unknown }>("register/finish", signal, { enrollmentCode: code, response });
        if (result.state !== "authenticate") throw new Error("Owner passkey setup failed");
        if (signal.aborted) return;
        setState("authenticate");
        setFeedback({ error: false, message: "Passkey saved. Use it now to open the privacy view." });
      } else {
        const optionsJSON = await passkeyRequest<AuthenticationOptions>("authenticate/options", signal, {});
        const response = await startAuthentication({ optionsJSON });
        const result = await passkeyRequest<{ ok: unknown }>("authenticate/finish", signal, { response });
        if (result.ok !== true) throw new Error("Owner passkey sign-in failed");
        if (!signal.aborted) window.location.assign("/admin/ropa");
      }
    } catch {
      if (signal.aborted) return;
      const current = await readPasskeyState(signal).catch(() => undefined);
      if (signal.aborted) return;
      if (current !== undefined) setState(current);
      if (current === "disabled") return;
      const message = current === "google_required"
        ? "Your sign-in ended. Start with Google again."
        : action === "enroll" && current !== "authenticate"
          ? "Passkey setup could not finish. Enter the setup code again to retry."
          : "The passkey step could not finish. Use your passkey to try again.";
      setFeedback({ error: true, message });
    } finally {
      activeRequest.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <section className="min-h-screen bg-[#0a0a0a] px-4 pb-16 pt-28 text-white" aria-labelledby="owner-passkey-title">
      <SEO title="Website owner sign-in" description="Secure website owner sign-in." canonicalPath={pagePath} noIndex />
      <Card className="mx-auto max-w-md border-white/10 bg-white/5">
        <CardHeader>
          <h1 id="owner-passkey-title" className="text-2xl font-semibold text-white">Website owner sign-in</h1>
        </CardHeader>
        <CardContent className="space-y-4">
          {state === "loading" && <p role="status">Checking owner sign-in…</p>}
          {state === "disabled" && <p role="status">Owner passkey sign-in is currently off.</p>}
          {state === "unavailable" && <>
            <p role="alert">Owner passkey sign-in is unavailable. Try checking again.</p>
            <Button type="button" onClick={() => window.location.reload()}>Check again</Button>
          </>}
          {needsPasskeys && !supportsPasskeys && <p role="alert">Use a browser and device that support passkeys.</p>}
          {state === "google_required" && supportsPasskeys && <>
            <p className="text-white/80">Start with the Google account approved for the website owner. Then use your Green Elephant passkey.</p>
            <Button asChild className="w-full bg-white text-black">
              <a href="/api/admin/auth/google/owner-passkey">Continue with Google</a>
            </Button>
          </>}
          {state === "enroll" && supportsPasskeys && (
            <form
              className="space-y-3"
              onSubmit={event => {
                event.preventDefault();
                if (enrollmentCode.trim()) void usePasskey("enroll");
              }}
            >
              <p id="owner-passkey-code-help" className="text-white/80">
                Enter the one-time setup code from the website operator. Your device will guide you through saving a passkey.
              </p>
              <Label htmlFor="owner-passkey-code">Setup code</Label>
              <Input
                type="password"
                id="owner-passkey-code"
                aria-describedby="owner-passkey-code-help"
                value={enrollmentCode}
                onChange={event => setEnrollmentCode(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={busy}
                required
              />
              <Button type="submit" className="w-full" disabled={busy}>Set up passkey</Button>
            </form>
          )}
          {state === "authenticate" && supportsPasskeys && <>
            <p className="text-white/80">Use the passkey you set up for this website.</p>
            <Button type="button" className="w-full" disabled={busy} onClick={() => void usePasskey("authenticate")}>
              Use passkey
            </Button>
          </>}
          {busy && <p role="status">Follow your browser’s passkey prompt.</p>}
          {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}
          <p>
            <Link href="/admin/login" className="text-sm text-white/80 underline underline-offset-4">
              Back to admin sign-in
            </Link>
          </p>
        </CardContent>
      </Card>
    </section>
  );
}
