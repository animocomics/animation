import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";

const bench = require(path.resolve(__dirname, "../tools/reading-bench/live-reading.cjs")) as {
  isNumericToken(value: string): boolean;
  loadLexicon(): Set<string>;
  unknownWords(reading: string): string[];
};

test("the reading benchmark merges the default supplement, honors NOMREH_LEXICON, and ignores numerals", () => {
  const previous = process.env.NOMREH_LEXICON;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reading-bench-lexicon-"));
  const customFile = path.join(dir, "custom.txt");
  fs.writeFileSync(customFile, "نمره\nکد\n");

  try {
    delete process.env.NOMREH_LEXICON;
    const defaults = bench.loadLexicon();
    assert.ok(defaults.has("میتواند"), "the default base and DastKhat supplement are combined");
    assert.deepEqual(bench.unknownWords("میتواند"), [], "a DastKhat form is not reported as unknown");

    process.env.NOMREH_LEXICON = customFile;
    const custom = bench.loadLexicon();
    assert.deepEqual([...custom], ["نمره", "کد"], "a custom path replaces, rather than extends, both defaults");
    assert.deepEqual(bench.unknownWords("میتواند"), ["میتواند"], "the custom list does not inherit DastKhat terms");
    assert.deepEqual(
      bench.unknownWords("نمره ۱۲۴ و ۳٫۱۳ و ۱۲٪ و کد 12345 ١٢٬٣٤٥"),
      [],
      "Persian, Arabic, ASCII, grouped, decimal and percent numerals are not unknown words",
    );
    for (const value of ["۱۲۴", "٣٫١٣", "١٢٬٣٤٥", "12345", "۱۲٪"]) {
      assert.equal(bench.isNumericToken(value), true, `${value} should be recognized as numeric`);
    }
    assert.equal(bench.isNumericToken("دادهها"), false);
  } finally {
    if (previous === undefined) delete process.env.NOMREH_LEXICON;
    else process.env.NOMREH_LEXICON = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
