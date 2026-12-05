import { expect, test } from "vite-plus/test";
import {
  allBodies,
  cleanLatex,
  familyFor,
  figureFiles,
  figureLatex,
  fullDocument,
  langPrompt,
  placeFigures,
  preamble,
  PROMPT,
  withFigureTool,
} from "../src/pipeline.ts";
import { typstBodies, typstDocument, typstPreamble } from "../src/typst.ts";

test("cleanup: keeps only the body when the model wraps it in fences or a whole document", () => {
  expect(cleanLatex("```latex\n$x^2$\n```")).toBe("$x^2$\n");
  expect(
    cleanLatex("<think>hmm</think>\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}"),
  ).toBe("Hello\n");
  expect(cleanLatex("\\usepackage{amsmath}\n$a$")).toBe("$a$\n");
});

test("prompt: English adds nothing; other languages say not to translate", () => {
  expect(langPrompt("english")).toBe("");
  expect(langPrompt("french")).toContain("keep it in French");
  expect(langPrompt("Dutch")).toContain("Do not translate");
});

test("preview: pdflatex for English, French and unlisted languages; XeTeX for the rest", () => {
  expect(familyFor("english")).toBe("pdftex");
  expect(familyFor("french")).toBe("pdftex");
  expect(familyFor("Dutch")).toBe("pdftex");
  expect(familyFor("arabic")).toBe("xetex");
  expect(familyFor("german")).toBe("xetex");
});

test("preamble: every package before the language setup (Arabic's bidi must come last)", () => {
  const p = preamble("arabic", "xetex");
  const lang = p.indexOf("\\usepackage{polyglossia}");
  expect(lang).toBeGreaterThan(0);
  for (const pkg of ["amsmath", "xcolor", "geometry"]) expect(p.indexOf(pkg)).toBeLessThan(lang);
  expect(p.indexOf("\\newtheorem")).toBeGreaterThan(lang);
  expect(p).toContain("\\arabicfont");
});

test("preamble: French with pdflatex uses babel", () => {
  const p = preamble("french", "pdftex");
  expect(p).toContain("\\usepackage[french]{babel}");
  expect(p).not.toContain("polyglossia");
});

test("export: pages are numbered, and each starts a new page in the full document", () => {
  expect(allBodies(["a", "b"])).toBe("% ---- page 1\na\n\n% ---- page 2\nb\n");
  const doc = fullDocument(["a", "b"], "english");
  expect(doc).toContain("\\begin{document}");
  expect(doc).toContain("\\clearpage\n% ---- page 2");
});

test("typst: language, theorem blocks, and pages separated by page breaks", () => {
  expect(typstPreamble("arabic")).toContain('lang: "ar"');
  expect(typstPreamble("arabic")).toContain("Amiri");
  expect(typstPreamble("Dutch")).not.toContain("lang:");
  expect(typstPreamble("english")).toContain("#let theorem(body)");
  expect(typstDocument(["a", "b"], "english")).toContain("#pagebreak()\n// ---- page 2");
  expect(typstBodies(["a"])).toBe("// ---- page 1\na\n");
});

test("theorems: named in the writing language, numbered straight through (no 'Lemma 0.1')", () => {
  const fr = preamble("french", "pdftex");
  expect(fr).toContain("\\newtheorem{theorem}{Théorème}\n");
  expect(fr).toContain("\\newtheorem{lemma}[theorem]{Lemme}");
  expect(fr).toContain("\\renewcommand{\\proofname}{Démonstration}");
  expect(preamble("english", "pdftex")).not.toContain("[section]");
  expect(preamble("Dutch", "pdftex")).toContain("{Theorem}"); // unknown language: English names
  expect(typstPreamble("arabic")).toContain('_thm("توطئة", body)');
  expect(typstPreamble("german")).toContain("_Beweis._");
});

test("figures: the model with the figure tool is told to call it, instead of describing drawings", () => {
  const told = withFigureTool(PROMPT);
  expect(PROMPT).toContain("[FIGURE: short description]");
  expect(told).not.toContain("[FIGURE:");
  expect(told).toContain("call the figure tool");
  // the user's own instructions: the rule is added
  expect(withFigureTool("Read it.")).toBe(
    `Read it.\n${told.split("\n").find((l) => l.includes("figure tool"))}`,
  );
});

test("figures: placed as wide as on the paper (from a fifth of the line to all of it); the files a text uses", () => {
  expect(figureLatex("page0001-x-1", 0.338)).toBe(
    "\\begin{center}\\includegraphics[width=0.34\\linewidth]{figures/page0001-x-1.jpg}\\end{center}",
  );
  expect(figureLatex("a", 0.05)).toContain("width=0.2\\linewidth");
  expect(figureLatex("a", 1.4)).toContain("width=1\\linewidth");
  const text = `${figureLatex("p1-a-1", 0.5)}\n${figureLatex("p1-a-1", 0.5)}\n#image("figures/p2-b-2.png")`;
  expect(figureFiles(text)).toEqual(["p1-a-1.jpg", "p2-b-2.png"]); // (.png: as early ones were)
});

test("figures: placed between the paragraphs at their height on the page, or for the model's own includegraphics", () => {
  const text = "A\n\nB\n\nC\n\nD\n";
  expect(placeFigures(text, [])).toBe(text);
  expect(placeFigures(text, [{ line: "F", at: 0.07 }])).toBe("F\n\nA\n\nB\n\nC\n\nD\n");
  expect(
    placeFigures(text, [
      { line: "G", at: 0.99 },
      { line: "F", at: 0.6 },
    ]),
  ).toBe("A\n\nB\n\nF\n\nC\n\nD\n\nG\n");
  // the model's own \\includegraphics are the drawings, in order; one of ours stays as it is
  expect(
    placeFigures("x \\includegraphics[width=1cm]{diag.png}\n\ny \\includegraphics{figures/p-a-1.png}\n", [
      { line: "F", at: 0.9 },
      { line: "G", at: 0.1 },
    ]),
  ).toBe("G\n\nx F\n\ny \\includegraphics{figures/p-a-1.png}\n");
});
