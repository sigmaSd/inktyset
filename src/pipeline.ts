// What the model is asked, how its answer is cleaned, and the LaTeX around a page for the preview.
// (Ported from the first, Python version, when the app was still called hand2tex.)

import { arabicInLatin, isArabicLang, markScripts } from "./scripts.ts";

/** PROMPT's rule for drawings, when the model can't cut them out of the page. */
const FIGURE_TEXT_RULE = String.raw`- Diagrams/figures: write \textbf{[FIGURE: short description]}.`;

// Math first (docs/scope.md): the math rules lead; other handwriting (prose, notes, lists, tables) is read too.
export const PROMPT = String.raw`Transcribe this handwritten page into LaTeX body content. It is usually mathematics, but it may also be prose, notes, lists or tables.
Rules:
- Transcribe exactly what is written. Do NOT fix, complete, simplify or add steps, even if the math looks wrong. Do not correct spelling either.
- If the page mixes languages or scripts (for example French with Arabic words), keep every word in its own language and script. Never translate anything.
- Ordinary text stays plain text: no $...$ around words. Use $...$ only for mathematics.
- Lists: itemize or enumerate. Tables: tabular.
- Use \begin{theorem}, \begin{lemma}, \begin{proposition}, \begin{corollary}, \begin{definition}, \begin{remark}, \begin{example}, \begin{proof} where the page clearly uses them.
- Use \section*/\subsection* for headings, align* for multi-line computations, $...$ for inline math.
- If a symbol or word is illegible, write \textbf{[??]} in its place. Never guess silently.
- Crossed-out text: omit it.
${FIGURE_TEXT_RULE}
- Output ONLY the LaTeX body. No preamble, no \documentclass, no \begin{document}, no markdown fences, no comments to me.`;

/** The rule for drawings when the model has the figure tool (src/model.ts FIGURE_TOOL). */
const FIGURE_TOOL_RULE =
  "- Drawings (figures, diagrams, graphs, sketches): before you write anything, call the figure tool once for " +
  "each drawing on the page; each is then placed in the page where it is. Don't describe a drawing or draw it " +
  "again.";

/** Instructions for a model that cuts drawings out of the page: its rule in place of PROMPT's, or added. */
export function withFigureTool(prompt: string): string {
  return prompt.includes(FIGURE_TEXT_RULE)
    ? prompt.replace(FIGURE_TEXT_RULE, FIGURE_TOOL_RULE)
    : `${prompt.trimEnd()}\n${FIGURE_TOOL_RULE}`;
}

/** Where a page's drawings are kept, in its session's folder; its text names them from there. */
export const FIGURES = "figures";

/**
 * A drawing cut out of the page, as its LaTeX places it: centred, as wide on the page as it was on the paper
 * (`width`, a fraction of the line). One line, for the model to copy.
 */
export function figureLatex(name: string, width: number): string {
  const w = Math.min(1, Math.max(0.2, Math.round(width * 100) / 100));
  return `\\begin{center}\\includegraphics[width=${w}\\linewidth]{${FIGURES}/${name}.jpg}\\end{center}`;
}

/**
 * A page's text with the drawings cut out of it placed (`line`: figureLatex's; `at`: where the drawing's middle is
 * down the page, 0–1): each \\includegraphics the model wrote of its own (a file that isn't one of ours) is the
 * next drawing, in order; the drawings left go between the paragraphs at their height on the page (the text is
 * written top to bottom), above the paragraphs that start further down than they are.
 */
export function placeFigures(text: string, figures: { line: string; at: number }[]): string {
  const left = [...figures];
  let out = text.replace(/\\includegraphics(?:\[[^\]]*\])?\{([^}]*)\}/g, (whole, file: string) =>
    file.startsWith(`${FIGURES}/`) || !left.length ? whole : left.shift()!.line,
  );
  if (!left.length) return out;
  const blocks = out.trim().split(/\n\s*\n/);
  const at = (i: number) => i / blocks.length; // where block i starts, down the page
  const before = blocks.map(() => [] as string[]);
  const after: string[] = [];
  for (const f of [...left].sort((a, b) => a.at - b.at)) {
    const i = blocks.findIndex((_, k) => at(k) >= f.at - 0.5 / blocks.length);
    (i < 0 ? after : before[i]).push(f.line);
  }
  out = blocks
    .flatMap((b, i) => [...before[i], b])
    .concat(after)
    .join("\n\n");
  return out + "\n";
}

/** The drawings a page's text uses (LaTeX or Typst): their file names in FIGURES. */
export function figureFiles(body: string): string[] {
  return [...new Set([...body.matchAll(/\bfigures\/([A-Za-z0-9_-]+\.(?:jpg|png))/g)].map((m) => m[1]))];
}

