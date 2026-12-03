"use client";

/** Connect eTimeOffice, match its employee codes to CRM users, and fetch attendance on demand. */

import { useCallback, useEffect, useState } from "react";
import { Eye, EyeOff, Loader2, RefreshCw, Save, Unplug } from "lucide-react";
import { useToast } from "@/components/ui/Toast";

type Employee = { code: string; name: string; userId: string | null; ignored: boolean; suggestedUserId: string | null };
type Status =
  | { connected: false }
  | {
      connected: true;
      corporateId: string;
      username: string;
      allowCrmClock: boolean;
      lastSyncAt: string | null;
      everyPunch: boolean | null;
      lastError: string | null;
      users: Array<{ id: string; name: string }>;
      employees: Employee[];
    };

const BASE_URL = "/api/settings/integrations/etimeoffice";
const IGNORE = "ignore";

/** `office` 2 is the second office: its own punch machine and its own eTimeOffice sign-in. */
export function EtimeofficeCard({ office = 1 }: { office?: 1 | 2 }) {
  const URL_ = office === 2 ? `${BASE_URL}?office=2` : BASE_URL;
  const toast = useToast();
  const [status, setStatus] = useState<Status | null>(null);
  const [corporateId, setCorporateId] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [allowClock, setAllowClock] = useState(true);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState<"" | "connect" | "match" | "sync" | "disconnect">("");
  const [unmatched, setUnmatched] = useState<Array<{ code: string; name: string }>>([]);

  const load = useCallback(async () => {
    const r = await fetch(URL_, { cache: "no-store" });
    if (!r.ok) return;
    const s = (await r.json()) as Status;
    setStatus(s);
    if (s.connected) {
      setCorporateId(s.corporateId);
      setUsername(s.username);
      setAllowClock(s.allowCrmClock);
      setChoice(Object.fromEntries(s.employees.map((e) => [e.code, e.ignored ? IGNORE : (e.userId ?? e.suggestedUserId ?? "")])));
    }
  }, [URL_]);
  useEffect(() => {
    void load();
  }, [load]);

  async function call(kind: typeof busy, method: string, body: unknown, done: (j: any) => string) {
    setBusy(kind);
    try {
      const r = await fetch(URL_, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        toast.error(j.error ?? `Request failed (${r.status})`, "eTimeOffice");
        return false;
      }
      toast.success(done(j), "eTimeOffice");
      return true;
    } finally {
      setBusy("");
      await load();
    }
  }

  async function connect() {
    const ok = await call("connect", "PUT", { corporateId, username, password: password || undefined, allowCrmClock: allowClock }, (j) =>
      `Connected. eTimeOffice listed ${j.employees} employees.`
    );
    if (ok) setPassword("");
  }

  function saveMatching() {
    const map: Record<string, string> = {};
    for (const [code, v] of Object.entries(choice)) {
      if (v === IGNORE) map[code] = "";
      else if (v) map[code] = v;
    }
    void call("match", "PATCH", { map }, () => "Matching saved. Now press Fetch attendance.");
  }

  function sync() {
    void call("sync", "POST", from || to ? { from: from || undefined, to: to || undefined } : {}, (j) => {
      setUnmatched(j.unmatched ?? []);
      return `${j.matched} punch days read, ${j.updated} attendance entries added or updated.`;
    });
  }

  if (!status) {
    return (
      <div className="card-surface p-4 text-sm text-muted-foreground flex items-center gap-2">
        <Loader2 className="size-4 animate-spin" /> Loading…
      </div>
    );
  }

  const spin = (k: typeof busy, icon: React.ReactNode) => (busy === k ? <Loader2 className="size-3.5 animate-spin" /> : icon);

  return (
    <div className="space-y-4">
      <div className="card-surface p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-semibold">1. Sign-in</h2>
          <span className="chip text-[11px] bg-secondary">{status.connected ? "Connected" : "Not connected"}</span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <div className="text-xs font-medium mb-1">Corporate ID</div>
            <input value={corporateId} onChange={(e) => setCorporateId(e.target.value)} className="input-base w-full" autoComplete="off" />
          </label>
          <label className="block">
            <div className="text-xs font-medium mb-1">Username</div>
            <input value={username} onChange={(e) => setUsername(e.target.value)} className="input-base w-full" autoComplete="off" />
          </label>
        </div>
        <label className="block">
          <div className="text-xs font-medium mb-1">Password</div>
          <div className="flex gap-2">
            <input
              type={show ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="input-base w-full"
              autoComplete="new-password"
              placeholder={status.connected ? "Saved - type only to change it" : ""}
            />
            <button type="button" onClick={() => setShow((s) => !s)} className="btn-secondary" aria-label={show ? "Hide password" : "Show password"}>
              {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </label>
        {office === 1 && (
          <label className="flex items-start gap-2 text-sm cursor-pointer">
            <input type="checkbox" className="size-4 rounded mt-0.5" checked={allowClock} onChange={(e) => setAllowClock(e.target.checked)} />
            <span>
              Let staff clock in / out in the CRM when away from the office
              <span className="block text-xs text-muted-foreground">Once each per day. Machine punches the same day are combined with it.</span>
            </span>
          </label>
        )}
        <div className="flex gap-2 flex-wrap">
          <button
            type="button"
            onClick={connect}
            disabled={!!busy || !corporateId.trim() || !username.trim() || (!status.connected && !password)}
            className="btn-primary text-sm inline-flex items-center gap-1.5"
          >
            {spin("connect", <Save className="size-3.5" />)} Test and save
          </button>
          {status.connected && (
            <button
              type="button"
              onClick={() => window.confirm("Disconnect eTimeOffice? Attendance already brought in stays.") && void call("disconnect", "DELETE", null, () => "Disconnected")}
              disabled={!!busy}
              className="btn-ghost text-sm inline-flex items-center gap-1.5 text-destructive"
            >
              {spin("disconnect", <Unplug className="size-3.5" />)} Disconnect
            </button>
          )}
        </div>
      </div>

      {status.connected && (
        <>
          <div className="card-surface p-4 space-y-3">
            <div>
              <h2 className="font-semibold">2. Match employees</h2>
              <p className="text-xs text-muted-foreground">
                Choose the CRM user for each eTimeOffice employee. Likely matches by name are filled in - check them, then save. Only
                employees matched to a CRM user are tracked; everyone else on the machine is skipped.
              </p>
            </div>
            {status.employees.length === 0 ? (
              <p className="text-sm text-muted-foreground">No employees listed yet. Press Fetch attendance below.</p>
            ) : (
              <div className="max-h-96 overflow-y-auto divide-y">
                {status.employees.map((e) => (
                  <div key={e.code} className="flex items-center gap-3 py-1.5 text-sm">
                    <span className="tabular-nums text-xs text-muted-foreground w-12">{e.code}</span>
                    <span className="flex-1 truncate">{e.name || "—"}</span>
                    {e.suggestedUserId && choice[e.code] === e.suggestedUserId && <span className="chip text-[10px] bg-secondary">check</span>}
                    <select value={choice[e.code] ?? ""} onChange={(ev) => setChoice((c) => ({ ...c, [e.code]: ev.target.value }))} className="input-base text-sm w-56">
                      <option value="">— not matched —</option>
                      <option value={IGNORE}>Ignore this employee</option>
                      {status.users.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            )}
            <button type="button" onClick={saveMatching} disabled={!!busy || !status.employees.length} className="btn-primary text-sm inline-flex items-center gap-1.5">
              {spin("match", <Save className="size-3.5" />)} Save matching
            </button>
          </div>

          <div className="card-surface p-4 space-y-3">
            <div>
              <h2 className="font-semibold">3. Attendance</h2>
              <p className="text-xs text-muted-foreground">
                Fetched automatically every 5 minutes, every day. If it could not run for a while, it catches up on the missed days (up to 31). To bring in
                earlier days, choose a range. Entries corrected by hand are left as they are.
              </p>
            </div>
            <div className="flex items-end gap-2 flex-wrap">
              <label className="block">
                <div className="text-xs font-medium mb-1">From</div>
                <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="input-base" />
              </label>
              <label className="block">
                <div className="text-xs font-medium mb-1">To</div>
                <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="input-base" />
              </label>
              <button type="button" onClick={sync} disabled={!!busy} className="btn-secondary text-sm inline-flex items-center gap-1.5">
                {spin("sync", <RefreshCw className="size-3.5" />)} Fetch attendance
              </button>
            </div>
            <p className="text-xs text-muted-foreground">
              Last fetched: {status.lastSyncAt ? new Date(status.lastSyncAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "not yet"}
            </p>
            {status.everyPunch != null && (
              <p className="text-xs text-muted-foreground">
                {status.everyPunch ? "Every punch is being read, including breaks." : "Only each day's first in and last out could be read."}
              </p>
            )}
            {status.lastError && <p className="text-xs text-destructive">{status.lastError}</p>}
            {unmatched.length > 0 && (
              <p className="text-xs text-destructive">
                Not matched to a CRM user, so skipped: {unmatched.map((u) => `${u.code} ${u.name}`.trim()).join(", ")}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
