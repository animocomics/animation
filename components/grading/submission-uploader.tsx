"use client";

import { type ChangeEvent, type DragEvent, useRef, useState } from "react";
import {
  FileImage,
  FilePlus2,
  FileText,
  LoaderCircle,
  Paperclip,
  Plus,
  Trash2,
  UploadCloud,
  UserPlus,
  UsersRound,
  X,
} from "lucide-react";
import { useApp } from "../../lib/app-context";
import { ACCEPTED_FILE_EXTENSIONS, ACCEPTED_FILE_LABEL, ACCEPTED_FILE_TYPES, MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_LABEL } from "../../lib/file-constraints";
import { findRosterSubmission } from "../../lib/roster";
import { deleteStoredFile, getStoredFile, storeFile } from "../../lib/file-store";
import type { FileMeta, Student, Submission } from "../../lib/types";
import { faNumber, formatBytes, uid } from "../../lib/utils";

const ACCEPTED_TYPES: readonly string[] = ACCEPTED_FILE_TYPES;
const MAX_FILE_SIZE = MAX_FILE_SIZE_BYTES;

function fileType(file: File): string {
  if (ACCEPTED_TYPES.includes(file.type)) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "png") return "image/png";
  if (extension === "webp") return "image/webp";
  if (extension === "pdf") return "application/pdf";
  return file.type;
}

