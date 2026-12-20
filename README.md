# traceless

An open-source browser agent with zero data retention you can test yourself. It runs on your own machine with a local model.

Early prototype. It makes mistakes, so watch it while it works.

## Run it

You need Node 22 or newer, Chrome, and [Ollama](https://ollama.com). There are no npm dependencies.

```bash
ollama pull qwen3.5:4b
node src/cli.mjs --url https://example.com "What is this page about?"
```

## What it keeps

Nothing, by design:

- Each session is an off-the-record Chrome context in a temporary profile, deleted on exit. If the process is killed, the next launch deletes it.
- The agent writes no logs, traces or screenshots.
- Chrome is driven over a private pipe, so no debugging port is open to other programs.
- Model servers that are not on this machine are refused unless you pass `--allow-remote`.
- Password, card and one-time-code fields are never read or filled.
- The model is unloaded on exit, which drops its cache of page text.

## The leak test

`npm run audit` plants random strings in a session, runs the model on them, then searches the Chrome profile (before it is deleted), temp folders, Ollama logs and Chrome's own folders. The same session in a normal Chrome profile is the control. If the control does not leak all six, the test fails, because it would prove nothing.

Latest result, macOS:

| Planted in | Normal profile | traceless |
|---|---|---|
| page address | found on disk | not found |
| page text | found on disk | not found |
| cookie | found on disk | not found |
| local storage | found on disk | not found |
| IndexedDB | found on disk | not found |
| typed text | found on disk | not found |

### Test another agent

It works on any agent you can start from a command. `{url}` and `{goal}` are filled in for you:

```bash
node src/audit.mjs --scan ~/.my-agent -- my-agent --url {url} {goal}
```

The answer is `CLEAN`, `LEAK` with the files, or `INCOMPLETE` if the agent did not get far enough to test everything. Use `--scan` for the folder where the agent keeps its data. Folders that were searched are listed, and nothing outside them is covered. Quit the agent's browser before the command ends, since some data is only written on exit.

### What it cannot show

- It looks for plain text. Compressed or encrypted copies would be missed.
- For other agents, files deleted before the command ends are not seen.
- It does not inspect swap. The operating system can page memory to disk.
- Websites you visit, and any remote model server you allow, keep whatever they keep.

## How it works

1. The page becomes a short list of its visible controls and text. No screenshot is needed.
2. That list becomes a JSON schema, so the model can only name controls that exist and actions they accept.
3. The model replies with several actions. Each one runs as soon as it arrives, while the rest is still being written.
4. Before each action, the control must still be there, unchanged and uncovered. Otherwise the plan is dropped and the page is read again.

Clicks such as Pay, Send or Delete, form submits with Enter, and leaving the site ask you first. This matches words in button labels, so it can miss some. Numbers in an answer must have appeared on a visited page or in your goal.

## Benchmark

`npm run bench`. Ten small local test pages, `qwen3.5:4b` on Ollama, Apple M4 with 16 GB. All three loops use the same model, and all have their output constrained.

| Loop | Solved | Held-out solved | Median time | Median first action |
|---|---|---|---|---|
| traceless | 21/30 | 3/6 | 10.2 s | 3.6 s |
| traceless, one action per turn | 15/30 | 3/6 | 11.0 s | 3.7 s |
| Screenshot loop | 2/10 | 0/2 | 41.7 s | 11.5 s |

- The first two ran three times per task, the screenshot loop once. Runs stop at 60 s or 10 turns, and times include failed runs.
- Eight tasks were used while tuning traceless. Two were held out: it solves one and fails the other.
- The screenshot loop is a simple one written for this comparison, and was not tuned.
- The gain in speed comes from skipping screenshots. Sending several actions at once mostly improves accuracy.
- This is not a comparison with OpenAI Skydive, and these pages are far simpler than real sites.

## Change it

Use any Ollama model with `--model`. `--api openai --server URL` is meant for OpenAI-compatible servers such as vLLM, but is untested so far. The prompt and action schema are at the top of `src/agent.mjs`.

## Not done yet

Voice, live video, iframes, file uploads, Windows and Linux testing.

## License

Apache-2.0. Independent project, not affiliated with OpenAI.
