import type { Exam, SchoolClass } from "./types";
import { uid } from "./utils";

/** Convert legacy exams into the roster model without inventing a class for ungrouped exams. */
export function migrateLegacyExams(exams: Exam[], now = new Date().toISOString()): { exams: Exam[]; classes: SchoolClass[] } {
  const classes: SchoolClass[] = [];
  const migratedExams = exams.map((exam) => {
    const className = (exam.className ?? "").trim();
    if (!className) {
      return { ...exam, classId: undefined, className: "" };
    }

    let schoolClass = classes.find((item) => item.name === className);
    if (!schoolClass) {
      schoolClass = { id: uid("class"), name: className, grade: "", subject: exam.subject, academicYear: "۱۴۰۵–۱۴۰۶", students: [], createdAt: now, updatedAt: now };
      classes.push(schoolClass);
    }
    for (const submission of exam.submissions ?? []) {
      if (submission.studentName.trim() && !schoolClass.students.some((student) => student.code === submission.studentCode && student.name === submission.studentName)) {
        schoolClass.students.push({ id: submission.studentId || uid("student"), name: submission.studentName, code: submission.studentCode, active: true });
      }
    }
    return { ...exam, classId: schoolClass.id, className: schoolClass.name };
  });
  return { exams: migratedExams, classes };
}
