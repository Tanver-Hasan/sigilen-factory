# VerifyX project rules

Learned from 179 review findings on VerifyX PRs (Devin Review, Cursor Bugbot) and the factory's own CI and
Gate B history. Implementers follow them, fixers apply them, and Gate B rejects changes that break them.
Each rule cites PRs where the mistake was found.

## Saving settings
- A save sends only the fields the user changed. Never rebuild the whole object from an earlier read: it reverts
  edits made elsewhere (#1077 deny-list saves revert allow-list changes, #1072 password-limit saves undo protection
  changes, #1048 database saves omit lockout edits).
- Saving one entity never changes another: scope every write to that database / directory / client id (#1048 saving
  one database changes another's lockout policy).
- Do not write inherited defaults as explicit values when saving unrelated fields (#1048 unrelated saves pin
  inherited settings); keep values exact (no rounding of timings, #1048).
- After a save, show what the server returned, not the stale form state (#1048 saved settings display old values).

## Tenant, database and account scope
- Every lookup, link and action carries the exact tenant / database / directory id; never fall back to the
  default database (#1048 lockout reset links target the default database; lockout emails skip database providers).
- An action on an account must check it is the same account (#1048 unlock links clear another account's hold) and
  must not reveal another tenant's state (#1081 directory lookup exposes foreign setup state).
- Follow `.cursor/rules/tenant-data-scope.mdc`: users through `openTenantUserStorage(env)`, per-tenant tables in
  `TENANT_SCOPED_TABLES`.

## Fail closed on security paths
- Read failures, expired or stale policy, and missing data deny; they never skip a check (#1048 unblock links bypass
  step-up on read failure, stale policy permits step-up hold removal; #1265 session retry fail-opens on expiry).
- Restoring or re-enabling access re-applies MFA / step-up (#1072 password-grant restoration bypasses MFA,
  reauthentication loop without MFA). Re-check the policy at the moment of the action.
- Allow rules never match everything: reject `0.0.0.0/0`, `::/0` and zero-length prefixes, including legacy rows
  (#1072 stored allow rule exempts all IPv4).

## Tokens, grants and budgets
- Check expiry, scope and policy before consuming or rotating anything (#1076 expired codes remain claimable,
  expired refresh tokens can still rotate, device refusal follows grant consumption, agent budget spent on refused
  exchanges).
- Reject invalid scopes explicitly and keep error precedence: scope errors before policy errors (#1076 silent
  acceptance of invalid scopes, scope errors masked by token policies).
- Caps apply to newly granted scopes too, and narrowing does not persist through refresh unless intended (#1076).

## Counters, locks and concurrency
- Counter and lock updates are atomic (conditional `UPDATE ... WHERE`, or one Durable Object serialising them);
  overlapping requests must not erase each other (#1072 overlapping sign-ins erase a new failure).
- Count only verified failures, with normalised identifiers (#1072 unverified attempts cause premature lockout,
  new account lockout splits identifier counts).
- Locks have an owner, a fencing token and a renewable lease; never delete a lock you do not own, and do not treat a
  slow owner as dead (#1068 premature eviction of a live lock, abandoned-lock recovery deletes fresh locks,
  recycled PIDs; #1261 unfenced writer duplicates claimed identifiers).
- A failed enqueue must not consume budget or drop events (#1255).

## Deletion and cleanup
- Report deletion complete only after every resource is gone; a failed step stays visible and retryable from the
  console (#1065 false deletion completion with a leftover database, #1081 orphaned database after directory
  deletion, no console recovery for failed deletions).
- Destructive local scripts refuse safely without losing data (#1065 local data loss on reset refusal).

## Every form and surface
- Bot protection covers every form variant, including compact and custom templates, and inactive forms never block
  sign-in (#1080 missing CAPTCHA on compact custom forms, inactive forms block tenant sign-in).
- Disabled buttons stay disabled until the request settles; dialogs and drawers reset their state on close (#1080,
  #1072 step-up prompt survives drawer close). Keyboard navigation and focus fallbacks work (#1077, #1065).
- New state (progress, links, errors) appears on every screen that shows the entity (#1065 deletion progress absent
  from the operator directory, #1081 missing directory link on user profiles).

## Tests, logs and docs
- Every behaviour change ships a regression test that fails without it and runs in CI (many Devin findings:
  "missing regression tests", "tests bypass CI"). Use deterministic fake timers, not timing-sensitive waits
  (#1067, #1078).
- Never put tokens, account identifiers or PII in logs or test diagnostics (#1068, #1065); log failed cleanups
  instead of swallowing them (#1068).
- Docs, comments and PR descriptions must match the code (#1076 documented token floor differs from code, #1071
  setup claims exceed the diff).
- KV reads use an allow-listed `cacheTtl` and are added to `kv-read-cache.test.ts` (CI failure on #1258).
- Edge headers are set in one place only (#1264 duplicate HSTS headers block preload).
