"use client";

import { type ChangeEvent, type FormEvent, useRef, useState } from "react";
import { Bot, Check, CircleAlert, Copy, FileText, Image as ImageIcon, LoaderCircle, MessageSquareText, Paperclip, Send, Trash2, UserRound, X } from "lucide-react";

const ACCEPTED = ".jpg,.jpeg,.png,.webp,.pdf,.txt,.md,.csv,.json";
const MAX_FILES = 8;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  attachments?: string[];
  meta?: { provider: string; model: string; inputTokens: number; outputTokens: number; elapsedMs: number };
};
type ChatFailure = {
  error: string;
  diagnostic?: string;
  requestId?: string;
  status?: number;
  code?: string;
  provider?: string;
  model?: string;
};

function formatBytes(size: number): string {
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(0)} کیلوبایت`;
  return `${(size / (1024 * 1024)).toFixed(1)} مگابایت`;
}

export function AdminProviderChat() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChatFailure | null>(null);
  const [copied, setCopied] = useState(false);

  function addFiles(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!selected.length) return;
    const existing = [...files];
    for (const file of selected) {
      if (file.size < 1) { setError({ error: `فایل «${file.name}» خالی است.` }); return; }
      if (file.size > MAX_FILE_BYTES) { setError({ error: `«${file.name}» بیشتر از سقف ۱۲ مگابایت است.` }); return; }
      if (existing.length >= MAX_FILES) { setError({ error: `حداکثر ${MAX_FILES} پیوست در هر پیام مجاز است.` }); return; }
      if ([...existing, file].reduce((sum, item) => sum + item.size, 0) > MAX_TOTAL_BYTES) {
        setError({ error: "مجموع فایل‌های این پیام نباید از ۲۰ مگابایت بیشتر شود." }); return;
      }
      existing.push(file);
    }
    setFiles(existing);
    setError(null);
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = draft.trim();
    if (busy || (!message && !files.length)) return;
    const sentFiles = [...files];
    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: message || "فایل‌های پیوست را بررسی کن و دقیق بگو چه می‌بینی.",
      attachments: sentFiles.map((file) => file.name),
    };
    setMessages((current) => [...current, userMessage].slice(-24));
    setDraft("");
    setFiles([]);
    setBusy(true);
    setError(null);

    const form = new FormData();
    form.set("message", message);
    form.set("history", JSON.stringify(messages.slice(-12).map(({ role, content }) => ({ role, content }))));
    for (const file of sentFiles) form.append("files", file, file.name);
    try {
      const response = await fetch("/api/admin/provider-chat", { method: "POST", body: form, cache: "no-store" });
      const payload = await response.json().catch(() => null) as {
        ok?: boolean; response?: string; provider?: string; model?: string;
        usage?: { inputTokens?: number; outputTokens?: number }; elapsedMs?: number;
        requestId?: string; error?: string; diagnostic?: string; status?: number; code?: string;
      } | null;
      if (!response.ok || !payload?.ok || typeof payload.response !== "string") {
        setError({
          error: payload?.error || `پاسخ سرور قابل‌خواندن نبود (HTTP ${response.status}).`,
          diagnostic: payload?.diagnostic || undefined,
          requestId: payload?.requestId,
          status: payload?.status ?? response.status,
          code: payload?.code,
          provider: payload?.provider,
          model: payload?.model,
        });
        return;
      }
      setMessages((current) => [...current, {
        id: crypto.randomUUID(),
        role: "assistant" as const,
        content: payload.response!,
        meta: {
          provider: payload.provider || "مدل فعال",
          model: payload.model || "",
          inputTokens: payload.usage?.inputTokens || 0,
          outputTokens: payload.usage?.outputTokens || 0,
          elapsedMs: payload.elapsedMs || 0,
        },
      }].slice(-24));
    } catch (caught) {
      setError({ error: caught instanceof Error ? `ارسال به سرور برنامه انجام نشد: ${caught.message}` : "ارتباط با سرور برنامه قطع شد." });
    } finally {
      setBusy(false);
    }
  }

  async function copyDiagnostic() {
    if (!error) return;
    const text = [
      error.error,
      error.status ? `HTTP ${error.status}` : "",
      error.code ? `code=${error.code}` : "",
      error.provider ? `provider=${error.provider}` : "",
      error.model ? `model=${error.model}` : "",
      error.requestId ? `requestId=${error.requestId}` : "",
      error.diagnostic || "",
    ].filter(Boolean).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return <section className="card admin-provider-chat" dir="rtl">
    <header className="admin-chat-heading">
      <span className="admin-chat-heading-icon"><MessageSquareText size={21} /></span>
      <div>
        <h3>چت آزمایشی مدل فعال</h3>
        <p>همان ارائه‌دهنده و همان مدلی که در «اتصال هوش مصنوعی» ذخیره شده آزمایش می‌شود؛ مدل جایگزین بی‌خبر انتخاب نمی‌شود.</p>
      </div>
      <button type="button" className="btn btn-ghost btn-sm admin-chat-clear" disabled={busy || (!messages.length && !error)} onClick={() => { setMessages([]); setError(null); setDraft(""); setFiles([]); }}><Trash2 size={15} /> پاک‌کردن گفتگو</button>
    </header>

    <div className="admin-chat-notice">
      <CircleAlert size={17} />
      <span>این آزمون مستقیماً از کلید ذخیره‌شده استفاده می‌کند و ممکن است هزینه داشته باشد. فایل‌های تصویری/PDF برای مدل فرستاده می‌شوند؛ PDF پیش از ارسال روی سرور به تصویر صفحه تبدیل می‌شود. گفت‌وگو در این صفحه ذخیرهٔ دائمی نمی‌شود.</span>
    </div>

    <div className="admin-chat-messages" aria-live="polite" aria-label="گفت‌وگوی آزمایشی">
      {!messages.length && !busy ? <div className="admin-chat-empty"><Bot size={28} /><strong>برای تست، پیام بنویس یا فایل پیوست کن</strong><span>PDF، JPG، PNG، WebP، TXT، MD، CSV و JSON پشتیبانی می‌شود.</span></div> : null}
      {messages.map((item) => <article className={`admin-chat-message ${item.role}`} key={item.id}>
        <span className="admin-chat-avatar">{item.role === "user" ? <UserRound size={16} /> : <Bot size={16} />}</span>
        <div className="admin-chat-bubble">
          <strong>{item.role === "user" ? "شما" : "مدل"}</strong>
          {item.content ? <p dir="auto">{item.content}</p> : null}
          {item.attachments?.length ? <div className="admin-chat-attached">{item.attachments.map((name, index) => <span key={`${name}-${index}`}><FileText size={13} />{name}</span>)}</div> : null}
          {item.meta ? <small className="admin-chat-meta" dir="ltr">{item.meta.provider} · {item.meta.model} · {item.meta.elapsedMs} ms · {item.meta.inputTokens} in / {item.meta.outputTokens} out</small> : null}
        </div>
      </article>)}
      {busy ? <div className="admin-chat-wait"><LoaderCircle className="spin-icon" size={17} /> در حال دریافت پاسخ از مدل ذخیره‌شده…</div> : null}
    </div>

    {error ? <div className="admin-chat-error" role="alert">
      <div className="admin-chat-error-top"><CircleAlert size={18} /><strong>درخواست به نتیجه نرسید</strong><span>{error.status ? `HTTP ${error.status}` : "خطای ارتباط"}</span></div>
      <p>{error.error}</p>
      {(error.provider || error.model || error.code || error.requestId) ? <small dir="ltr">{[error.provider && `provider=${error.provider}`, error.model && `model=${error.model}`, error.code && `code=${error.code}`, error.requestId && `request=${error.requestId}`].filter(Boolean).join(" · ")}</small> : null}
      {error.diagnostic ? <details><summary>جزئیات دقیق خطا برای مدیر</summary><pre dir="ltr">{error.diagnostic}</pre></details> : null}
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyDiagnostic()}><Copy size={14} />{copied ? <><Check size={14} /> کپی شد</> : "کپی گزارش خطا"}</button>
    </div> : null}

    <form className="admin-chat-compose" onSubmit={(event) => void send(event)}>
      {files.length ? <div className="admin-chat-pending-files">{files.map((file, index) => <span key={`${file.name}-${index}`}><ImageIcon size={14} />{file.name}<small>{formatBytes(file.size)}</small><button type="button" aria-label={`حذف ${file.name}`} onClick={() => setFiles((current) => current.filter((_, fileIndex) => fileIndex !== index))}><X size={13} /></button></span>)}</div> : null}
      <textarea value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} maxLength={8_000} rows={3} placeholder="پیام آزمایشی… (Enter برای ارسال، Shift+Enter برای خط جدید)" aria-label="پیام برای مدل" disabled={busy} />
      <div className="admin-chat-compose-actions">
        <input ref={inputRef} type="file" multiple hidden accept={ACCEPTED} onChange={addFiles} />
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy || files.length >= MAX_FILES} onClick={() => inputRef.current?.click()}><Paperclip size={15} /> افزودن فایل</button>
        <small>تا ۸ فایل؛ هرکدام ۱۲ مگابایت، مجموع ۲۰ مگابایت</small>
        <button type="submit" className="btn btn-primary" disabled={busy || (!draft.trim() && !files.length)}>{busy ? <LoaderCircle className="spin-icon" size={16} /> : <Send size={16} />}{busy ? "در حال آزمایش…" : "ارسال به مدل"}</button>
      </div>
    </form>
  </section>;
}
