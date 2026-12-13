# Providers: Claude, Codex, Gemini, any agent CLI, and falling back when one is capped

midna thinks with one model at a time: the `model` setting, a yagami model ref such as `claude:opus` (the default), `codex`, `codex:<model>` or `antigravity:gemini-4-neon`. The `fallback` setting is an ordered list of models to think with while the main one's provider is at its usage limit. With it, midna keeps working through a Claude cap on Justin's ChatGPT plan (Codex) and goes back to Claude when the limit resets.

This is option B of [providers-plan.md](providers-plan.md), built for 0.12.

## Turning it on

```sh
midna model claude:opus --fallback codex   # think with Claude; Codex while Claude is capped
midna model --fallback none                # no fallback: wait for the reset
midna status                               # the model, its fallbacks, which is thinking now, and any caps
```

`PATCH /v1/settings` takes `{ "model": "claude:fable" }` and `{ "fallback": ["codex"] }`. midna checks each is installed on the host.

## Switching from the apps

Both apps have a model picker: the pop-up button in the Mac app's composer, the model's name in the phone's chat header, and a row in each one's Settings. It lists every installed brain's models and the two Claude accounts ([accounts.md](accounts.md)), marks what is set, and says when a stand-in is thinking because the set one is out of usage. A choice is the host's setting, so every device shows it, and it holds from the next turn.

The list is built the same way in both apps (`packages/protocol/src/models.ts`) from `/v1/status`, `/v1/brains` and, from 0.13.7, `GET /v1/brains/:id/models`: the brain's own list, asked through yagami with no tokens spent and kept for ten minutes (Claude's is per account: `?account=personal`). Each entry carries the brain's own name for the model and the id an alias stands for ("fable" is `claude-fable-5-1` in Claude Code today, while Fable 5.2 is listed under its full id), and nothing in the apps names a model itself: Claude's group leads with the start of Claude Code's list, its current models. A host without that route offers only what it names itself (the model set, the fallbacks, each other brain's default) by id, and says it can't list the rest. The Mac app's Settings also has the fallback list and a field for a model the menu doesn't list.

## What happens at a cap

- **Detecting it.** Claude Code reports a usage limit as a rate-limit event or a `rate_limit` error with the time it resets. A Codex turn on a used-up plan fails with yagami's `UsageLimitError` (code `usage_limit`), which carries the reset time Codex reports. midna keeps each capped provider and its reset time in its state (`brainCaps`). It survives a restart. When a provider gives no reset time, midna holds it for 15 minutes and tries again.
- **With a fallback.** The turn that hit the cap runs again at once on the first fallback whose provider isn't capped. It starts a fresh session with the conversation's recent messages, memory and the state note. It is told which of midna's tools the cut-off turn had already used, so it checks before doing any of them twice. The user gets one notice per cap, for example "Claude's usage limit on the work account is reached until 4:00 pm; I'm thinking with codex till then." Claude's caps are kept per account (`claude@work`, `claude@personal`); see [accounts.md](accounts.md).
- **Back at the reset.** Once the reset time passes, the main model thinks again. The next turn of each conversation starts a fresh Claude session, because a session saved under another model is never resumed.
- **With every model capped**, or no fallback:
  - A chat gets a reply saying when midna will answer, and midna answers a minute after the first reset.
  - Wakeups wait until then instead of failing, so nothing scheduled is lost.
  - The brain check doesn't spend what's left of a limit.
- **Background jobs.** A `job_start` with a prompt runs `codex exec` while midna thinks with Codex, `agy -p` while it thinks with Antigravity, and `claude -p` otherwise. A job that names a model whose provider is capped runs on the model thinking now.
- **Long tool calls.** Under Codex, midna's tools get 15 minutes per call, as under Claude, not Codex's 60-second default. A `device_shell` that waits for the user's yes would otherwise time out.
- **Spend.** A ChatGPT plan has no price per turn. Codex turns count as turns with no price (`SpendDay.unpriced`), and `midna status` says how many of today's had none.

## Gemini (Google AI Ultra) through Antigravity

