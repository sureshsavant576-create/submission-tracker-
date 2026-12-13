# Submission Tracker (Android)

Standalone Android app for Suresh. Native WebView wrapper around a
self-contained HTML/CSS/JS app (`app/src/main/assets/index.html`).
All data is stored on-device only; the app requests no permissions
and needs no internet.

- Package: `com.suresh.submissiontracker`
- Version: 1.4 (versionCode 6)
- minSdk 26 (Android 8.0+), targetSdk 34

## Subjects-only home + internals/quiz (v1.4)

- Home page is now just the subject list: subjects grouped by
  Theory / Lab / Zero-credit / custom type, each row showing the
  subject name, a small progress bar with done count (and module-test
  count for theory), tap to open the subject. No summary/hero/stat
  blocks, queues or lists on home — tasks, stages and detail live in
  their own tabs/subject pages.
- Internals with marks: Theory subjects get Internal 1–3, Lab
  subjects Internal 1–2, Zero-credit subjects Internal 1–3 plus a
  Quiz. Internals/quiz are exams, not submissions: Pending/Attended/
  Missed status (attended counts toward progress) and a marks field
  directly on the item card (blank until he fills it in, e.g.
  `18` or `18/20`; sanitised to digits, `.`, `/`, `-`, spaces).
  No Completed/Submitted stage buttons on them.
- Existing data gains the internals/quiz automatically on first
  unlock after updating, exactly once (schema-version marker in the
  encrypted state): no duplicates on relaunch, and an internal/quiz
  he deletes is not resurrected. New subjects include them by type;
  "Internals (2)", "Internals (3)" and "Quiz" are also selectable
  templates for new custom subject types. Old backups restore as
  before and gain internals/quiz via the same migration; new backups
  include internals and marks.
- "Not given by teacher": any submission item (ABA, Coursera,
  project, record, report, custom) can be marked not given yet, from
  its card or the edit dialog. While marked, it shows a muted
  "Not given by teacher" chip, the Completed/Submitted stage buttons
  are hidden, and it does not count as pending, overdue,
  need-to-submit, or in progress totals (subject rows show a separate
  "n not given" count; its due date is kept but never shown overdue).
  Marking it not given clears any Completed/Submitted stage state;
  tapping "Teacher gave it" returns it to pending with stages
  unticked. Internals/quiz/module tests are unaffected. The flag is
  a literal-boolean field: bogus values in a crafted backup are
  sanitised to false, old backups restore with it off, and new
  backups include it.
- Stage 2 is labelled "Submitted to faculty"; saved data and
  internal field names are unchanged by the rename.

## Frontend overhaul (v1.3)

UI/UX refresh borrowing proven patterns from Todoist/TickTick (clean
task lists, priority colours, filter chips with counts), Loop Habit
Tracker/Streaks (progress ring, big satisfying check states) and
Material 3 (bottom navigation with active pill, FAB, cards, chips,
bottom-sheet dialogs):

- Light and dark themes following the phone's system setting
  (`prefers-color-scheme`), including matching status/navigation
  bar colours; consistent colour/spacing/typography system.
- Dashboard: gradient progress-ring hero, icon stat cards,
  need-to-submit / overdue / due-soon sections with relative due
  labels (Today / Tomorrow / n days overdue).
- Subjects grouped by type with avatar initials, progress bars and
  chips; subject detail uses item cards, big two-stage buttons with
  dates/hints, and a Pending/Attended/Missed segmented control for
  module tests.
- Tasks: filter chips with counts, round checkboxes, priority dots.
- Polished PIN lock screen (logo, dots, large keypad, lockout
  countdown), toasts for actions, empty states, 48dp+ tap targets,
  aria labels/pressed states, focus rings, reduced-motion support.
- Still fully offline: system fonts and inline SVG icons only, no
  external assets; CSP unchanged. No data-model or security changes.

## Two-stage submissions (v1.2)

Every submission tracker (ABA, Coursera, Open-Ended Project, Record
Finalisation, Report Finalisation, custom items) has two stages, each
with its own toggle and date:

1. **Completed by me** — the work is finished.
2. **Submitted to faculty** — it has actually been handed in.

Marking "Submitted to faculty" also marks "Completed by me"; unmarking
"Completed by me" clears both. An item counts as fully done only once
submitted. The dashboard shows completed vs submitted counts and a
prominent "Completed — need to submit to faculty" list, and an item past
its due date stays overdue until submitted, even if completed.
Module tests keep attended/missed/pending (minimum 2 attended) and
have no submission stages.

Migration: items marked "done" in v1.0/v1.1 become "Completed by me"
with "Submitted to faculty" unticked — submission is never assumed.
Old backups (v1.1 encrypted, v1.0 plaintext) restore with the same
mapping; new backups include both stages and their dates.

## Startup hardening (v1.2.1)

v1.2 could fail to open on some phones. v1.2.1 fixes every
blank-screen / cannot-unlock path found, without changing data or PIN:

- The user's own PIN-authenticated vault is sanitised in repair mode:
  a damaged record is skipped/defaulted instead of making unlock fail
  forever. Backup restore stays strict.
