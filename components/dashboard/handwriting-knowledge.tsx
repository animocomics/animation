"use client";

import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, BookOpenCheck, BrainCircuit, CircleDot, Database, Download, Gauge, Play, RefreshCw, Search, Square, Timer, UsersRound, Zap, Bot,
} from "lucide-react";
import { faNumber } from "../../lib/utils";

/**
 * The handwriting knowledge base, inside the platform.
 *
 * What this page claims and what it refuses to claim, in the order they appear:
 *
 *   - the count of real samples, words and writers, read from the base each time it loads;
 *   - the self-measured accuracy (leave-one-out, computed by the server, on these samples);
 *   - for any word, the real pads that contain it and how many different people wrote it;
 *   - a nearest-neighbour search over the whole base, in under a millisecond, with no model.
 *
 * It never shows a sample that was generated here, and it never presents the matcher as a
 * reader: the numbers on this page are the reason to trust it exactly as far as they go.
 */

type Status = {
  stats: { samples: number; words: number; writers: number; corpora: number; bytes: number };
  /** The loop that keeps learning without anyone pressing a button. */
  background?: BackgroundState;
  topWords?: Array<{ word: string; samples: number }>;
  /** What the base learned from its own sheets — separate from the dictionary. */
  vocabulary?: { learned: number; waiting: number; sheetsNeeded: number; recent: string[] };
  accuracy: { queries: number; top1: number; top5: number; words: number; chance: number; ms: number; sure?: number; sureCorrect?: number };
  crawl: {
    running: boolean;
    stopped: boolean;
    startedAt: number;
    fetched: number;
    indexed: number;
    requests: number;
    wordMisses: number;
    current: string;
    lastError: string;
    via: string;
    log: Array<{ at: number; level: string; message: string }>;
  };
};

type Evidence = {
  word: string;
  query: string;
  normalised: string;
  inLexicon: boolean;
  lexiconSize: number;
  samples: number;
  writers: number;
  examples: Array<{ id: string; writer: string; type: string; strokes: number; lines: string[]; sig: number[]; aspect: number }>;
};

type Match = { distance: number; word: string; writer: string; id: string; sameWriter: boolean | null };
type Verdict =
  | { verdict: "match"; word: string; distance: number; samples: number; writers: number; siblings: Array<{ word: string; distance: number }> }
  | { verdict: "candidate"; word: string; distance: number; siblings: Array<{ word: string; distance: number }> }
  | { verdict: "none"; distance: number; siblings: Array<{ word: string; distance: number }> };

type MatchAnswer = {
  verdict?: Verdict;
  scanned: number;
  ms: number;
  query: { word: string; writer: string; id: string };
  nearestSameWriter: boolean | null;
  sameWordCount: number | null;
  matches: Match[];
};

async function readJson<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || `پاسخ سرور ${response.status}`);
  return payload;
}

/**
 * Draw one stored sample.
 *
 * The signature is the resampled pen path in a unit box (x runs right-to-left after
 * anchoring, so it is mirrored back for display). No image was ever stored: this is the
 * geometry the matcher compares, drawn as-is — which is why what you see here is exactly
 * what the search sees.
 */