**Gemini 4 Neon** is the model Justin calls "Gemini neon": Google's Gemini 4 model between Hydrogen (fast) and Carbon (the strongest, Ultra only), on the Google AI Pro and Ultra plans since November 18, 2026. Its home for an agent is **Google Antigravity's CLI, `agy`**, signed in with the Google account that has the plan. yagami knows it as the `antigravity` provider (ACP, `agy acp`), so in midna it is:

```sh
midna model antigravity:gemini-4-neon                       # think with Gemini 4 Neon
midna model antigravity:gemini-4-carbon                     # Carbon (Ultra)
midna model claude:opus --fallback antigravity:gemini-4-neon # Claude, and Gemini while Claude is capped
```

`antigravity` alone runs Antigravity's own default, which is Neon today. The apps' model pickers list Antigravity's models under "Antigravity", from `agy` itself.

It is a provider like Codex: midna's tools over MCP (HTTP), its system prompt, sessions resumed per conversation, ask and autonomous modes, interrupts and prompt jobs all work. What differs:

- **Agent use only.** Antigravity's terms allow it as an agent (a session or a one-shot task), never as a raw model API. midna only ever runs it as an agent. The brain check (`midna doctor --live`, the apps' brain banner) runs its tiny turn as a one-shot agent task (`yagami.turn`), which every provider takes.
- **Tool calls.** Antigravity calls every MCP tool through one tool of its own, `call_mcp_tool { ServerName, ToolName, Arguments }`, and its permission asks don't name the server. midna reads the server from those arguments, so ask mode lets midna's and kog's tools through, as on Claude. The app's working line shows midna's tool (`goal_save`), not the wrapper. Antigravity also reads each tool's schema file before it first calls the tool; the working line leaves those reads out.
- **A message mid-turn** interrupts the turn, as on Codex: only Claude Code takes a message into the running turn.
- **Prompt jobs** run `agy --output-format text --model <model> --dangerously-skip-permissions -p "<prompt>" > result.md`. `agy` takes the prompt only on its command line, so a prompt over 100 kB is refused (Linux allows 128 KiB in one argument); a long brief goes in a file the prompt points to.
- **Spend.** Antigravity reports no price, so its turns count as unpriced, like Codex's.
- **Usage limits.** Not seen yet. If yagami reports Antigravity's quota as a usage limit, the fallback works as for Codex; if it reports it as a plain failure, the turn fails with the message.

### Setting it up on the Jetson (Justin, about 5 minutes)

As the user midna's service runs as:

1. Install the CLI: `curl -fsSL https://antigravity.google/cli/install.sh | bash`. Check `agy --version` is on the service's PATH (`~/.local/bin` or wherever the installer puts it); `midna doctor` lists the brains it can see.
2. Sign in: run `agy` once and sign in with the Google account that has AI Ultra. The Jetson has no browser: open the link it prints on your phone, or run `agy login` over SSH.
3. Check it: `midna doctor --live antigravity:gemini-4-neon` runs one tiny real turn.
4. Switch: `midna model antigravity:gemini-4-neon`, or pick Gemini 4 Neon under Antigravity in either app.

### Gemini on a headless host: agy's keyring

`agy` keeps its Google sign-in in the Secret Service's "login" collection (go-keyring), and has no file store; `AGY_ADC_AUTH` would bill a Google Cloud project instead of the AI Ultra plan. On the Jetson the desktop's login keyring stays locked with nobody at a screen, so `agy login` fails with "Cannot create an item in a locked collection" (found 2026-12-13).

`scripts/agy-keyring.sh` gets round it without touching the desktop keyring: installed as `~/.local/bin/agy`, it runs a private D-Bus (no service activation) and gnome-keyring for agy alone, with their own folders (`~/.local/share/agy-keyring`, `$XDG_RUNTIME_DIR/agy-keyring`) and a random password kept there (0600), unlocks it, and runs the real `agy` against it. It starts on first use after a boot, so it survives reboots with nobody there; one lock keeps two calls from starting two keyrings. The password file guards the token as well as its permissions do, the same as Codex's `~/.codex/auth.json`. Tested on a Linux desk with a stand-in agy: save, read, three calls at once, and a simulated reboot.

As the user midna runs as, from the midna checkout:

