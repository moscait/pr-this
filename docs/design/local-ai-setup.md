# Setting up local AI — Design

Started Dec 8, 2026. A guided way to go from "no local model" to "explanations generated on this machine" without
leaving VS Code.

## Status

| Milestone | Status | Notes |
| --- | --- | --- |
| Design (this page) | Done | Decisions below |
| Step 1: recommended models | Not started | Evaluated against the pseudocode bar |
| Step 2: detect, pull with progress, configure, check | Not started | Covers anyone with Ollama installed |
| Step 3: install Ollama, with consent | Not started | macOS, Windows, Linux |
| Step 4: walkthrough | Not started | VS Code Walkthroughs contribution |

## Problem

Ollama is the default provider (`prThis.provider`), so a new user's first explanation goes to `localhost:11434`. Without
Ollama the result is an error: "Couldn't reach Ollama at http://localhost:11434. Is it running?" With Ollama but no
model it is "No Ollama models installed. Try `ollama pull qwen2.5-coder:7b`, then retry." Both are correct and neither
helps someone who has never run a local model: they have to find Ollama, install it, learn its CLI, choose a model
that fits their machine and come back. Many give up or pick a cloud provider, sending code off the machine they would
rather have kept it on.

## Options considered

- **A model inside the extension, compiled to WASM.** One VSIX for every platform, but the extension host is Node: no
  WebGPU, so inference runs on the CPU, and a 10k-token diff takes minutes to read. 32-bit WASM also caps memory at
  4 GB, which keeps models to about 3–4B parameters, below the quality the pseudocode bar asks for.
- **WASM with WebGPU in a hidden webview.** GPU speed, but the browser's memory limits still cap model size, webview
  lifecycle and GPU availability vary, it doesn't work in remote sessions, and the CLI and CI get nothing.
- **llama.cpp in-process (node-llama-cpp).** Same models and quality as Ollama, but native binaries mean a VSIX per
  platform, and a 5–8 GB model loaded into VS Code's process.
- **llama.cpp's `llama-server`, downloaded on first use.** One VSIX and GPU speed; it speaks the OpenAI-compatible API
  PR This already uses. But PR This then owns a binary download table, checksums, release pinning and antivirus
  false positives.
- **Guide the user through Ollama (chosen).** Ollama already handles each platform's installer, GPU support, model
  storage and updates. PR This does the parts that are hard for a newcomer (finding it, choosing a model, pulling it,
  configuring the provider) and ships no binaries. The model is shared with the user's other tools rather than loaded
  twice.

## Design

A command, **PR This: Set Up Local AI** (`prThis.setUpLocalAi`), runs these stages in order, skipping any that are
already done:

```text
detect ──► install (consent) ──► start ──► choose model ──► pull (progress) ──► configure ──► check
```

1. **Detect.**
   - Ask Ollama (`localhost:11434/api/tags`) and LM Studio (`localhost:1234/v1/models`).
   - A server that answers with chat models: offer to use it and go to **configure**.
   - Ollama answers with no chat models: go to **choose model**.
   - Nothing answers: look for an installed but stopped Ollama, and offer **Start Ollama**:
     - macOS: `Ollama.app` in `/Applications` or `~/Applications`
     - Windows: `%LOCALAPPDATA%\Programs\Ollama`
     - any platform: `ollama` on `PATH`
   - Not installed: go to **install**.
2. **Install, with consent.** A modal shows the command for this platform. **Install** runs it in a visible integrated
   terminal, so the user sees exactly what runs. **Download page** opens Ollama's download page instead.
   - macOS: Homebrew if present, otherwise the download page.
   - Windows: `winget install Ollama.Ollama` if winget is present, otherwise the download page.
   - Linux: Ollama's official install script, shown in full before it runs.

   PR This then polls `/api/tags` until Ollama answers, with **Cancel**. The exact commands are checked against
   Ollama's current instructions when step 3 is built.
3. **Start.**
   - macOS: `open -a Ollama`.
   - Windows: the Ollama app.
   - Linux: tell the user to run `systemctl start ollama` (needs their password) or `ollama serve`, and offer to run
     `ollama serve` in a terminal.

   Then poll until it answers.
