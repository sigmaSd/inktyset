<p align="center"><img src="app/icon.svg" width="96" alt=""></p>

# Inktyset

**Handwritten pages in, a typeset document you can trust out.** Math first; other handwriting (prose, lecture
notes, lists, tables) works too. Everything runs on your own computer.

Add photos, scans or PDFs of your notes. Inktyset reads each page with a local vision model, compiles it, and
shows the scan next to the LaTeX and the rendered page, so you can proofread page by page, then copy the
LaTeX (or Typst) into your thesis or save one file. Nothing you add leaves your computer.

**[Download](https://sigmasd.github.io/inktyset/)** · Linux, Windows, macOS

![The page list: each page's scan, its LaTeX in a highlighting editor, and the compiled preview](docs/screenshots/list-dark.png)

## Why not just paste a photo into a chat?

A chat model reads one photo. Inktyset is built for the whole stack of pages:

- **Batch and private:** hundreds of pages read in order, overnight if needed, on your machine.
- **Proven to compile:** every page is compiled and shown rendered, not just text that looks right.
- **Proofreading as a workflow:** the Compare view puts the scan and the rendered page side by side (one
  above the other for a single formula) with linked zoom and scrolling, the editor beside them; `[??]` marks
  what the model couldn't read; a "checked" mark per page tracks your progress.
- **Faithful:** the model is told never to fix your math or complete steps. Chat models happily "correct" it.

![The Compare view: the handwritten formula above, its compiled LaTeX below, the editor on the right](docs/screenshots/compare-formula-dark.png)

## Which model reads your handwriting best?

**Compare models** finds out on your own pages. Several models read the session's pages side by side, and each
reading is scored against the pages you have already checked. *Use this model* makes the winner read your next
pages.

- **Scored on what it says:** how much of the math and text differs from your checked text, read by a math
  parser ([KaTeX](https://katex.org)) so that layout doesn't count (`\[` or `$$`, line breaks, `\left(`);
  how many of your formulas it got exactly right; whether it compiles. The diff marks just what the score
  counts, or every difference, layout too.
- **Every variation:** any model (the built-in one, a `.gguf` llama.cpp runs, a model server on your network,
  a llamatop run),
  with thinking or without, with its own instructions, or shown some of your checked pages first to see how
  you write.
- **Timed, and watched:** each reading's time, its prompt's time and speed, its writing speed, its tokens in
  and out. Open a reading while it is made to watch the model think and write.
- **Tuned for your card:** a column can be a [llamatop](https://github.com/sigmaSd/llamatop) run: llama.cpp started with the options you set
  up for that model (context, batches, cache, what stays in the computer's memory, the llama.cpp build), with a
  preview of where the model will go before it loads.
- **Fair:** only checked pages count, and the model your checked text started from is flagged, since it starts
  closer.

![Compare models: five models' readings of a handwritten page side by side, each scored against the checked text](docs/screenshots/compare-models-dark.png)

![One reading opened: the page, its preview, and its LaTeX with the differences from the checked text marked](docs/screenshots/compare-models-reading-dark.png)

<sub>The page is from the [English Handwritten Math Notes Dataset](https://huggingface.co/datasets/HumynLabs/English-Handwritten-Math-Notes-Dataset)
by HumynLabs (CC BY 4.0). The readings are the [benchmark](bench/README.md)'s.</sub>

## Features

- **Pages in:** drag in photos or PDFs; scan with a scanner (Linux, macOS); or send photos from your phone
  with [Folder Camera](https://github.com/sigmaSd/folder-camera) (optional, off by default).
- **A real LaTeX editor:** highlighting, matching brackets, search, and completion of commands and
  environments (`\fr` → `\frac{}{}`, `\begin{align*}` … `\end{align*}`).
- **Languages:** English by default; French, Arabic (right to left), German, Spanish, Italian, Portuguese,
  Turkish, or any other language for the prose. The math is unaffected and nothing is translated.
  Pages that mix scripts work too, French or English with Arabic words or the other way round: each word
  stays in its own language and direction.
- **Every reading kept:** reading a page again makes a new version; your corrections stay in the old one.
  Compare two versions side by side (both previews, and the words that differ), and keep the one you prefer.
- **Drawings kept as drawn** (Settings → Reading instructions, off by default): the model finds each figure,
  diagram or graph on the page, and it goes into the text as a picture cut from the photo, as it is, as wide
  as on the paper, at its place on the page (LaTeX `\includegraphics`, Typst `image`). Saving
  one file puts the drawings in a `figures` folder beside it. The model must take tools: the built-in one does.
  In Compare models, *Let it cut out drawings* tries it on a column.
- **Your instructions:** tell the model about your handwriting or notation ("I write ℝ as \\R"), or edit
  all of its instructions. *Try on some pages* reads a few pages again with them, as versions to compare.
- **Any model, on your machines:** the built-in Qwen3.5 9B, any vision model llama.cpp runs (a `.gguf` and
  its `mmproj`), a model server on your computer or local network (Ollama, LM Studio, llama-server,
  vLLM), or a run of [llamatop](https://github.com/sigmaSd/llamatop), which starts llama.cpp with the options you tuned for that model. Never a
  cloud service: Inktyset refuses addresses outside your own network.
- **Stop when you like:** Stop on a page (or Stop all) and it waits, unread, until you ask; a page being
  read again goes back to the text it had.
- **Fix a picture:** turn it, straighten it or crop it (Edit picture on the page), from the file as it was
  added, so it can always be changed back. A page already read can be read again with it, as a new version.
- **Ask about a page:** in the Compare view, ask the model about the page (C): what a symbol is, why the
  preview looks wrong, or to write something another way. It sees the scan and the text; pick a part of either
  to point at something, or send the preview. A rewrite is shown against the text, and Apply makes it a new
  version. Chats are kept with the pages; a question goes before the next page is read, or at once with
  *Answer now*. Local like the rest.
- **Sessions:** one per course, homework or chapter, each with its own pages, writing language and format.
  Switch from the sidebar (Ctrl+B hides it): the model stays loaded, and a page being read finishes in its own
  session while you proofread another. Each new session is a folder in `sessions/` inside the pages folder; a
  deleted one goes to the system's trash.
- **Your pages where you want them:** in Documents/Inktyset, or any folder you choose in Settings (a private
  one, another drive). Switch between folders whenever you like; each keeps its own pages, and Inktyset keeps
  no list of them. `inktyset --folder=<path>` opens a folder for that run only: a launcher of its own for a
  private folder, say. Add `--class=<name>` and its window gets that launcher's icon in the dock
  (`<name>.desktop`, on Linux).
- **The app in your language:** English, French or Arabic (right to left), following your computer's language
  or chosen in Settings. Other languages are welcome ([translating](docs/translating.md)).
- **LaTeX or Typst:** choose the output in the header. Pages are converted to [Typst](https://typst.app)
  from the model's LaTeX, instantly, and switch back just as fast. The preview uses the LaTeX or Typst
  installed on your computer when it works, otherwise a built-in one
  ([Tectonic](https://tectonic-typesetting.github.io), Typst) downloaded once.
  ([docs/scope.md](docs/scope.md) says what Inktyset is, and isn't, for.)

## Requirements

- About **8 GB of free memory** for the model.
- A **graphics chip** with Vulkan (Linux, Windows) or Apple Silicon (Metal) for speed: a page then takes a
  minute or two. Without one, the processor reads it, much more slowly. Inktyset checks your computer and
  tells you what to expect.
- On first start Inktyset downloads the engine ([llama.cpp](https://github.com/ggml-org/llama.cpp), about
  36 MB) and the model ([Qwen3.5 9B](https://huggingface.co/unsloth/Qwen3.5-9B-GGUF), 6.6 GB). Downloads
  resume after an interruption and are checked before use. Already have the model files? Point Inktyset to
  them.

### Faster on AMD cards: llamatop with a ROCm build (Linux)

On an AMD graphics card, llama.cpp's ROCm build can be faster than the Vulkan engine Inktyset downloads,
above all with a model larger than the card's memory. On a 16 GB RX 7600 XT with Qwen4 35B, a page took
about 12–13 s with ROCm, against about 23 s with the built-in Vulkan engine. Inktyset doesn't download it: it's
about 1.4 GB, and it needs ROCm installed on your system. To use it:

1. Install ROCm from your distribution. On Fedora: `sudo dnf install rocm-hip hipblas rocblas`. On other
   systems, see [AMD's instructions](https://rocm.docs.amd.com), and check that
   [your card is supported](https://rocm.docs.amd.com/projects/install-on-linux/en/latest/reference/system-requirements.html).
2. Download `llama-<version>-bin-ubuntu-rocm-<rocm version>-x64.tar.gz` from
   [llama.cpp's releases](https://github.com/ggml-org/llama.cpp/releases) and unpack it anywhere.
3. In [llamatop](https://github.com/sigmaSd/llamatop), add that `llama-server` as a build, make a run of your model with it, and tune it there
   (Qwen4 35B on a 16 GB card: an expert cache of 4 GB, batches of 2048, the model file loaded whole).
4. In Inktyset, Settings → Model and engine: **A llamatop run**, and choose it. Inktyset starts the run on
   the first page, and stops it when it closes if it started it.

Without llamatop, **Your own llama-server** in Settings takes that `llama-server` too, started as Inktyset
starts its own (its options aren't yours to set). Either way, download a newer release now and then. The
Flatpak can't use ROCm: its sandbox doesn't see the system's libraries.

The installers are not signed: see the [download page](https://sigmasd.github.io/inktyset/) for how to open
an unsigned app on Windows and macOS.

## Development

Electron, TypeScript and [Vite+](https://viteplus.dev) (`vp`), with pnpm.

```sh
vp install          # dependencies
vp hooks enable     # once: format, lint and type-check at each commit
vp run dev          # build and start, printing a link that opens the window in a normal browser
bin/inktyset        # start from this checkout, rebuilding first if the code changed
vp lint             # lint and type-check
vp test             # tests
vp run dist         # installers for this system, into dist/packages/
```

- `src/`: Inktyset itself (pages, queue, model, LaTeX, downloads, phone, scanner, hardware check) and the
  local server the window talks to.
- `shell/electron/`: the Electron shell (window, menus, updates, the hidden window that renders images and
  PDFs).
- `app/ui/`: the window. `tools/`: screenshots, the website, translations, the reading benchmark
  ([bench/](bench/README.md)). `docs/`: decisions.

`INKTYSET_DATA` and `INKTYSET_USERDATA` move the pages folder and the app's own files, for testing;
`--no-window` starts without opening the window. Releases are built by CI for every `v*` tag.

## Translating

The app and the website speak English, French and Arabic. Adding a language needs no programming: translate
a `.po` file with [Poedit](https://poedit.net) and send it. See [docs/translating.md](docs/translating.md).

## License

GPL-3.0-or-later ([LICENSE](LICENSE)). Inktyset builds on llama.cpp, Qwen, Tectonic, PDF.js, CodeMirror,
Electron and more: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
