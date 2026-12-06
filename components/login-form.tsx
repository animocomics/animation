"use client";

import { type FormEvent, useState } from "react";
import { ArrowLeft, BookOpen, Check, CheckCheck, Eye, EyeOff, FileCheck2, LoaderCircle, LockKeyhole, ShieldCheck, Sparkles, UserRound, UsersRound } from "lucide-react";

export function LoginForm({ showDemoAccounts, initialError = "", next = "/" }: { showDemoAccounts: boolean; initialError?: string; next?: string }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  // A server-rendered message (from the no-JavaScript form) starts here, so a
  // failed attempt explains itself even if the client never hydrates.
  const [error, setError] = useState(initialError);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!username.trim() || !password) { setError("لطفاً نام کاربری و رمز عبور را وارد کنید"); return; }
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || "ورود انجام نشد؛ لطفاً دوباره تلاش کنید");
      // Admin goes to the panel, everyone else to the workspace — the same
      // destinations the server-side form uses, so both paths behave alike.
      const role = (payload as { user?: { role?: string } }).user?.role;
      window.location.assign(role === "admin" ? "/admin" : next || "/");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "ورود انجام نشد؛ لطفاً دوباره تلاش کنید");
      setBusy(false);
    }
  }

  /*
   * The three accounts the seed creates, with the password it creates them with.
   *
   * These buttons used to fill the old demo passwords while the seed created something else, so a
   * button could fill a password that did not log in. Both sides now read the same defaults, and the
   * seed takes them from lib/server/db.ts.
   */
  function fillAccount(role: "admin" | "teacher" | "knowledge") {
    setUsername(role);
    setPassword("123456789");
    setError("");
  }

  return (
    <main className="login-page">
      <section className="login-story" aria-label="معرفی نمره">
        <div className="login-story-glow" />
        <div className="login-brand"><span className="brand-mark"><CheckCheck size={27} /></span><span className="brand-name">نمره</span></div>
        <div className="login-story-content">
          <span className="login-eyebrow"><Sparkles size={15} /> دستیار هوشمند معلم</span>
          <h1>تصحیح سریع‌تر،<br /><em>نمره‌دهی مطمئن‌تر</em></h1>
          <p>نمره به شما کمک می‌کند برگه‌ها را بر اساس معیارهای خودتان ارزیابی کنید، دلیل هر نمره را ببینید و نتایج همهٔ کلاس‌ها را در یک فضای منظم مدیریت کنید</p>
          <div className="login-benefits">
            <div><span><FileCheck2 size={20} /></span><p><strong>نمره‌دهی شفاف</strong><small>دلیل و شاهد هر نمره، در کنار پاسخ دانش‌آموز</small></p></div>
            <div><span><UsersRound size={20} /></span><p><strong>مدیریت یکپارچهٔ کلاس</strong><small>ثبت نمره‌ها و آماده‌سازی کارنامه، بدون کار دستی تکراری</small></p></div>
            <div><span><ShieldCheck size={20} /></span><p><strong>فضای کاری امن</strong><small>اطلاعات هر معلم، جدا و محافظت‌شده</small></p></div>
          </div>
        </div>
        <div className="login-story-foot"><span className="status-dot" /> هوش مصنوعی کمک می‌کند؛ تصمیم نهایی با شماست</div>
      </section>

      <section className="login-panel">
        <div className="login-form-wrap">
          <div className="login-mobile-brand"><span className="brand-mark"><CheckCheck size={24} /></span><span className="brand-name">نمره</span></div>
          <span className="login-lock"><LockKeyhole size={23} /></span>
          <h2>به نمره خوش آمدید</h2>
          <p className="login-subtitle">برای ورود به فضای کاری، نام کاربری و رمز عبور خود را وارد کنید</p>
          {/* method="post" + action: if React never hydrates, the browser still
              submits this form to the server, which sets the cookie and redirects.
              That is the difference between "wrong password" and "nothing happens". */}
          <form onSubmit={submit} action="/api/auth/login/form" method="post" className="login-form">
            <input type="hidden" name="next" value={next} />
            <div className="form-field">
              <label htmlFor="login-username">نام کاربری</label>
              <div className="input-with-icon"><UserRound size={18} /><input id="login-username" name="username" className="input" dir="ltr" autoComplete="username" autoFocus value={username} onChange={(event) => setUsername(event.target.value)} placeholder="username" disabled={busy} /></div>
            </div>
            <div className="form-field">
              <label htmlFor="login-password">رمز عبور</label>
              <div className="input-with-icon input-with-action"><LockKeyhole size={18} /><input id="login-password" name="password" className="input" dir="ltr" type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="••••••••••" disabled={busy} /><button type="button" className="input-action" aria-label={showPassword ? "پنهان‌کردن رمز" : "نمایش رمز"} onClick={() => setShowPassword((value) => !value)}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button></div>
            </div>
            {error && <div className="login-error" role="alert">{error}</div>}
            <button className="btn btn-primary btn-lg login-submit" disabled={busy}>{busy ? <LoaderCircle className="spin-icon" size={18} /> : <ArrowLeft size={18} />}{busy ? "در حال ورود…" : "ورود به فضای کاری"}</button>
          </form>

          {showDemoAccounts && <div className="demo-accounts">
            <div className="demo-accounts-heading"><span>دسترسی اولیهٔ نصب</span><i /></div>
            <p>برای شروع، یکی از حساب‌های اولیه را انتخاب کنید. رمز هر سه در نصب تازه <span dir="ltr" className="mono">123456789</span> است.</p>
            <div className="demo-account-grid">
              <button onClick={() => fillAccount("teacher")}><span><UserRound size={17} /></span><strong>معلم نمونه</strong><small dir="ltr">teacher</small><Check size={14} /></button>
              <button onClick={() => fillAccount("admin")}><span><ShieldCheck size={17} /></span><strong>مدیر سامانه</strong><small dir="ltr">admin</small><Check size={14} /></button>
              <button onClick={() => fillAccount("knowledge")}><span><BookOpen size={17} /></span><strong>پایگاه دانش</strong><small dir="ltr">knowledge</small><Check size={14} /></button>
            </div>
            <small className="demo-security-note">پیش از استفادهٔ واقعی، رمزهای پیش‌فرض را تغییر دهید</small>
          </div>}
          <div className="login-privacy"><ShieldCheck size={15} /><span>ورود امن و محافظت از اطلاعات حساب شما</span></div>
        </div>
      </section>
    </main>
  );
}