- A brute-force lockout timestamp further out than the 5-minute cap
  (phone clock moved) is clamped instead of locking the keypad for
  hours or days.
- A boot watchdog shows a visible "did not start" message with a retry
  button if the page script cannot run on the phone's WebView; render
  errors show a recoverable screen with a diagnostic code (error class
  only — never data, PIN or state) instead of a blank app.
- Native side: the WebView can no longer stay stuck invisible after
  backgrounding, a dead WebView renderer is recreated back to the PIN
  screen instead of a permanent blank view, main-page load errors
  retry once then offer a manual retry, and a missing/disabled
  Android System WebView shows an explanation instead of crashing.

## Security model (v1.1, re-checked in v1.2, v1.2.1, v1.3 and v1.4)

The 8-digit PIN is not just a UI gate — it is the encryption key.

- **Encryption at rest.** Tracker data is stored as an encrypted vault
  in WebView localStorage (`submissionTracker.v2`). Key derivation is
  PBKDF2-HMAC-SHA256 with a 128-bit random salt and an iteration count
  calibrated on the device to take ~0.8s (clamped to 100k–600k).
  Encryption is ChaCha20 (RFC 8439) with a fresh 96-bit random nonce
  per save, authenticated encrypt-then-MAC with HMAC-SHA256;
  encryption/MAC/verifier keys are separated with HMAC labels.
  Pure-JS crypto is used because `crypto.subtle` is not guaranteed on
  `file:///android_asset` in WebView; randomness comes from
  `crypto.getRandomValues`. Tampering with ciphertext, nonce, salt or
  iteration count is detected and unlock fails.
- **Brute-force throttling.** Wrong PINs are counted persistently:
  4 free tries, then lockouts of 30s doubling up to a 5-minute cap.
  The counter resets on a correct PIN; there is no data wipe and no
  permanent lockout.
- **Auto-lock.** The app locks when backgrounded (native `onStop` +
  page visibility) and after 5 minutes without interaction.
  Backgrounding also clears any partially entered PIN, including
  mid-setup. Locking
  wipes the decrypted state and key from memory. `FLAG_SECURE` keeps
  content out of screenshots, screen recording and the recents
  thumbnail (this also blocks the user's own screenshots).
- **Backups are encrypted** with the PIN (fresh salt, same KDF) and
  contain no PIN hash. Restoring never changes the current PIN.
  Legacy v1.0 plaintext backups can still be restored; the PIN inside
  them is ignored and the app warns that they are readable by anyone.
- **Restore/import validation.** Restored or migrated state is rebuilt
  field-by-field against a whitelist (ids, statuses, kinds, priorities,
  dates, sizes, and the v1.2 stage fields — only literal booleans and
  real calendar dates count, submitted implies completed),
  prototype-polluting keys are rejected, and all user-entered strings
  are HTML-escaped when rendered.
- **WebView hardening.** No JavaScript bridge, navigation and
  subresource loads locked to the bundled asset, file/content access
  from file URLs disabled, mixed content and network loads blocked,
  safe browsing on, WebView debugging forced off, no saved/restored
  WebView state, CSP `default-src 'none'`.
- **Manifest hardening.** `allowBackup=false` plus backup/data-
  extraction rules excluding everything (no adb/cloud/device-transfer
  extraction), `debuggable=false`, cleartext traffic off, only the
  launcher activity exported, zero permissions.
- **Migration.** v1.0 stored plaintext data plus a salted SHA-256 PIN
  hash. On first unlock after updating, the old PIN is verified once,
  data is re-stored in the encrypted vault, and the plaintext copy is
  overwritten and deleted. Same package + same signing key, so the
  update installs over v1.0 keeping PIN and data.

Known limits: an 8-digit PIN has at most 10^8 possibilities — the KDF
makes offline guessing expensive but a weak/known PIN (e.g. a birth
date) is still guessable by someone who extracts the vault from a
rooted/unlocked device. There is deliberately no PIN recovery.

## Tests

```bash
node tests/security.test.js   # crypto vectors/oracle, tamper, throttle, XSS, backup, two-stage + internals/quiz migration
node tests/app-flow.test.js   # PIN setup/unlock/lock/change, two-stage flow, subjects-only home, internals/quiz marks (DOM stub)
```

## Rebuild / update

```bash
./build.sh
```

Tooling (JDK 17 + Android build-tools 34 / platform 34) is in
`./tooling` (not in the repo — install JDK 17 and the Android SDK
build-tools/platform 34 there, or adjust the paths in `build.sh`).
Launcher icons are generated by `tools/generate-icons.py` on first
build. Output: `build/Submission-Tracker.apk`.

For an update, bump `versionCode`/`versionName` in
`app/src/main/AndroidManifest.xml`, rebuild, and install over the
old app — data is preserved.

**Keep `private/release.keystore` and `private/keystore.properties`
safe and private.** Future updates must be signed with the same key
or Android will refuse to install them over the existing app. Never
commit or publish the `private/` directory.
