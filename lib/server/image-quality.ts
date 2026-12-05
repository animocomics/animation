/**
 * Is this photograph worth sending to a model?
 *
 * Measured on the operator's own three pages, which is why this exists:
 *
 *   - the essay (888×771) arrived at 200 px per text line and reads cleanly;
 *   - the computer sheet (540×720) arrived at 85 px per line and reads, with effort;
 *   - the worksheet (550×734) has a quarter of the pixels per line, faint pencil under the
 *     teacher's own pen strokes, and its reading was mostly guesses.
 *
 * No model can recover a stroke that was never captured, so the honest thing is to say so
 * *before* a request is paid for — and to say what to do instead. A grader that accepts an
 * unreadable photo and returns a confident transcription is worse than one that asks for a
 * better photo, because the teacher cannot tell the two apart afterwards.
 *
 * The measurement is made with the same line finder the importer uses, so the number the
 * operator sees is the number the reading will actually have.
 */
export type ImageQuality = {
  /** True when the page is dense enough that a reading can be trusted. */
  usable: boolean;
  /** Median pixels of page height per detected line of text. */
  pxPerLine: number;
  /** Lines found by the same detector the importer uses. */
  lines: number;
  width: number;
  height: number;
  /** A sentence for the operator: what is wrong and what to do about it. */
  verdict: string;
  /** True when the shortfall is the camera, not the page. */
  fixableByReshooting: boolean;
};

/**
 * The floor below which Persian handwriting stops being readable.
 *
 * Dot placement is what separates ب, پ, ت, ث, ن, ی — and ج, چ, ح, خ — from each other. Below about
 * 25 px of line height those dots merge into a single smear, and every model in the benchmark
 * (including the ones with CER under 5% on clean data) starts substituting one letter for another.
 * 40 px is the point where a crop is comfortable rather than marginal; between 25 and 40 the reading
 * is possible but must be treated as uncertain.
 */
export const PX_PER_LINE_FLOOR = 25;
export const PX_PER_LINE_COMFORT = 40;

/**
 * The measured values of the operator's three pages, which are what these thresholds are set from:
 *
 *   essay      9 line groups, ink 69 px tall, contrast 122 → reads cleanly
 *   computer  14 line groups, ink 23 px tall, contrast 116 → borderline (23 is under the 25 floor)
 *   worksheet 13 line groups, ink 37 px tall, contrast 100 → the weakest reading, for other reasons
 *
 * The worksheet's ink is *taller* than the computer sheet's, so ink height alone does not explain
 * it: its strokes are thin pencil with the teacher's own pen crossing them, which is a density of
 * connected ink rather than a size problem. That case is not detectable from geometry, so the
 * verdict does not pretend to detect it — it is reported per line, as «؟», by the reader itself.
 */
export const MEASURED_PAGES = { essay: { ink: 69, contrast: 122 }, computer: { ink: 23, contrast: 116 }, worksheet: { ink: 37, contrast: 100 } };

export function judgeImageQuality(input: { width: number; height: number; lines: number; pxPerLine: number; medianInkHeight?: number; contrast?: number }): ImageQuality {
  const { width, height, lines, pxPerLine } = input;
  const rounded = Math.round(pxPerLine);
  if (!lines) {
    return {
      usable: false,
      pxPerLine: 0,
      lines: 0,
      width,
      height,
      verdict: "هیچ خطی از نوشته در این تصویر پیدا نشد. یا برگه خالی است، یا نور و زاویهٔ عکس اجازهٔ تشخیص نمی‌دهد. یک عکس تازه، عمود بر برگه و با نور یکنواخت بگیرید.",
      fixableByReshooting: true,
    };
  }
  /*
   * Faint ink is its own failure and a different fix: the page can have plenty of room per line and
   * still be unreadable because the pencil barely marks the paper. Below ~40 luminance levels of
   * separation, the strokes and the paper's texture are the same thing, and the line finder — let
   * alone a model — sees texture. The operator's worksheet measured 45; a sharp pen on white paper
   * measures well over 120.
   */
  const contrast = input.contrast ?? 200;
  const inkHeight = Math.round(input.medianInkHeight ?? rounded);
  if (contrast < 60) {
    return {
      usable: false,
      pxPerLine: rounded,
      lines,
      width,
      height,
      verdict: `نوشته در این عکس بسیار کم‌رنگ است (تفاوت روشنایی جوهر و کاغذ فقط ${contrast} از ۲۵۵). با این نور، مداد و بافت کاغذ از هم جدا نمی‌شوند. عکس را در نور یکنواخت و بدون سایه بگیرید، یا با خودکار/مداد پررنگ‌تر بنویسید.`,
      fixableByReshooting: true,
    };
  }
  if (inkHeight && inkHeight < PX_PER_LINE_FLOOR) {
    return {
      usable: false,
      pxPerLine: rounded,
      lines,
      width,
      height,
      verdict: `ارتفاع خودِ نوشته در این عکس حدود ${inkHeight} پیکسل است (حد لازم ${PX_PER_LINE_FLOOR}). نقطه‌های حروف در این اندازه به هم می‌چسبند؛ عکس را نزدیک‌تر بگیرید یا برگه را اسکن کنید.`,
      fixableByReshooting: true,
    };
  }
  if (rounded < PX_PER_LINE_FLOOR) {
    return {
      usable: false,
      pxPerLine: rounded,
      lines,
      width,
      height,
      verdict: `هر خط نوشته در این عکس فقط ${rounded} پیکسل ارتفاع دارد (حد لازم ${PX_PER_LINE_FLOOR}). نقطه‌های حروف در این اندازه به هم می‌چسبند و خواندنِ مطمئن ممکن نیست؛ عکس را نزدیک‌تر بگیرید یا صفحه را اسکن کنید.`,
      fixableByReshooting: true,
    };
  }
  if (rounded < PX_PER_LINE_COMFORT) {
    return {
      usable: true,
      pxPerLine: rounded,
      lines,
      width,
      height,
      verdict: `هر خط ${rounded} پیکسل است: خواندن ممکن است ولی مرزی. جاهایی که حرف‌ها به هم چسبیده‌اند با علامت «؟» نشان داده می‌شوند. برای نتیجهٔ مطمئن‌تر، عکس نزدیک‌تر بهتر است.`,
      fixableByReshooting: false,
    };
  }
  return {
    usable: true,
    pxPerLine: rounded,
    lines,
    width,
    height,
    verdict: `هر خط ${rounded} پیکسل است؛ برای خواندن کافی است.`,
    fixableByReshooting: false,
  };
}
