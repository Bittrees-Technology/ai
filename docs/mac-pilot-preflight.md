# Inspect before a one-agent CRM pilot

**Do not try this on an older app.** Older launchers can ignore unfamiliar flags and start normal work. The original 298c586 stage predates this option. First independently verify a reviewed candidate's source, signature, package digest and the presence of this gate. Use only its exact executable path in a terminal, never Finder, Launch Services or a running app.

```sh
"/path/to/verified-stage/Bittrees AI.app/Contents/MacOS/BittreesAI" --pilot-preflight
```

Expect **HOLD · No worker started** and process exit. Exit 0 means the checklist printed. Extra arguments alongside the flag or an invalid `--pilot` option exit 64. If the expected output is absent, stop. Do not retry by launching normally.

The gate runs before AppKit creates the app or delegate. It reads only public bundle metadata for the displayed source hint, which can be unavailable and cannot establish provenance. It never opens a profile, vault, queue or service. It cannot inspect current enrollment, detect other processes or pause them. This invocation creates no timers, sync, claim, recovery, model or fallback requests, persistent state or authority. There is no resume button, timeout, stored preference or automatic handoff.

## Owner decision

The owner must separately review and authorize a distinct, confined launch. **Ordinary startup is unsafe for this purpose.** It can sync immediately, recover existing work and start schedules. Before any pilot, require evidence that unrelated queues, retries, schedules, successors, fallback providers and other agents cannot run. Keep legacy data intact. Confirm one enrolled device and agent, current Roles scope and revision, owner CRM consent, an exact workflow and task revision, a bounded local runtime and a single expected note with no status change. Require independent note readback, Workflow completion and a local receipt under the original operation ID. Hold an uncertain write for reconciliation. This inspection provides no pilot admission.

## Local regression and rollback

On a Mac with Swift command-line tools, Python 3, the repository's Node version and existing dependencies, run `python3 -B tests/macos-pilot-preflight.py`. The test typechecks the package's native sources, then interprets the real Swift entry gate with normal startup replaced by an exit trap. The restricted process cannot fork, write, use the network or read the synthetic queue, normal profile or keychain files. Queued and running encrypted rows and three inert sentinels must remain unchanged. A separate disposable copy must transition to held under the real queue constructor. No worker runs.

This is source evidence. Before release, repeat the isolated check with a verified staged executable and a disposable profile, including package metadata and startup side effects. Keep the existing installation and rollback snapshot untouched. To abandon inspection, leave the process exited and set aside the candidate. No profile migration, restore or authorization change is required.
