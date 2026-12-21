import assert from "node:assert/strict";
import test from "node:test";
import { toReadablePlainText } from "../lib/plain-text-math";

test("plain-text math removes dollar delimiters and renders common fractions and scripts", () => {
  assert.equal(
    toReadablePlainText("Energy is $\\frac{m v^2}{2}$ joules."),
    "Energy is (m v²)/2 joules.",
  );
  assert.equal(toReadablePlainText("$M_e/M_g = R_e^2$"), "Mₑ/M₍g₎ = Rₑ²");
});

test("nested fractions, roots, Greek symbols and TeX spacing stay readable", () => {
  assert.equal(toReadablePlainText("\\(\\frac{\\frac{1}{2}+x}{3}\\)"), "(1/2+x)/3");
  assert.equal(toReadablePlainText("$$\\sqrt[3]{x^2} + \\pi r^2$$"), "³√(x²) + π r²");
  assert.equal(toReadablePlainText("\\left( a \\cdot b \\right)"), "(a · b)");
});

test("escaped set braces remain visible while TeX grouping braces disappear", () => {
  assert.equal(toReadablePlainText("$\\{x \\mid x>0\\}$"), "{x | x>0}");
  assert.equal(toReadablePlainText("\\text{mass} = \\mathrm{H_2O}"), "mass = H₂O");
});

test("ordinary prose is unchanged and unmatched dollar signs are not silently discarded", () => {
  const prose = "این سؤال را بدون فرمول بخوانید.";
  assert.equal(toReadablePlainText(prose), prose);
  assert.equal(toReadablePlainText("قیمت $5"), "قیمت $5");
});
