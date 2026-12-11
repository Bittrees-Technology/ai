# Queue history export and archival

Run from the reviewed checkout with its installed dependencies and Node 24.22.1.
The utility opens the existing queue directly. It does not construct a worker,
change queued/running states, create a storage key or resume a task. It can run
while the app is stopped. SQLite lock waits are limited to five seconds.

```sh
npm run queue:history -- --export-only
npm run queue:history -- --archive 1000 --export '/absolute/path/from/export/manifest.json'
```

The main app uses profile `personal` and the existing queue at
`~/Library/Application Support/Bittrees AI/agent-queue.db`. Role profiles use
`--profile NAME` or `BITTREES_AI_PROFILE`. Their default directory is
`~/Library/Application Support/Bittrees AI/profiles/NAME`. Select an existing
role's actual directory with `--support DIRECTORY` or `BITTREES_AI_SUPPORT` when
it differs. The profile always selects that profile's existing Keychain entry.
This utility does not provision a role, move data or infer authority from a name.

Exports are immutable folders inside `<support>/exports/`, with directories 0700
and files 0600. `ciphertext.json` retains the exact queue ciphertext in base64,
original IDs, source table/position, schema, controls and sequence high-water
values. It includes history and current entries, so terminal evidence is retained
alongside the exact source snapshot. It contains no decrypted task content.
`index.json` contains only the source table, ID, label, state and timestamps.
Labels are private owner-readable metadata. Never publish exports or this index.

`manifest.json` records schema version, source path, profile, application version,
creation time, counts, payload/index SHA-256 and a storage-key-bound authenticator.
Export completion requires reading every file back, authenticating the manifest,
opening every ciphertext under its original purpose, comparing the index and
counts, and confirming that the source snapshot did not change. CLI output is
limited to paths, digests, counts and fixed outcomes.

An archive command must name the verified export explicitly. Repeating the same
manifest and N refers to the same batch, including after a lost response. It
cannot silently archive another N rows. Source schema, controls, sequence or
ciphertext changes invalidate an unconsumed export. Create another export only
after inspecting the new source state.

`agent-queue-history-archive.db` has 0600 permissions. Its records retain original
source IDs, positions and ciphertext. Its `batches` and `manifests` tables contain
Vault-encrypted batch receipts and the cumulative authenticated manifest. The
manifest digest binds every archived ciphertext and batch receipt. The archive
uses synchronous FULL commits and is independently reopened and verified before
the source transaction may delete matching terminal rows. The CLI returns both
the cumulative logical digest and the archive file SHA-256.

A crash after the archive commit can leave a second evidence copy in the source.
Repeating the original command verifies and finishes that batch. A completed batch
returns its original identity without retiring another row. Controls, sequence
high-water values, task IDs and retry budgets are preserved. Queued/running rows
and callbacks protected by the owning queue are excluded.

Idle local callbacks that return no work also retain their terminal queue entry.
They follow the same export/archive policy. Frequent polling can therefore reach
the history cap sooner and will hold until its evidence is exported.

At 10,000 rows in either the current or history table, the owning queue requires
an exact verified export and archives 1,000 oldest eligible terminal rows before
admitting new work. There is no automatic export or authority change. Failure to
verify an export/archive, insufficient terminal rows, unavailable credentials,
conflicting source data or insufficient storage retains the queue hold. Disk
checks reserve 20 GiB plus estimated temporary growth. Reading an export is not
permission to retry a source effect or reset an execution budget.

If the Keychain rejects a command-line process, run the same command as the app
owner and approve its macOS prompt. Preserve the existing key. Never copy it into
an argument, environment variable or replacement credential store. With the
installed app's existing runtime, the equivalent owner command from this checkout
is

```sh
"$HOME/Applications/Bittrees AI.app/Contents/Resources/node" --import tsx scripts/queue-history.ts --export-only --profile personal
```

The installed app bundle is independent of this source change. Use its normal
authenticated controls for any separately authorized job resume and verify the
source result under its original operation ID.