function InkShape({ sig, aspect, label }: { sig: number[]; aspect: number; label: string }) {
  if (!sig.length) return <div className="ink-shape ink-empty">—</div>;
  const points = [];
  // The stored x is anchored right-to-left (1 - x) so that the descriptor is measured the
  // way Persian is read. Undo it here: a mirrored «و» is a different letter to the eye, and
  // this drawing exists to be looked at.
  for (let i = 0; i < sig.length; i += 2) points.push([1 - sig[i], sig[i + 1]] as const);
  const height = 60;
  const width = Math.max(28, Math.min(190, Math.round(height * (Number(aspect) || 1))));
  const path = points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${(x * width).toFixed(1)} ${(y * height).toFixed(1)}`).join(" ");
  return (
    <svg className="ink-shape" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`شکل دست‌نویس ${label}`}>
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

type AgentLog = { at: number; kind: "accept" | "reject" | "same" | "round" | "error"; text: string };

type BackgroundState = {
  running: boolean;
  startedAt: number;
  rounds: number;
  accepted: number;
  rejected: number;
  nextRoundAt: number;
  lastError: string;
  idleReason: string;
};

type AgentAnswer = {
  /** Present on the loop commands and on GET; a round answered without them leaves it undefined. */
  background?: BackgroundState;
  accepted: number;
  rejected: number;
  inputTokens: number;
  outputTokens: number;
  log: AgentLog[];
  audit: Array<{ id: string; from: string; to: string; at: number }>;
};

export function HandwritingKnowledge() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The model round: its own busy flag, its own answer, and no polling — a round is one
  // request the operator asked for, not a background job that spends tokens on its own.
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentAnswer, setAgentAnswer] = useState<AgentAnswer | null>(null);
  const [loopBusy, setLoopBusy] = useState(false);
  const [word, setWord] = useState("با");
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [evidenceError, setEvidenceError] = useState("");
  const [match, setMatch] = useState<MatchAnswer | null>(null);
  const [matchId, setMatchId] = useState("");
  const [selfTest, setSelfTest] = useState<{ expected: string; got: string; correct: boolean; distance: number } | null>(null);
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const pollTimer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await readJson<Status>(await fetch("/api/kb/status?accuracy=1", { cache: "no-store" })));
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "خواندن وضعیت پایگاه ناموفق بود.");
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, [load]);

  /**
   * Show one real sample as soon as the base has any.
   *
   * An empty table tells a teacher nothing about what this page is for. The word comes from
   * the base itself (`/api/kb/status` reports the most-written words) — it is never typed in
   * by hand here, so what appears on screen is always something the corpus actually contains.
   */
  useEffect(() => {
    const first = status?.topWords?.[0]?.word;
    if (!first || evidence || word) return;
    setWord(first);
    void (async () => {
      try {
        setEvidence(await readJson<Evidence>(await fetch(`/api/kb/evidence?word=${encodeURIComponent(first)}`, { cache: "no-store" })));
      } catch {
        // A page that cannot show an example still shows the numbers above; silence is fine.
      }
    })();
  }, [status, evidence, word]);

  // A crawl runs on the server; the page polls while it does and stops when it stops.
  useEffect(() => {
    if (!status?.crawl.running) return;
    pollTimer.current = window.setTimeout(() => void load(), 2000);
    return () => {
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, [status, load]);

  async function startCrawl() {
    setBusy(true);
    setError("");
    try {
      const answer = await readJson<{ ok: boolean; started?: boolean; reason?: string }>(
        await fetch("/api/kb/crawl", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "start", githubToken: token.trim() || undefined, perFolder: 30 }),
        }),
      );
      if (answer.reason === "already-running") setError("ریسرچ از قبل در حال اجراست.");
      setToken("");
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "شروع ریسرچ ناموفق بود.");
    } finally {
      setBusy(false);
    }
  }

  async function stopCrawl() {
    setBusy(true);
    try {
      await readJson(await fetch("/api/kb/crawl", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "stop" }) }));
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function lookUp(event?: FormEvent) {
    event?.preventDefault();
    if (!word.trim()) return;
    setEvidenceError("");
    try {
      setEvidence(await readJson<Evidence>(await fetch(`/api/kb/evidence?word=${encodeURIComponent(word.trim())}`, { cache: "no-store" })));
    } catch (reason) {
      setEvidence(null);
      setEvidenceError(reason instanceof Error ? reason.message : "جست‌وجو ناموفق بود.");
    }
  }

  async function findNearest(id: string) {
    setMatchId(id);
    setError("");
    try {
      const body = { id, limit: 8 };
      const answer = await readJson<MatchAnswer>(await fetch("/api/kb/match", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
      setMatch(answer);
      /*
       * A sample searched against its own base is a self-test, not a reading: the answer is
       * supposed to be its own word, and saying so is the only useful thing this screen can
       * report about it. Presenting it as "the model identified this word" would be a
       * measurement dressed up as a reading.
       */
      setSelfTest(answer.query.word && answer.verdict && "word" in answer.verdict ? { expected: answer.query.word, got: answer.verdict.word, correct: answer.query.word === answer.verdict.word, distance: answer.verdict.distance } : null);
    } catch (reason) {
      setMatch(null);
      setError(reason instanceof Error ? reason.message : "تطبیق ناموفق بود.");
    }
  }

  /**
   * The nearest-sample check on the newest pad in the base.
   *
   * The id is not invented: it is read from the evidence of the first word, or taken from
   * the last row the server returns for that word. When the base is empty there is nothing
   * to search, and the page says that instead of producing a fake example.
   */
  async function matchNewest() {
    if (!evidence?.examples.length) {
      setError("اول یک واژه را جست‌وجو کنید تا شناسهٔ یک نمونهٔ واقعی داشته باشیم.");
      return;
    }
    await findNearest(evidence.examples[0].id);
  }

  /**
   * One round of the model as researcher.
   *
   * The answer is shown as it comes back: what it accepted, and the reason for every
   * proposal it did not.
   */
  async function runAgentRound() {
    setAgentBusy(true);
    setError("");
    try {
      setAgentAnswer(await readJson<AgentAnswer>(await fetch("/api/kb/agent", { method: "POST" })));
      await load();
    } catch (reason) {
      setAgentAnswer(null);
      setError(reason instanceof Error ? reason.message : "دور مدل انجام نشد.");
    } finally {
      setAgentBusy(false);
    }
  }

  /**
   * Turn the background loop on or off, and show the answer as returned.
   *
   * The server owns the truth about whether the loop is running — it may have been started at boot
   * from the environment, or stopped by another tab — so the button never guesses: it asks, then
   * reloads the status this page already renders.
   */
  async function toggleLoop(action: "start-loop" | "stop-loop") {
    setLoopBusy(true);
    setError("");
    try {
      const answer = await readJson<AgentAnswer>(await fetch("/api/kb/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      }));
      setAgentAnswer((previous) => (previous ? { ...previous, background: answer.background } : previous));
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تغییر وضعیت یادگیری پس‌زمینه انجام نشد.");
    } finally {
      setLoopBusy(false);
    }
  }

  const stats = status?.stats;
  const background = agentAnswer?.background ?? status?.background;
  const crawl = status?.crawl;
  // A measured value or none: every branch below reads this, so it is narrowed once.
  const accuracy = status && status.accuracy.queries > 0 ? status.accuracy : null;

  return (
    <div className="dashboard-page kb-page">
      <section className="welcome-row">
        <div>
          <div className="eyebrow"><span /> پایگاه دانش دستخط</div>
          <h2>نمونه‌های واقعی، تطبیق شکلی، بدون مصرف توکن</h2>
          <p>
            هر نمونه از مخزن باز دانشگاه امیرکبیر خوانده می‌شود و واژه‌اش از پاسخ رسمی همان برگه
            می‌آید. این پایگاه شکل را با ریاضی مقایسه می‌کند؛ خواندن برگه همچنان با مدل تصویری است.
          </p>
        </div>
        <div className="welcome-actions">
          {crawl?.running ? (
            <button className="btn btn-secondary" onClick={stopCrawl} disabled={busy}><Square size={17} /> توقف</button>
          ) : (
            <button className="btn btn-primary" onClick={startCrawl} disabled={busy}><Play size={17} /> تکمیل پایگاه</button>
          )}
          <button className="btn btn-soft" onClick={() => void load()} disabled={busy}><RefreshCw size={17} /> تازه‌سازی</button>
        </div>
      </section>

      {error && (
        <div className="kb-alert" role="alert"><AlertTriangle size={17} /><span>{error}</span></div>
      )}

      <section className="stats-grid" aria-label="آمار پایگاه دانش">
        <article className="stat-card card">
          <div className="stat-icon stat-icon-mint"><Database size={20} strokeWidth={1.8} /></div>
          <div className="stat-copy"><span>نمونهٔ واقعی</span><strong>{faNumber(stats?.samples ?? 0)}</strong><small>{faNumber(stats?.bytes ?? 0)} بایت روی دیسک</small></div>
        </article>
        <article className="stat-card card">
          <div className="stat-icon stat-icon-blue"><BookOpenCheck size={20} strokeWidth={1.8} /></div>
          <div className="stat-copy"><span>واژهٔ متمایز</span><strong>{faNumber(stats?.words ?? 0)}</strong><small>از پاسخ رسمی هر برگه</small></div>
        </article>
        <article className="stat-card card">
          <div className="stat-icon stat-icon-amber"><UsersRound size={20} strokeWidth={1.8} /></div>
          <div className="stat-copy"><span>نویسندهٔ متمایز</span><strong>{faNumber(stats?.writers ?? 0)}</strong><small>هر نویسنده یک دست متفاوت</small></div>
        </article>
        <article className="stat-card card">
          <div className="stat-icon stat-icon-violet"><Zap size={20} strokeWidth={1.8} /></div>
          <div className="stat-copy"><span>مصرف توکن</span><strong>صفر</strong><small>ریاضی روی اعداد، نه مدل</small></div>
        </article>
      </section>

      <section className="kb-grid">
        <article className="card kb-card">
          <div className="card-header">
            <div>
              <div className="card-title">دقتِ اندازه‌گیری‌شده روی همین پایگاه</div>
              <div className="card-subtitle">هر نمونه در برابر بقیه جست‌وجو می‌شود؛ فقط واژه‌هایی که نمونهٔ دوم دارند، چون واژهٔ تک‌نمونه‌ای را نمی‌توان با حذف خودش آزمود</div>
            </div>
            <Gauge size={18} />
          </div>
          <div className="kb-accuracy">
            {accuracy ? (
              <>
                <div className="kb-accuracy-row"><span>نزدیک‌ترین همسایه همان واژه است (top-1)</span><strong>{faNumber(accuracy.top1, 1)}٪</strong></div>
                <div className="kb-accuracy-row"><span>واژهٔ درست در ۵ نتیجهٔ اول (top-5)</span><strong>{faNumber(accuracy.top5, 1)}٪</strong></div>
                <div className="kb-accuracy-row"><span>حدس تصادفی روی {faNumber(accuracy.words)} واژه</span><strong className="kb-muted">{faNumber(accuracy.chance, 2)}٪</strong></div>
                {typeof accuracy.sureCorrect === "number" ? (
                  <div className="kb-accuracy-row"><span>وقتی پایگاه می‌گوید «همین است»، چند بار درست است — و برای چه سهمی از شکل‌ها چنین می‌گوید</span><strong>{faNumber(accuracy.sureCorrect, 1)}٪ · {faNumber(accuracy.sure ?? 0, 1)}٪ از شکل‌ها</strong></div>
                ) : null}
                <div className="kb-accuracy-row"><span>پرسش‌های آزموده‌شده</span><strong>{faNumber(accuracy.queries)}</strong></div>
                {status?.vocabulary ? (
                  <div className="kb-accuracy-row">
                    <span>واژه‌هایی که خودِ پایگاه از برگه‌های واقعی یاد گرفته (نه از فرهنگ لغت)</span>
                    <strong>
                      {faNumber(status.vocabulary.learned)}
                      {status.vocabulary.waiting ? (
                        <span className="kb-muted"> · {faNumber(status.vocabulary.waiting)} در انتظار برگهٔ دوم</span>
                      ) : null}
                    </strong>
                  </div>
                ) : null}
                {status?.vocabulary?.recent?.length ? (
                  <div className="kb-accuracy-row">
                    <span>آخرین واژه‌های آموخته‌شده</span>
                    <strong className="kb-muted">{status.vocabulary.recent.join("، ")}</strong>
                  </div>
                ) : null}
              </>
            ) : (
              <p className="kb-empty">
                پایگاه هنوز آن‌قدر نمونه ندارد که اندازه‌گیری معنادار باشد. عددی نشان داده نمی‌شود،
                چون عدد ساختگی بدتر از نبودِ عدد است.
              </p>
            )}
          </div>
          <p className="kb-footnote">
            این عدد دربارهٔ <strong>دستخط دیده‌نشده</strong> چیزی نمی‌گوید؛ فقط می‌گوید پایگاه تا چه
            اندازه با خودش سازگار است. برای همین پایگاه وقتی مطمئن نیست جواب نمی‌دهد — و هیچ‌جا
            جای خواندن مدل را نمی‌گیرد.
          </p>
        </article>

        <article className="card kb-card">
          <div className="card-header">
            <div>
              <div className="card-title">وضعیت ریسرچ</div>
              <div className="card-subtitle">
                {crawl?.running ? "در حال خواندن نمونه‌های تازه از مخزن باز" : "متوقف — با «تکمیل پایگاه» ادامه می‌دهد"}
              </div>
            </div>
            <BrainCircuit size={18} />
          </div>
          <div className="kb-accuracy">
            <div className="kb-accuracy-row"><span>درخواست GitHub</span><strong>{faNumber(crawl?.requests ?? 0)}</strong></div>
            <div className="kb-accuracy-row"><span>برگهٔ خوانده‌شده</span><strong>{faNumber(crawl?.fetched ?? 0)}</strong></div>
            <div className="kb-accuracy-row"><span>واژهٔ پیدانشده</span><strong className={crawl?.wordMisses ? "kb-warn" : ""}>{faNumber(crawl?.wordMisses ?? 0)}</strong></div>
            <div className="kb-accuracy-row"><span>مسیر شبکه</span><strong className="kb-muted">{crawl?.via === "curl" ? "curl" : crawl?.via === "node" ? "Node" : "—"}</strong></div>
          </div>
          <div className="kb-token-row">
            <label htmlFor="kb-token">توکن GitHub (اختیاری)</label>
            <div className="kb-token-input">
              <input
                id="kb-token"
                type={showToken ? "text" : "password"}
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder={showToken ? "ghp_…" : "بدون توکن، ساعتی ۶۰ درخواست"}
                dir="ltr"
              />
              <button type="button" className="btn btn-ghost" onClick={() => setShowToken((value) => !value)}>{showToken ? "پنهان" : "نمایش"}</button>
            </div>
            <small>توکن فقط برای همین ریسرچ استفاده می‌شود و ذخیره نمی‌شود.</small>
          </div>
          {crawl?.lastError && <p className="kb-footnote kb-warn">{crawl.lastError}</p>}
          {crawl?.current && <p className="kb-footnote" dir="ltr">{crawl.current}</p>}
        </article>
      </section>

      <section className="card kb-card kb-wide">
        <div className="card-header">
          <div>
            <div className="card-title">یک واژه را ببین: چه کسانی و چطور نوشته‌اند</div>
            <div className="card-subtitle">واژه در فهرست پیش‌فرض ۱۰۱٬۰۴۳‌واژه‌ای، شامل مکمل DastKhat، بررسی می‌شود و نمونه‌های همان واژه می‌آید</div>
          </div>
          <Search size={18} />
        </div>
        <form className="kb-search" onSubmit={lookUp}>
          <input value={word} onChange={(event) => setWord(event.target.value)} placeholder="واژهٔ فارسی…" aria-label="واژه" />
          <button className="btn btn-primary" type="submit">جست‌وجو</button>
        </form>

        {evidenceError && <p className="kb-footnote kb-warn">{evidenceError}</p>}

        {evidence && (
          <>
            <div className="kb-badges">
              <span className={`kb-badge ${evidence.inLexicon ? "ok" : "warn"}`}>
                {evidence.inLexicon ? "در فهرست واژگان هست" : "در فهرست واژگان نیست"}
              </span>
              <span className="kb-badge">{faNumber(evidence.samples)} نمونه</span>
              <span className="kb-badge">{faNumber(evidence.writers)} نویسندهٔ متفاوت</span>
              {evidence.normalised !== evidence.query && <span className="kb-badge">نرمال‌شده: {evidence.normalised}</span>}
            </div>
            {evidence.examples.length ? (
              <div className="kb-table-wrap">
                <table className="data-table kb-table">
                  <thead>
                    <tr><th>شکل نوشته‌شده</th><th>نمونهٔ واقعی</th><th>نویسنده</th><th>نوع برگه</th><th>قلم</th><th>خط‌ها</th><th /></tr>
                  </thead>
                  <tbody>
                    {evidence.examples.map((example) => (
                      <tr key={example.id}>
                        <td><InkShape sig={example.sig} aspect={example.aspect} label={evidence.word} /></td>
                        <td dir="ltr">{example.id}</td>
                        <td dir="ltr">{String(example.writer).replace("urn:uuid:", "").slice(0, 8)}</td>
                        <td dir="ltr">{example.type || "—"}</td>
                        <td>{faNumber(example.strokes)}</td>
                        <td>{example.lines.slice(0, 2).join(" · ") || "—"}</td>
                        <td><button className="btn btn-ghost" type="button" onClick={() => void findNearest(example.id)}><CircleDot size={15} /> تطبیق</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="kb-empty">
                این واژه در پایگاه نیست. «نیست» یعنی در نمونه‌های خوانده‌شده نبوده — نه اینکه واژه غلط
                است. با «تکمیل پایگاه» بیشتر می‌شود.
              </p>
            )}
          </>
        )}
      </section>

      <section className="card kb-card kb-wide">
        <div className="card-header">
          <div>
            <div className="card-title">تطبیق شکلی در کل پایگاه</div>
            <div className="card-subtitle">نزدیک‌ترین شکل‌ها به یک نمونهٔ واقعی — ریاضی خالص، بدون مدل</div>
          </div>
          <Timer size={18} />
        </div>
        <div className="kb-search">
          <input
            value={matchId}
            onChange={(event) => setMatchId(event.target.value)}
            placeholder="شناسهٔ نمونه، مثل SLTLabAUT/POH-Db:10028"
            aria-label="شناسهٔ نمونه"
            dir="ltr"
          />
          <button className="btn btn-secondary" type="button" onClick={() => void findNearest(matchId.trim())} disabled={!matchId.trim()}>تطبیق</button>
          <button className="btn btn-ghost" type="button" onClick={() => void matchNewest()}>نمونهٔ واژهٔ بالا</button>
        </div>

        {match && (
          <>
            <div className="kb-badges">
              <span className="kb-badge">{faNumber(match.scanned)} نمونه بررسی شد</span>
              <span className="kb-badge">{faNumber(match.ms, 1)} میلی‌ثانیه</span>
              {match.query.word && <span className="kb-badge">واژهٔ پرسش: {match.query.word}</span>}
              <span className={`kb-badge ${match.nearestSameWriter ? "ok" : "warn"}`}>
                {match.nearestSameWriter === null ? "نویسنده نامعلوم" : match.nearestSameWriter ? "نزدیک‌ترین، همان نویسنده" : "نزدیک‌ترین، نویسندهٔ دیگر"}
              </span>
              {match.sameWordCount !== null && <span className="kb-badge">{faNumber(match.sameWordCount)} نتیجه با واژهٔ یکسان</span>}
            </div>
            {selfTest ? (
              <div className={`kb-verdict ${selfTest.correct ? "" : "kb-mismatch"}`}>
                <span className={`kb-badge ${selfTest.correct ? "ok" : "warn"}`}>
                  {selfTest.correct ? "خودآزمایی: همان واژه" : "خودآزمایی: واژهٔ دیگر"}
                </span>
                <span className="kb-muted">
                  این نمونه در پایگاه با واژهٔ «{selfTest.expected}» ثبت شده و جست‌وجو «{selfTest.got}» را نزدیک‌ترین یافت
                  {selfTest.correct ? "" : " — یعنی همین شکل هم با اختلاف کم به واژهٔ دیگری نزدیک است"}. فاصله: {faNumber(selfTest.distance, 3)}
                </span>
              </div>
            ) : null}
            {match.verdict ? (
              <div className="kb-verdict">
                {match.verdict.verdict === "match" ? (
                  <>
                    <span className="kb-badge ok">واژهٔ شناسایی‌شده</span>
                    <strong className="kb-verdict-word">{match.verdict.word}</strong>
                    <span className="kb-muted">
                      فاصلهٔ {faNumber(match.verdict.distance, 3)} — داخل آستانهٔ اطمینان؛ در پایگاه {faNumber(match.verdict.samples)} نمونه از {faNumber(match.verdict.writers)} نویسنده.
                    </span>
                  </>
                ) : match.verdict.verdict === "candidate" ? (
                  <>
                    <span className="kb-badge warn">نامزدِ بازبینی، نه خواندن</span>
                    <strong className="kb-verdict-word">{match.verdict.word}</strong>
                    <span className="kb-muted">
                      فاصلهٔ {faNumber(match.verdict.distance, 3)} — به آستانهٔ اطمینان نرسیده، پس خواندن اعلام نمی‌شود.
                    </span>
                  </>
                ) : (
                  <>
                    <span className="kb-badge warn">تطبیق مطمئن پیدا نشد</span>
                    <span className="kb-muted">
                      نزدیک‌ترین شکل فاصلهٔ {faNumber(match.verdict.distance, 3)} دارد؛ پایگاه به‌جای حدس‌زدن جواب نمی‌دهد.
                    </span>
                  </>
                )}
              </div>
            ) : null}
            <div className="kb-table-wrap">
              <table className="data-table kb-table">
                <thead>
                  <tr><th>فاصله</th><th>واژه</th><th>نویسنده</th><th>همان نویسنده؟</th></tr>
                </thead>
                <tbody>
                  {match.matches.map((entry) => (
                    <tr key={entry.id}>
                      <td dir="ltr">{entry.distance.toFixed(4)}</td>
                      <td>{entry.word || "—"}</td>
                      <td dir="ltr">{String(entry.writer).replace("urn:uuid:", "").slice(0, 8)}</td>
                      <td>{entry.sameWriter === null ? "—" : entry.sameWriter ? "بله" : "خیر"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      <section className="card kb-card kb-wide">
        <div className="card-header">
          <div>
            <div className="card-title">مدل خودش ریسرچ کند و ثبت کند</div>
            <div className="card-subtitle">
              سطرهای بی‌واژه را می‌بیند و پیشنهاد می‌دهد؛ هر پیشنهاد پیش از ثبت بررسی می‌شود
            </div>
          </div>
          <Bot size={18} />
        </div>
        <p className="kb-muted">
          این تنها بخشی است که توکن مصرف می‌کند: هر دور یک درخواست به همان مدلی که در تنظیمات
          پیکربندی شده است. ریسرچ بالای همین صفحه بی‌توکن است و منبع اصلی داده.
        </p>
        <div className="kb-actions">
          <button className="btn btn-primary" type="button" onClick={() => void runAgentRound()} disabled={agentBusy}>
            {agentBusy ? "مدل دارد نگاه می‌کند…" : "یک دور با مدل"}
          </button>
          {/*
            The background loop, as a switch with its own state on screen. It is off until asked:
            a loop that spends a provider's quota without anyone turning it on is not a feature,
            it is a bill. What it does while running is stated here, in the same words the server
            uses, so "it is learning in the background" can be checked against counters.
          */}
          <button
            className="btn"
            type="button"
            onClick={() => void toggleLoop(background?.running ? "stop-loop" : "start-loop")}
            disabled={loopBusy}
          >
            {loopBusy ? "…" : background?.running ? "توقف یادگیری خودکار" : "یادگیری خودکار در پس‌زمینه"}
          </button>
        </div>
        <div className={`kb-accuracy-row ${background?.running ? "kb-live" : ""}`}>
          <span>یادگیری پس‌زمینه</span>
          <strong>
            {background?.running
              ? `روشن · ${faNumber(background.rounds)} دور · ${faNumber(background.accepted)} واژه ثبت‌شده`
              : `خاموش${background?.idleReason ? ` — ${background.idleReason}` : ""}`}
          </strong>
        </div>
        {background?.lastError ? <p className="kb-muted">آخرین خطای دور: {background.lastError}</p> : null}
        {agentAnswer ? (
          <>
            <div className="kb-accuracy">
              <div className="kb-accuracy-row"><span>واژهٔ پذیرفته و ثبت‌شده</span><strong>{faNumber(agentAnswer.accepted)}</strong></div>
              <div className="kb-accuracy-row"><span>پیشنهاد رد‌شده</span><strong className="kb-muted">{faNumber(agentAnswer.rejected)}</strong></div>
              <div className="kb-accuracy-row"><span>توکن ورودی / خروجی این نشست</span><strong>{faNumber(agentAnswer.inputTokens)} / {faNumber(agentAnswer.outputTokens)}</strong></div>
            </div>
            {agentAnswer.log.length ? (
              <ul className="kb-agent-log">
                {agentAnswer.log.map((entry, index) => (
                  <li key={`${entry.at}-${index}`} className={entry.kind === "accept" ? "kb-badge ok" : entry.kind === "reject" ? "kb-badge warn" : "kb-badge"}>
                    {entry.text}
                  </li>
                ))}
              </ul>
            ) : null}
            {agentAnswer.audit.length ? (
              <p className="kb-footnote">
                آخرین تغییرهای ثبت‌شده: {agentAnswer.audit.slice(0, 3).map((line) => `«${line.to}» جای «${line.from || "خالی"}»`).join("، ")}
              </p>
            ) : null}
          </>
        ) : null}
        <p className="kb-footnote">
          هیچ پیشنهادی بی‌بررسی نوشته نمی‌شود: واژه باید یک واژه باشد، در واژگان پیش‌فرض ۱۰۱٬۰۴۳‌واژه‌ای
          باشد و سطرش وجود داشته باشد. هر تغییر با واژهٔ قبلی در <span dir="ltr">agent-log.jsonl</span> ثبت می‌شود.
        </p>
      </section>

      <section className="card kb-card kb-wide">
        <div className="card-header">
          <div>
            <div className="card-title">این پایگاه چه می‌کند و چه نمی‌کند</div>
            <div className="card-subtitle">تفاوت این دو، همان چیزی است که به آن می‌توان اتکا کرد</div>
          </div>
          <Download size={18} />
        </div>
        <div className="kb-truth">
          <div>
            <h3>می‌کند</h3>
            <ul>
              <li>نمونه‌های واقعی دست‌نویس را از منبع باز می‌خواند و واژه‌شان را از پاسخ رسمی همان برگه برمی‌دارد.</li>
              <li>شکل هر نمونه را به ۱۲۸ عدد تبدیل می‌کند و هر جست‌وجو را در کمتر از یک میلی‌ثانیه انجام می‌دهد.</li>
              <li>می‌گوید یک واژه را چند نویسندهٔ متفاوت و به چه شکل‌هایی نوشته‌اند.</li>
              <li>هرچه بیشتر اجرا شود، نمونه و نویسنده بیشتری می‌گیرد و پایگاه بزرگ‌تر می‌شود.</li>
            </ul>
          </div>
          <div>
            <h3>نمی‌کند</h3>
            <ul>
              <li>«همهٔ دستخط‌های اینترنت» وجود ندارد؛ فقط مخزن‌هایی که هم جوهر و هم متن دارند خوانده می‌شوند.</li>
              <li>با دقت اندازه‌گیری‌شدهٔ بالا، به‌تنهایی واژه را قطعی نمی‌خواند؛ خواندن برگه همچنان با مدل تصویری است.</li>
              <li>تصویر تولید نمی‌کند و نمونهٔ ساختگی نمی‌سازد؛ نمونه‌ای که واقعی نباشد، هر عددی را بی‌معنا می‌کند.</li>
              <li>متن برگه را از مدل نمی‌گیرد؛ اگر مدل نخواند، این پایگاه جایش را نمی‌گیرد.</li>
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}
