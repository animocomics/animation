/**
 * Readable plain-text fallback for the lightweight LaTeX emitted by vision models.
 *
 * The question editor is deliberately a plain-text control, not a math renderer. Keep the
 * mathematical meaning visible (fractions stay fractions, scripts become Unicode scripts) without
 * leaking `$...$` delimiters or common TeX commands into teacher-facing fields. Unknown commands
 * are rendered as their names rather than silently erased.
 */
function readBraceGroup(source: string, openingBrace: number): { value: string; end: number } | null {
  if (source[openingBrace] !== "{") return null;
  let depth = 0;
  let escaped = false;
  for (let index = openingBrace; index < source.length; index += 1) {
    const character = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return { value: source.slice(openingBrace + 1, index), end: index + 1 };
    }
  }
  return null;
}

function replaceGroupedCommand(
  source: string,
  commandPattern: RegExp,
  render: (contents: string) => string,
): string {
  let output = "";
  let cursor = 0;
  commandPattern.lastIndex = 0;
  for (;;) {
    const match = commandPattern.exec(source);
    if (!match) break;
    let openingBrace = match.index + match[0].length;
    while (/\s/.test(source[openingBrace] ?? "")) openingBrace += 1;
    const group = readBraceGroup(source, openingBrace);
    if (!group) continue;
    output += source.slice(cursor, match.index) + render(group.value);
    cursor = group.end;
    commandPattern.lastIndex = cursor;
  }
  return output + source.slice(cursor);
}

function replaceSquareRoot(source: string): string {
  const pattern = /\\sqrt\s*/g;
  let output = "";
  let cursor = 0;
  for (;;) {
    const match = pattern.exec(source);
    if (!match) break;
    let argumentStart = match.index + match[0].length;
    let rootIndex: string | undefined;
    if (source[argumentStart] === "[") {
      const close = source.indexOf("]", argumentStart + 1);
      if (close >= 0) {
        rootIndex = source.slice(argumentStart + 1, close);
        argumentStart = close + 1;
        while (/\s/.test(source[argumentStart] ?? "")) argumentStart += 1;
      }
    }
    const radicand = readBraceGroup(source, argumentStart);
    if (!radicand) continue;
    const root = rootIndex ? scriptText(convertLatex(rootIndex).trim(), SUPERSCRIPT, true) : "";
    output += source.slice(cursor, match.index) + `${root}√(${convertLatex(radicand.value).trim()})`;
    cursor = radicand.end;
    pattern.lastIndex = cursor;
  }
  return output + source.slice(cursor);
}

function wrapFractionSide(value: string): string {
  const trimmed = value.trim();
  return /\s|[+−=×·/]/.test(trimmed) ? `(${trimmed})` : trimmed;
}

const SUBSCRIPT: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ", o: "ₒ", p: "ₚ", r: "ᵣ", s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ",
  "+": "₊", "−": "₋", "-": "₋", "=": "₌", "(": "₍", ")": "₎",
};
const SUPERSCRIPT: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  a: "ᵃ", b: "ᵇ", c: "ᶜ", d: "ᵈ", e: "ᵉ", f: "ᶠ", g: "ᵍ", h: "ʰ", i: "ⁱ", j: "ʲ", k: "ᵏ", l: "ˡ", m: "ᵐ", n: "ⁿ", o: "ᵒ", p: "ᵖ", r: "ʳ", s: "ˢ", t: "ᵗ", u: "ᵘ", v: "ᵛ", w: "ʷ", x: "ˣ", y: "ʸ", z: "ᶻ",
  "+": "⁺", "−": "⁻", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾",
};

function scriptText(value: string, table: Record<string, string>, superscript: boolean): string {
  const mapped = [...value].map((character) => table[character]);
  if (mapped.every(Boolean)) return mapped.join("");
  const [open, close] = superscript ? ["⁽", "⁾"] : ["₍", "₎"];
  return `${open}${value}${close}`;
}

function replaceMathbb(text: string): string {
  const doubleStruck: Record<string, string> = { C: "ℂ", H: "ℍ", N: "ℕ", P: "ℙ", Q: "ℚ", R: "ℝ", Z: "ℤ" };
  return replaceGroupedCommand(text, /\\mathbb\s*/g, (contents) => doubleStruck[contents.trim()] ?? contents);
}