/** What pages are written in: LaTeX, or Typst (src/typst.ts). */
export type Format = "latex" | "typst";

/** The languages offered by name; any other name only changes what the model is told. */
export const LANGS: Record<string, { name: string; polyglossia: string; babel?: string }> = {
  english: { name: "English", polyglossia: "english" },
  french: { name: "French", polyglossia: "french", babel: "french" },
  arabic: { name: "Arabic", polyglossia: "arabic" },
  german: { name: "German", polyglossia: "german" },
  spanish: { name: "Spanish", polyglossia: "spanish" },
  italian: { name: "Italian", polyglossia: "italian" },
  portuguese: { name: "Portuguese", polyglossia: "portuguese" },
  turkish: { name: "Turkish", polyglossia: "turkish" },
};

/** Arabic fonts XeTeX can use, best first (Amiri ships with TeX Live and Tectonic; variable fonts crash it). */
const ARABIC_FONTS = ["Amiri", "Amiri-Regular.ttf", "PakType Naskh Basic", "Droid Arabic Kufi", "Vazirmatn"];

export function langInfo(lang: string) {
  const key = (lang || "english").trim().toLowerCase();
  return LANGS[key] ?? { name: lang.trim(), polyglossia: "" };
}

export function langPrompt(lang: string): string {
  const { name } = langInfo(lang);
  if (name === "English") return "";
  return (
    `\n- The prose is in ${name}: keep it in ${name} exactly as written (same script, accents and spelling). ` +
    "Do not translate it."
  );
}

/** pdfTeX (pdflatex) or XeTeX (xelatex, Tectonic): they need different font and language setups. */
export type Family = "pdftex" | "xetex";

/** pdflatex is kept where it works (English, French: what most theses use); the rest needs XeTeX. */
export function familyFor(lang: string, mixed = false): Family {
  const key = (lang || "english").trim().toLowerCase();
  if (mixed) return "xetex"; // Arabic words in the page: pdflatex can't set them (src/scripts.ts)
  return key === "english" || key === "french" || !LANGS[key] ? "pdftex" : "xetex";
}

// Every package before the language setup: right-to-left languages load bidi, which must come last
// (it fails after amsmath's "\leqno" and after the color package otherwise).
const PACKAGES = String.raw`\usepackage{amsmath,amssymb,amsthm,mathtools}
\usepackage{graphicx}
\usepackage[margin=2.5cm]{geometry}
\usepackage{xcolor}
\IfFileExists{tikz-cd.sty}{\usepackage{tikz-cd}}{}
\IfFileExists{enumitem.sty}{\usepackage{enumitem}}{}
`;

/** Theorem-like headings in the writing language (both formats); other languages: English. */
export const THEOREM_NAMES: Record<string, Record<string, string>> = {
  english: {
    theorem: "Theorem",
    lemma: "Lemma",
    proposition: "Proposition",
    corollary: "Corollary",
    definition: "Definition",
    example: "Example",
    remark: "Remark",
    proof: "Proof",
  },
  french: {
    theorem: "Théorème",
    lemma: "Lemme",
    proposition: "Proposition",
    corollary: "Corollaire",
    definition: "Définition",
    example: "Exemple",
    remark: "Remarque",
    proof: "Démonstration",
  },
  german: {
    theorem: "Satz",
    lemma: "Lemma",
    proposition: "Proposition",
    corollary: "Korollar",
    definition: "Definition",
    example: "Beispiel",
    remark: "Bemerkung",
    proof: "Beweis",
  },
  spanish: {
    theorem: "Teorema",
    lemma: "Lema",
    proposition: "Proposición",
    corollary: "Corolario",
    definition: "Definición",
    example: "Ejemplo",
    remark: "Observación",
    proof: "Demostración",
  },
  italian: {
    theorem: "Teorema",
    lemma: "Lemma",
    proposition: "Proposizione",
    corollary: "Corollario",
    definition: "Definizione",
    example: "Esempio",
    remark: "Osservazione",
    proof: "Dimostrazione",
  },
  portuguese: {
    theorem: "Teorema",
    lemma: "Lema",
    proposition: "Proposição",
    corollary: "Corolário",
    definition: "Definição",
    example: "Exemplo",
    remark: "Observação",
    proof: "Demonstração",
  },
  turkish: {
    theorem: "Teorem",
    lemma: "Önsav",
    proposition: "Önerme",
    corollary: "Sonuç",
    definition: "Tanım",
    example: "Örnek",
    remark: "Not",
    proof: "İspat",
  },
  arabic: {
    theorem: "مبرهنة",
    lemma: "توطئة",
    proposition: "قضية",
    corollary: "نتيجة",
    definition: "تعريف",
    example: "مثال",
    remark: "ملاحظة",
    proof: "برهان",
  },
};

