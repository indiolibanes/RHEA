# Foundation IV-B evidence

- `bench-node-sqlite.jsonl`: `node convergence/recognition/bench.mjs 500 5000 20000 50000`, both modes, on the node:sqlite
  stand-in (Node 22.23). `rowsWritten` here are SQLite change counts; index entries are not counted. Not D1, not remote.
- `workerd-recognition-ci.json`: the recognition section of `miniflare-check.mjs` from GitHub Actions run 47719940653
  (PR #182, commit 562af63): D1 rows_read / rows_written as local workerd reports them (index entries counted), 500
  occurrences, persisted and computed modes on one binding. Not remote billing.
- `ci-pr181-checkpoint-steps.tsv`, `ci-pr182-steps.tsv`: step conclusions of the CI runs on `44f80d3` and `562af63`.