function convertLatex(source: string, depth = 0): string {
  if (depth > 8) return source;
  let text = source;

  // Fractions take two groups, so parse them explicitly (including nested fractions).
  const fractionPattern = /\\(?:frac|dfrac|tfrac|cfrac)\s*\{/g;
  let fractionOutput = "";
  let fractionCursor = 0;
  for (;;) {
    const match = fractionPattern.exec(text);
    if (!match) break;
    const numeratorStart = match.index + match[0].length - 1;
    const numerator = readBraceGroup(text, numeratorStart);
    if (!numerator) continue;
    let denominatorStart = numerator.end;
    while (/\s/.test(text[denominatorStart] ?? "")) denominatorStart += 1;
    const denominator = readBraceGroup(text, denominatorStart);
    if (!denominator) continue;
    const top = convertLatex(numerator.value, depth + 1).trim();
    const bottom = convertLatex(denominator.value, depth + 1).trim();
    fractionOutput += text.slice(fractionCursor, match.index)
      + `${wrapFractionSide(top)}/${wrapFractionSide(bottom)}`;
    fractionCursor = denominator.end;
    fractionPattern.lastIndex = fractionCursor;
  }
  text = fractionOutput + text.slice(fractionCursor);

  text = replaceMathbb(text);
  text = replaceGroupedCommand(text, /\\(?:text|textrm|textnormal|mathrm|mathbf|mathit|mathcal|operatorname|boxed)\s*/g, (contents) => convertLatex(contents, depth + 1));
  text = replaceGroupedCommand(text, /\\overline\s*/g, (contents) => `${convertLatex(contents, depth + 1)}̅`);
  text = replaceGroupedCommand(text, /\\underline\s*/g, (contents) => `${convertLatex(contents, depth + 1)}̲`);
  text = replaceGroupedCommand(text, /\\bar\s*/g, (contents) => `${convertLatex(contents, depth + 1)}̄`);
  text = replaceGroupedCommand(text, /\\vec\s*/g, (contents) => `${convertLatex(contents, depth + 1)}⃗`);
  text = replaceSquareRoot(text);

  // TeX spacing commands and alignment wrappers have no mathematical content.
  text = text
    .replace(/\\\\(?:\[[^\]]+\])?/g, "\n")
    .replace(/\\(?:begin|end)\{(?:aligned|align\*?|array|cases|split|equation\*?|matrix|pmatrix|bmatrix)\}/g, "")
    .replace(/\\(?:displaystyle|textstyle|scriptstyle|scriptscriptstyle|left|right)\b/g, "")
    .replace(/\\(?:quad|qquad|enspace|thinspace)\b/g, " ")
    .replace(/\\[,;:!]/g, " ")
    .replace(/\\over\b/g, "/")
    .replace(/\\([{}])/g, (_match, brace: string) => brace === "{" ? "\uE000" : "\uE001");

  const symbols: Record<string, string> = {
    cdot: "·", ast: "∗", times: "×", div: "÷", pm: "±", mp: "∓", le: "≤", leq: "≤", ge: "≥", geq: "≥",
    ne: "≠", neq: "≠", approx: "≈", sim: "∼", simeq: "≃", equiv: "≡", propto: "∝", infty: "∞", partial: "∂", nabla: "∇",
    rightarrow: "→", to: "→", Leftarrow: "⇐", leftarrow: "←", Rightarrow: "⇒", implies: "⇒", iff: "⇔", mapsto: "↦",
    pi: "π", theta: "θ", lambda: "λ", mu: "μ", Delta: "Δ", alpha: "α", beta: "β", gamma: "γ", omega: "ω", Omega: "Ω",
    Sigma: "Σ", rho: "ρ", phi: "φ", varphi: "ϕ", degree: "°", ell: "ℓ", angle: "∠", perp: "⊥", parallel: "∥",
    therefore: "∴", because: "∵", in: "∈", notin: "∉", mid: "|", subset: "⊂", subseteq: "⊆", cup: "∪", cap: "∩", emptyset: "∅",
    sum: "∑", prod: "∏", int: "∫", cdots: "⋯", ldots: "…", vdots: "⋮", hbar: "ℏ", timespace: "×",
    sin: "sin", cos: "cos", tan: "tan", log: "log", ln: "ln", lim: "lim", max: "max", min: "min",
    not: "¬", percent: "%",
  };
  text = text.replace(/\\([A-Za-z]+)\b/g, (_command, name: string) => symbols[name] ?? name);

  text = text
    .replace(/_\{([^{}]+)\}/g, (_match, value: string) => scriptText(value, SUBSCRIPT, false))
    .replace(/_([A-Za-z0-9])/g, (_match, value: string) => scriptText(value, SUBSCRIPT, false))
    .replace(/\^\{([^{}]+)\}/g, (_match, value: string) => scriptText(value, SUPERSCRIPT, true))
    .replace(/\^([A-Za-z0-9+-])/g, (_match, value: string) => scriptText(value, SUPERSCRIPT, true));

  // Remaining braces are TeX grouping. Escaped braces are held until after grouping removal.
  return text
    .replace(/(?<!\\)[{}]/g, "")
    .replace(/\\([%&#_])/g, "$1")
    .replace(/\uE000/g, "{")
    .replace(/\uE001/g, "}");
}

/** Remove paired math delimiters and convert common LaTeX to readable plain notation. */
export function toReadablePlainText(value: string): string {
  if (typeof value !== "string" || !value) return "";
  let text = value
    .replace(/\r\n?/g, "\n")
    .replace(/\\\(([^]*?)\\\)/g, "$1")
    .replace(/\\\[([^]*?)\\\]/g, "$1")
    .replace(/\$\$([^]*?)\$\$/g, "$1")
    .replace(/(^|[^\\])\$([^]*?)\$/g, "$1$2");
  text = convertLatex(text);
  return text
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