export const theoremNames = (lang: string) =>
  THEOREM_NAMES[(lang || "english").trim().toLowerCase()] ?? THEOREM_NAMES.english;

/**
 * Numbered straight through (Theorem 1, Lemma 2…), one counter for all: the model writes headings as
 * \section*, so numbering within sections gave "Lemma 0.1". \proofname is set at \begin{document}, after
 * babel/polyglossia set theirs.
 */
function definitions(lang: string): string {
  const n = theoremNames(lang);
  return String.raw`\newtheorem{theorem}{${n.theorem}}
\newtheorem{lemma}[theorem]{${n.lemma}}
\newtheorem{proposition}[theorem]{${n.proposition}}
\newtheorem{corollary}[theorem]{${n.corollary}}
\theoremstyle{definition}
\newtheorem{definition}[theorem]{${n.definition}}
\newtheorem{example}[theorem]{${n.example}}
\theoremstyle{remark}
\newtheorem{remark}[theorem]{${n.remark}}
\AtBeginDocument{\renewcommand{\proofname}{${n.proof}}}
% common shortcuts models like to use
\providecommand{\R}{\mathbb{R}}\providecommand{\N}{\mathbb{N}}
\providecommand{\Z}{\mathbb{Z}}\providecommand{\Q}{\mathbb{Q}}
\providecommand{\C}{\mathbb{C}}
`;
}

/** `mixed`: the page's main language is written in Latin letters but it has Arabic words (src/scripts.ts). */
export function preamble(lang: string, family: Family, mixed = false): string {
  const info = langInfo(lang);
  let setup: string;
  if (family === "pdftex") {
    setup = "\\usepackage[utf8]{inputenc}\n\\usepackage[T1]{fontenc}\n\\usepackage{lmodern}\n" + PACKAGES;
    if (info.babel) setup += `\\usepackage[${info.babel}]{babel}\n`;
  } else {
    setup = "\\usepackage{fontspec}\n" + PACKAGES;
    const main = info.polyglossia || "english";
    if (main !== "english" || mixed) {
      const others = new Set(["english", ...(mixed ? ["arabic"] : [])]);
      others.delete(main);
      setup += `\\usepackage{polyglossia}\n\\setmainlanguage{${main}}\n`;
      for (const o of others) setup += `\\setotherlanguage{${o}}\n`;
      if (main === "arabic" || mixed) {
        setup +=
          ARABIC_FONTS.map(
            (f) => `\\IfFontExistsTF{${f}}{\\newfontfamily\\arabicfont[Script=Arabic]{${f}}}{`,
          ).join("") +
          "}".repeat(ARABIC_FONTS.length) +
          "\n";
      }
    }
  }
  return `\\documentclass[11pt,a4paper]{article}\n${setup}${definitions(lang)}`;
}

/** The model's answer → the page's LaTeX body. */
export function cleanLatex(t: string): string {
  t = t.replace(/<think>[\s\S]*?<\/think>/g, "");
  t = t.replace(/^\s*```(?:latex|tex)?\s*\n/, "").replace(/\n\s*```\s*$/, "");
  // if the model wrote a whole document anyway, keep only the body
  const m = /\\begin\{document\}([\s\S]*?)(\\end\{document\}|$)/.exec(t);
  if (m) t = m[1];
  t = t.replace(/^\s*\\documentclass.*$|^\s*\\usepackage.*$/gm, "");
  return t.trim() + "\n";
}

/** One page, alone: no page number, since its preview is cropped to the content. */
export function pageDocument(body: string, lang: string, family: Family): string {
  const mixed = arabicInLatin(body, lang);
  const text = mixed || isArabicLang(lang) ? markScripts(body, isArabicLang(lang)) : body;
  return `${preamble(lang, family, mixed)}\\pagestyle{empty}\n\\begin{document}\n${text}\n\\end{document}\n`;
}

/** Every finished page in one file, each on its own page. */
export function fullDocument(bodies: string[], lang: string): string {
  const mixed = bodies.some((b) => arabicInLatin(b, lang));
  const mark = (b: string) => (mixed || isArabicLang(lang) ? markScripts(b, isArabicLang(lang)) : b);
  const pages = bodies.map((b, i) => `% ---- page ${i + 1}\n${mark(b.trim())}\n`).join("\\clearpage\n");
  return `${preamble(lang, familyFor(lang, mixed), mixed)}\\begin{document}\n\n${pages}\n\\end{document}\n`;
}

/** What "Copy all LaTeX" copies: the bodies only, to paste into your own document. */
export function allBodies(bodies: string[]): string {
  return bodies.map((b, i) => `% ---- page ${i + 1}\n${b.trim()}\n`).join("\n");
}