```sh
mkdir -p ~/.local/lib/agy && mv ~/.local/bin/agy ~/.local/lib/agy/agy
install -m 755 scripts/agy-keyring.sh ~/.local/bin/agy
agy login --no-browser                       # sign in with the Google account that has the Ultra plan
agy login --status && midna doctor --live antigravity:gemini-4-neon
```

agy's self-update is off under the wrapper (it would write over it); to update, run the installer with `--dir ~/.local/lib/agy`.

The Gemini CLI (`gemini`, the `gemini` provider) is the other way to Gemini. It also works as a brain through yagami, untried here; a Google AI Ultra sign-in there gets the Gemini CLI's own models. Prompt jobs don't run on it yet.

## Any other agent CLI

The brain is any provider yagami knows (`bun ../yagami/dist/cli.js models` lists those installed and their models): OpenCode, Copilot, Cursor, Grok, Kimi, Qwen and others. midna runs each the same way, through yagami's provider-neutral session, so adding one is installing its CLI on the host, signing in, and `midna model <provider>:<model>`. No new service and no code in midna: the apps list its models from the CLI, `midna doctor --live <ref>` checks it, and ask mode reads its tool calls as above.

What a new provider may need in midna's code, found by trying it with `bun run smoke <provider>:<model>` (one real turn that must save a goal and a memory with midna's tools):

- **Prompt jobs**: one line in `PROMPT_CLI` and its command in `packages/daemon/src/jobs.ts`, when the CLI has a non-interactive mode.
- **How it wraps MCP calls**, if not as Claude, Codex or Antigravity do (`wrappedMcpCall` in `packages/agent/src/brain.ts`).
- **A short name** for the apps' picker (`SHORT` in `packages/protocol/src/models.ts`); without one the group shows yagami's label.

## Setting up Codex on the Jetson (Justin, about 5 minutes)

Do this as the user midna's service runs as (the one whose `systemctl --user` runs `midna.service`):

1. Install the Codex CLI: `bun add -g @openai/codex`. It lands in `~/.bun/bin`, which is already on the service's PATH. No reinstall of midna needed.
2. Sign in with the ChatGPT account. The Jetson has no browser, so use `codex login --device-auth`: it prints a code and a link to open on your phone. Or copy `~/.codex/auth.json` from a machine that is signed in.
3. Check it: `midna doctor --live codex` runs one tiny real turn and should end with `codex answers.`
4. Turn on the fallback: `midna model claude:opus --fallback codex`.

Codex's own web search may need turning on in `~/.codex/config.toml`; check it on the Jetson.

## Releasing it

midna takes yagami from the sibling checkout (`file:../../../yagami`). The release has to be built against yagami `5363b44` or later, which adds `UsageLimitError` and the per-server tool timeout. Without it, a capped Codex turn looks like an ordinary failure and long tool calls time out after 60 seconds.

Gemini through Antigravity (0.13.26) needs yagami `1b64ffb` or later (the `antigravity` preset, `turn()`, agent-only use); a host built against an older yagami doesn't list `antigravity` at all. Since 0.13.26, `bun run build` (and so `make update`) and `bun run check` refuse to go on with a yagami older than 0.18.0 or one without `turn()` and the Antigravity preset (`scripts/yagami-check.ts`), so the running binary stays as it was. `bun install` copies the checkout as it is, built, so on the host update yagami first:

```sh
cd ~/work/yagami && git pull --ff-only && bun install && bun run build
cd ~/work/midna && git pull --ff-only && bun install --force && make update
```

## Not tested yet

- No live Codex turn through midna: Codex isn't signed in where midna runs, and the Mac's Codex wasn't used, so as not to spend Justin's ChatGPT plan.
- No real capped stream from either provider has been seen. The tests feed midna made-up caps. Claude's `resetsAt` is taken to be in seconds; midna also reads milliseconds.
- On Codex, ask mode is stricter than on Claude, because Codex labels shell reads such as `cat` as commands. Pictures the user sends rely on Codex's own image viewer. Neither has been tried.
- The model picker has been driven against a throwaway midna with a stand-in brain (the setting changes and the next turn runs as the new model), not against the Jetson, and the phone's only as a web render.