export function SubmissionUploader({ submissions, onChange, students = [], className = "" }: {
  submissions: Submission[];
  students?: Student[];
  className?: string;
  onChange: (submissions: Submission[]) => void;
}) {
  const { notify } = useApp();
  const [studentName, setStudentName] = useState("");
  const [studentCode, setStudentCode] = useState("");
  const [selectedRosterStudentId, setSelectedRosterStudentId] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const bulkInput = useRef<HTMLInputElement>(null);
  const rosterInput = useRef<HTMLInputElement>(null);
  const activeStudents = students.filter((student) => student.active);
  const selectedStudent = activeStudents.find((student) => student.id === selectedRosterStudentId);
  const selectedTarget = selectedStudent ? findRosterSubmission(submissions, selectedStudent) : null;

  const addStudent = () => {
    const name = studentName.trim();
    const code = studentCode.trim();
    const hasIdentity = Boolean(name || code);
    const submission: Submission = {
      id: uid("submission"),
      studentName: name,
      studentCode: code,
      files: [],
      status: "uploaded",
      identitySource: hasIdentity ? "manual" : "pending",
      identityStatus: hasIdentity ? "manual" : "missing",
      identityMessage: hasIdentity
        ? "اطلاعات واردشده توسط معلم ثبت شد؛ هویت روی برگه پس از تصحیح بررسی می‌شود."
        : "نام و کد وارد نشده؛ این ردیف بی‌نام می‌ماند و هویت فقط از نوشته‌های خوانا روی برگه خوانده می‌شود.",
      audit: [{
        id: uid("audit"),
        at: new Date().toISOString(),
        actor: "teacher",
        action: hasIdentity ? "افزودن دانش‌آموز" : "افزودن ردیف بی‌نام",
        details: hasIdentity ? "ردیف دانش‌آموز به فهرست تصحیح اضافه شد." : "ردیف بدون نام یا کد اضافه شد؛ برای ساخت هویت از نام فایل استفاده نمی‌شود.",
      }],
    };
    onChange([...submissions, submission]);
    setStudentName("");
    setStudentCode("");
  };

  const processFiles = async (files: File[], submissionId?: string, rosterStudent?: Student) => {
    if (!files.length || busy) return;
    setBusy(true);
    const validFiles: Array<{ file: File; type: string }> = [];
    for (const file of files) {
      const type = fileType(file);
      if (!ACCEPTED_TYPES.includes(type)) {
        notify({ title: `فرمت ${file.name} پشتیبانی نمی‌شود`, description: `فقط ${ACCEPTED_FILE_LABEL} پذیرفته می‌شود.`, variant: "error" });
        continue;
      }
      if (file.size > MAX_FILE_SIZE) {
        notify({ title: `فایل ${file.name} بزرگ‌تر از ${MAX_FILE_SIZE_LABEL} است`, description: "آن را فشرده کنید یا صفحات را جدا کنید.", variant: "error" });
        continue;
      }
      validFiles.push({ file, type });
    }

    try {
      if (!validFiles.length) return;
      const target = submissionId ? submissions.find((submission) => submission.id === submissionId) : undefined;
      if (submissionId && !target) {
        notify({ title: "ردیف دانش‌آموز پیدا نشد", description: "فهرست را تازه کنید و برگه را دوباره به دانش‌آموز انتخاب‌شده متصل کنید.", variant: "error" });
        return;
      }
      const assignedStudent = rosterStudent ?? (target?.studentId ? students.find((student) => student.id === target.studentId) : undefined);
      const metas: FileMeta[] = [];
      for (const { file, type } of validFiles) {
        const id = uid("file");
        await storeFile(id, file, type);
        metas.push({ id, storedId: id, name: file.name, type, size: file.size });
      }

      if (target || assignedStudent) {
        const assignment = assignedStudent ? {
          studentId: assignedStudent.id,
          studentName: assignedStudent.name,
          studentCode: assignedStudent.code,
          identitySource: "manual" as const,
          identityStatus: "manual" as const,
          identityMessage: "معلم این برگه را از فهرست کلاس به این دانش‌آموز نسبت داده است؛ هویت روی برگه پس از تصحیح کنترل می‌شود.",
        } : {};
        const uploadAudit = assignedStudent ? {
          id: uid("audit"),
          at: new Date().toISOString(),
          actor: "teacher" as const,
          action: "بارگذاری برگه برای دانش‌آموز انتخاب‌شده",
          details: `${faNumber(metas.length)} فایل به ${assignedStudent.name} متصل شد.`,
        } : null;
        if (target) {
          onChange(submissions.map((submission) => submission.id === target.id ? {
            ...submission,
            ...assignment,
            files: [...submission.files, ...metas],
            status: "uploaded",
            result: undefined,
            error: undefined,
            ...(uploadAudit ? { audit: [...submission.audit, uploadAudit] } : {}),
          } : submission));
        } else if (assignedStudent) {
          onChange([...submissions, {
            id: uid("submission"),
            studentId: assignedStudent.id,
            studentName: assignedStudent.name,
            studentCode: assignedStudent.code,
            files: metas,
            status: "uploaded",
            identitySource: "manual",
            identityStatus: "manual",
            identityMessage: "معلم این برگه را از فهرست کلاس به این دانش‌آموز نسبت داده است؛ هویت روی برگه پس از تصحیح کنترل می‌شود.",
            audit: [uploadAudit!],
          }]);
        }
      } else {
        const newSubmissions: Submission[] = metas.map((file) => ({
          id: uid("submission"),
          studentName: "",
          studentCode: "",
          files: [file],
          status: "uploaded",
          identitySource: "pending",
          identityStatus: "missing",
          identityMessage: "نام و کد هنوز خوانده نشده است؛ AI فقط از روی برگه آن‌ها را ثبت می‌کند.",
          audit: [{ id: uid("audit"), at: new Date().toISOString(), actor: "teacher", action: "بارگذاری برگه", details: `فایل ${file.name} بارگذاری شد؛ هویت از نام فایل ساخته نشد.` }],
        }));
        onChange([...submissions, ...newSubmissions]);
      }
      if (validFiles.length) {
        const description = assignedStudent
          ? `${faNumber(validFiles.length)} فایل به ردیف «${assignedStudent.name}» در فهرست کلاس متصل شد.`
          : `${faNumber(validFiles.length)} فایل در فضای امن حساب شما روی سرور ذخیره شد.`;
        notify({ title: assignedStudent ? "برگه به دانش‌آموز انتخاب‌شده وصل شد" : "برگه‌ها آماده شد", description, variant: "success" });
      }
    } catch (error) {
      notify({ title: "ذخیرهٔ فایل ناموفق بود", description: error instanceof Error ? error.message : "لطفاً دوباره تلاش کنید.", variant: "error" });
    } finally {
      setBusy(false);
      if (bulkInput.current) bulkInput.current.value = "";
      if (rosterInput.current) rosterInput.current.value = "";
    }
  };

  const onBulkInput = (event: ChangeEvent<HTMLInputElement>) => processFiles(Array.from(event.target.files ?? []));
  const onRosterInput = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (!selectedStudent) {
      notify({ title: "دانش‌آموز را انتخاب کنید", description: "ابتدا از فهرست کلاس دانش‌آموز موردنظر را برگزینید.", variant: "error" });
      event.target.value = "";
      return;
    }
    if (selectedTarget?.status === "ambiguous") {
      notify({ title: "چند ردیف برای این دانش‌آموز پیدا شد", description: "ردیف‌های تکراری را در فهرست پایین بررسی کنید؛ فایلی به ردیف نامشخص وصل نشد.", variant: "error" });
      event.target.value = "";
      return;
    }
    const targetId = selectedTarget?.status === "matched" ? selectedTarget.submission.id : undefined;
    event.target.value = "";
    void processFiles(files, targetId, selectedStudent);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    processFiles(Array.from(event.dataTransfer.files));
  };

  const updateStudent = (id: string, patch: Partial<Submission>) => {
    const identityEdited = "studentName" in patch || "studentCode" in patch;
    onChange(submissions.map((submission) => {
      if (submission.id !== id) return submission;
      if (!identityEdited) return { ...submission, ...patch };
      const name = ("studentName" in patch ? patch.studentName ?? "" : submission.studentName).trim();
      const code = ("studentCode" in patch ? patch.studentCode ?? "" : submission.studentCode).trim();
      const hasIdentity = Boolean(name || code);
      return {
        ...submission,
        ...patch,
        studentId: undefined,
        identitySource: hasIdentity ? "manual" : "pending",
        identityStatus: hasIdentity ? "manual" : "missing",
        identityMessage: hasIdentity
          ? "اطلاعات واردشده توسط معلم ثبت شد؛ هویت روی برگه پس از تصحیح بررسی می‌شود."
          : "نام و کد خالی‌اند؛ هویت ساختگی ثبت نمی‌شود و هنگام تصحیح فقط از نوشته‌های خوانا روی برگه خوانده خواهد شد.",
      };
    }));
  };

  const removeSubmission = async (submission: Submission) => {
    onChange(submissions.filter((item) => item.id !== submission.id));
    await Promise.allSettled(submission.files.map((file) => deleteStoredFile(file.storedId)));
  };

  const removeFile = async (submissionId: string, file: FileMeta) => {
    const target = submissions.find((submission) => submission.id === submissionId);
    if (!target) return;
    updateStudent(submissionId, { files: target.files.filter((item) => item.id !== file.id), status: "uploaded", result: undefined });
    await deleteStoredFile(file.storedId);
  };

  const previewFile = async (file: FileMeta) => {
    const stored = await getStoredFile(file.storedId);
    if (!stored) {
      notify({ title: "فایل روی سرور پیدا نشد", description: "دوباره آن را بارگذاری کنید.", variant: "error" });
      return;
    }
    const url = URL.createObjectURL(stored.blob);
    window.open(url, "_blank", "noopener,noreferrer");
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  return (
    <div className="submission-uploader">
      {className && <section className="roster-student-upload" aria-labelledby="roster-student-upload-title">
        <div className="roster-student-upload-heading">
          <span className="roster-student-upload-icon"><UsersRound size={19} /></span>
          <div>
            <h3 id="roster-student-upload-title">بارگذاری جداگانه برای دانش‌آموز کلاس</h3>
            <p>یک دانش‌آموز را انتخاب کنید؛ فایل‌های بعدی فقط به همان نفر وصل می‌شوند، نه به بقیهٔ کلاس.</p>
          </div>
          <span className="badge badge-neutral">{className}</span>
        </div>
        {activeStudents.length ? <div className="roster-student-upload-controls">
          <input ref={rosterInput} type="file" hidden multiple accept={ACCEPTED_FILE_EXTENSIONS} onChange={onRosterInput} aria-label="فایل‌های دانش‌آموز انتخاب‌شده" />
          <div className="form-field">
            <label htmlFor="roster-upload-student">دانش‌آموز</label>
            <select id="roster-upload-student" className="select" value={selectedStudent?.id ?? ""} onChange={(event) => setSelectedRosterStudentId(event.target.value)} disabled={busy}>
              <option value="">انتخاب یک دانش‌آموز از فهرست…</option>
              {activeStudents.map((student) => {
                const target = findRosterSubmission(submissions, student);
                const detail = target.status === "ambiguous"
                  ? "چند ردیف؛ نیازمند بررسی"
                  : target.status === "matched" && target.submission.files.length
                    ? `${faNumber(target.submission.files.length)} فایل ثبت‌شده`
                    : "بدون برگه";
                return <option key={student.id} value={student.id}>{student.name} · {student.code || "بدون کد"} — {detail}</option>;
              })}
            </select>
          </div>
          <button type="button" className="btn btn-primary" disabled={busy || !selectedStudent || selectedTarget?.status === "ambiguous"} onClick={() => rosterInput.current?.click()}>
            {busy ? <LoaderCircle className="spin-icon" size={16} /> : <FilePlus2 size={16} />}
            {selectedTarget?.status === "matched" && selectedTarget.submission.files.length ? "افزودن صفحه / فایل" : "انتخاب برگهٔ این دانش‌آموز"}
          </button>
          {selectedTarget?.status === "ambiguous" && <p className="roster-student-upload-warning" role="alert">چند ردیف با این دانش‌آموز تطبیق دارد؛ ابتدا ردیف‌های تکراری فهرست پایین را بررسی کنید تا فایل اشتباهی به کسی وصل نشود.</p>}
          {selectedTarget?.status === "matched" && selectedTarget.submission.files.length > 0 && <p className="roster-student-upload-note">{faNumber(selectedTarget.submission.files.length)} فایل قبلاً برای «{selectedStudent?.name}» ثبت شده؛ فایل جدید هم به همان دانش‌آموز اضافه می‌شود.</p>}
        </div> : <p className="roster-student-upload-warning">فهرست دانش‌آموزان فعال این کلاس خالی است؛ ابتدا از بخش «کلاس‌ها» دانش‌آموزان را ثبت کنید.</p>}
      </section>}
      <div className="upload-layout">
        <div
          className={`bulk-dropzone ${dragActive ? "drag-active" : ""}`}
          onDragOver={(event) => { event.preventDefault(); setDragActive(true); }}
          onDragLeave={() => setDragActive(false)}
          onDrop={onDrop}
        >
          <input ref={bulkInput} type="file" accept={ACCEPTED_FILE_EXTENSIONS} multiple hidden onChange={onBulkInput} />
          <span className="upload-illustration"><UploadCloud size={29} /></span>
          <h3>برگه‌ها را اینجا رها کنید</h3>
          <p>پسوندهای مجاز: {ACCEPTED_FILE_LABEL} · حداکثر {MAX_FILE_SIZE_LABEL} برای هر فایل</p>
          <button className="btn btn-primary" disabled={busy} onClick={() => bulkInput.current?.click()}>{busy ? <LoaderCircle className="spin-icon" size={17} /> : <FilePlus2 size={17} />}{busy ? "در حال ذخیره…" : "انتخاب فایل‌ها"}</button>
          <span className="bulk-upload-note">بارگذاری گروهی هر فایل را به‌شکل یک ردیف بی‌نام می‌سازد. برای چند صفحهٔ متعلق به یک نفر، یک ردیف دستی بسازید و فایل‌ها را به همان ردیف اضافه کنید؛ با کلاس انتخاب‌شده هم می‌توانید از فهرست، دانش‌آموز مشخص را انتخاب کنید.</span>
        </div>
        <aside className="add-student-panel">
          <span className="add-student-icon"><UserPlus size={22} /></span>
          <h3>یا دانش‌آموز را جدا اضافه کنید</h3>
          <p>برای چند عکس یا چند فایل متعلق به یک نفر، یک ردیف بسازید؛ نام و کد را می‌توانید خالی بگذارید.</p>
          <div className="form-field"><label htmlFor="new-student-name">نام و نام خانوادگی <span className="optional-label">اختیاری</span></label><input id="new-student-name" className="input" value={studentName} onChange={(event) => setStudentName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") addStudent(); }} placeholder="اگر روی برگه خوانا نیست، خالی بگذارید" /></div>
          <div className="form-field"><label htmlFor="new-student-code">کد دانش‌آموزی <span className="optional-label">اختیاری</span></label><input id="new-student-code" className="input" value={studentCode} onChange={(event) => setStudentCode(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") addStudent(); }} placeholder="مثلاً ۹۸۱۲۴" /></div>
          <button className="btn btn-secondary" onClick={addStudent}><Plus size={16} />{studentName.trim() || studentCode.trim() ? "افزودن به فهرست" : "افزودن ردیف بی‌نام"}</button>
        </aside>
      </div>

      <div className="submission-list-section">
        <div className="submission-list-heading"><div><h3>فهرست برگه‌ها</h3><p>نام و کد از نام فایل ساخته نمی‌شود؛ AI فقط متن خوانش‌پذیر روی برگه را ثبت می‌کند و موارد مبهم برای تأیید شما می‌ماند.</p></div><span className="badge badge-neutral"><UsersRound size={13} />{faNumber(submissions.length)} دانش‌آموز · {faNumber(submissions.reduce((sum, submission) => sum + submission.files.length, 0))} فایل</span></div>
        {submissions.length ? <div className="submission-upload-list">{submissions.map((submission, index) => (
          <article className={`submission-upload-card ${!submission.files.length ? "missing-files" : ""}`} key={submission.id}>
            <div className="submission-order">{faNumber(index + 1)}</div>
            <div className="submission-identity-fields">
              <div className="submission-identity-field"><label htmlFor={`submission-name-${submission.id}`}>نام دانش‌آموز</label><input id={`submission-name-${submission.id}`} className="input" value={submission.studentName} onChange={(event) => updateStudent(submission.id, { studentName: event.target.value })} placeholder="نام ثبت نشده" aria-label={`نام دانش‌آموز ${index + 1}`} /></div>
              <div className="submission-identity-field"><label htmlFor={`submission-code-${submission.id}`}>کد دانش‌آموزی</label><input id={`submission-code-${submission.id}`} className="input" value={submission.studentCode} onChange={(event) => updateStudent(submission.id, { studentCode: event.target.value })} aria-label={`کد دانش‌آموز ${index + 1}`} /></div>
            </div>
            <div className="submission-file-area">
              {submission.files.map((file) => <div className="uploaded-file-chip" key={file.id}>
                <button type="button" className="file-chip-main" onClick={() => previewFile(file)} title="مشاهدهٔ فایل">
                  {file.type === "application/pdf" ? <FileText size={17} /> : <FileImage size={17} />}
                  <span><strong>{file.name}</strong><small>{formatBytes(file.size)}</small></span>
                </button>
                <button className="file-chip-remove" onClick={() => removeFile(submission.id, file)} aria-label={`حذف ${file.name}`}><X size={14} /></button>
              </div>)}
              <label className="add-page-button"><Paperclip size={15} /><span>{submission.files.length ? "افزودن صفحه / فایل" : `انتخاب برگه (${ACCEPTED_FILE_LABEL})`}</span><input type="file" hidden multiple accept={ACCEPTED_FILE_EXTENSIONS} onChange={(event) => { processFiles(Array.from(event.target.files ?? []), submission.id); event.target.value = ""; }} /></label>
            </div>
            <div className="submission-card-status">{submission.result ? <span className="badge badge-success">تصحیح‌شده</span> : submission.files.length ? <span className="badge badge-info">آمادهٔ تصحیح</span> : <span className="badge badge-warning">{submission.identitySource === "roster" ? "برگه مفقود" : "فایل لازم است"}</span>}<button className="icon-button btn-icon-small danger-hover" onClick={() => removeSubmission(submission)} aria-label={`حذف ${submission.studentName || `ردیف بی‌نام ${index + 1}`}`}><Trash2 size={15} /></button></div>
          </article>
        ))}</div> : <div className="submission-list-empty"><UsersRound size={25} /><span>هنوز برگه‌ای اضافه نشده است.</span></div>}
      </div>
    </div>
  );
}
