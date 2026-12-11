# Personal Fork Release

The independent personal fork release channel is specified in `FORK.md`. Manual publication pins the reviewed fork tip; scheduled publication accepts a checked refresh candidate. Both require CLI package checks plus all standalone and desktop build jobs before publication. Platform downloads are manual-install fork builds, with upstream desktop updates disabled; their signatures are not upstream release signatures.

## Personal fork nightlies

The `gkze/opencodex` fork uses Carry (`gkze/carry`) to replay its maintained patch stack onto upstream `dev`. Upstream release authority remains `scripts/release.ts`; this fork channel never publishes the upstream npm package. Promotion updates all maintained patch refs and the published fork branch atomically with exact-old-tip leases and backup refs. See `FORK.md` for operations and recovery.