4. **Choose a model.** One recommendation for this machine, plus one alternative, both from a short list kept in
   code (step 1). Each shows:
   - its download size
   - free disk space (`fs.statfs`), with a warning if the download won't fit

   The choice depends on total memory (`os.totalmem()`) and, on macOS, whether the Mac is Apple Silicon:

   | Memory | Recommendation |
   | --- | --- |
   | under 16 GB | a small model (about 4B), with a note that explanations are simpler |
   | 16 GB | about 8B |
   | 32 GB or more | about 12B or larger |

   Models already pulled are listed too, so a user can keep what they have.
5. **Pull.** `POST /api/pull` with `stream: true`, shown with `vscode.window.withProgress`.
   - The bar reports bytes done and total, and **Cancel** aborts the request.
   - A failed pull says why: disk full, network, or a model name Ollama doesn't know.
6. **Configure.** Sets `prThis.provider` to `ollama` and `prThis.model` to the chosen model, in user settings. The
   context window needs nothing: `num_ctx` is already sized from the prompt.
7. **Check.** Explains a tiny built-in diff and shows the result: "Done: explanations are generated on this machine
   with *model*." If the check fails, the error from the provider is shown with **Try again**.

### Where it is offered

- **From the two errors above**, when the provider is Ollama at the default address: a **Set Up Local AI** button
  next to the error. This is where nearly every new user without Ollama arrives.
- **In Configure AI provider**: a first entry, "Set up local AI (guided)", above the provider list.
- **As a walkthrough** (step 4) under *Get Started*, for people browsing the extension's page.

No unprompted nag: nothing appears until the user asks for an explanation or opens the command.

### Remote sessions

In Remote-SSH, WSL, dev containers and Codespaces, the extension host runs on the remote machine, so `localhost`
means the remote. Detection says so (`vscode.env.remoteName`) and offers two choices:

- set up Ollama on the remote, the same flow, run there
- point the base URL at a server the remote can reach

It never claims that nothing is installed.

### Not in scope

- **The CLI and CI.** They are headless: their error for an unreachable or empty Ollama names the install page and an
  `ollama pull` command, as now.
- **LM Studio installs.** It is detected and used if present, but the guided install targets Ollama, which can be
  scripted end to end (installers via winget and Homebrew, and an API for pulling models).
- **A model shipped with the extension.** See *Options considered*. If guided setup proves not to be enough, the
  `llama-server` option is the next one to try.

## Decisions

- **Ollama is the one install path.** It has installers for all three platforms, an HTTP API for pulling models with
  progress, and is already the default provider.
- **Installing always asks first and runs in a visible terminal.** PR This never installs software silently.
- **Two models offered, not a catalog.** Each has been checked against the pseudocode bar. Users who want another
  model use Configure AI provider as today.
- **Settings are written to user settings only**, like Configure AI provider, so a workspace can't change them.

## Steps

1. **Recommended models.** Run real PRs from this repository and a LogicDistillery-heavy one through candidate models
   at each memory tier. Keep the best one or two per tier that meet the pseudocode bar. Record the list and the
   results here. `pickBestLocalModel` keeps preferring the same families, so the auto-detected and recommended models
   agree.
2. **Detect, pull, configure, check.** The command, the error buttons and the Configure AI provider entry, for users
   whose Ollama is installed (running or not). Unit tests for detection, model choice by memory, and parsing pull
   progress.
3. **Install.** Per-platform install commands, the consent modal and polling. Checked by hand on a clean macOS,
   Windows and Linux machine.
4. **Walkthrough.** A `walkthroughs` contribution with the same stages as steps, each completed when it is detected
   as done.

## Open questions

- Whether to recommend an Apple Silicon MLX model where Ollama offers one, for speed, or stay with one GGUF list for
  every platform.
- Whether the check in stage 7 should also pre-warm the model (`keep_alive`) so the first real explanation doesn't wait
  for it to load.
