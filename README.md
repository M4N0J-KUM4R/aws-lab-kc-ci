# AWS re/Start: labs and Knowledge Checks, from GitHub Actions

Automates multiple student accounts of the AWS re/Start course on Canvas + Vocareum:
the labs are started, waited for, submitted and exited, and the Knowledge Checks
are answered, with the result verified against the Canvas API.

## Layout

| path | what it is |
| --- | --- |
| `scripts/browser.mjs` | starts Chrome (system Chrome on macOS and on GitHub runners) |
| `scripts/login.mjs` | logs into Canvas, saves the session to `state.json` |
| `scripts/kc-batch.template.js` | the KC answering logic and the answer key |
| `scripts/run-kcs.mjs` | KC lane: answers every KC that is not yet at 100 |
| `scripts/run-labs.mjs` | lab lane: start -> ready -> submit -> exit, 5 workers |
| `scripts/verify.mjs` | Canvas API check: labs submitted, KCs at 100 |
| `accounts.json` | account/course roster and GitHub secret names (no passwords) |
| `scripts/ci-matrix.mjs` | expands every account into KC and lab lanes |

## GitHub Actions

The workflow runs **one job per account, the accounts in parallel**: each job
answers that account's Knowledge Checks, then drives its labs, then a
verification job checks the result against the Canvas API. Each lab lane opens
up to five Vocareum labs concurrently. Code pushes do not start jobs, preventing
duplicate live lab sessions. Dispatch a run from the Actions tab or with:

```bash
gh workflow run aws-labs-kcs.yml --repo M4N0J-KUM4R/aws-lab-kc-ci
```

To rerun just one account, pass `-f accounts=acct4`. Re-dispatching an active
account replaces its older lane jobs; Canvas progress is re-read so completed
KCs/labs are skipped.

To add an account, append one entry to `accounts.json` with a unique ID, Canvas
course ID, email, secret name, and expected totals, then create its GitHub Actions
secret containing the password. Do not commit passwords or `state.json`. The
same workflow automatically creates the two new lanes and verification job.

## Running one account locally

```bash
npm install
export CCET_EMAIL='student@example.com' CCET_PASSWORD='...'
export CCET_STATE=$PWD/state.json CCET_COURSE_ID=4721
node scripts/login.mjs
node scripts/run-kcs.mjs       # KC_LIMIT=0 -> every pending KC
node scripts/run-labs.mjs      # LAB_CONCURRENCY=5, LAB_KIND=lab
node scripts/verify.mjs        # exit code 1 when the targets are not met
```

Environment variables: `CCET_EMAIL`, `CCET_PASSWORD`, `CCET_STATE`, `CCET_COURSE_ID`,
`KC_LIMIT` (0 = all), `KC_PASSES`, `LAB_CONCURRENCY`, `LAB_KIND` (`lab` / `activity`),
`LAB_LIMIT`, `LAB_READY_TIMEOUT`, `LAB_CANVAS_WAIT`, `LAB_FORCE_RESUBMIT=1`,
`LABS_EXPECT`, `KCS_EXPECT`, `HEADFUL=1`, `CHROME_PATH`.

## Notes that cost time to learn

- **One Vocareum session per student.** The labs and the Knowledge Checks are
  both served by Vocareum and share a single session, so the two lanes of one
  account run in sequence, never at the same time; running them side by side
  invalidates the session (the popup lands on the signup page, "INVALID_SESSION")
  and both lanes fail. Different accounts never share a session, so those run
  side by side. The same rule applies to a local run and to a CI run of the
  same account: one driver per account.
- **Canvas is the only truth.** A lab counts as done when Canvas records a
  submission; a KC counts when its Canvas score is 100.
- **Readiness comes from Vocareum**, from `a=labready` answering
  `Lab status: ready`. The AWS credentials appear before the sandbox is up, and
  submitting too early is rejected with "The lab is still loading".
- **One runner per student account.** Vocareum keeps one session per account:
  more than five workers, or a second runner on the same account, invalidates
  the session (`INVALID_SESSION`, the popup lands on the signup page).
- **Lab controls in these shells:** `#startawslab`, `#endawslab`,
  `#btn-submitasn`. The submit confirmation is a bootbox that only appears
  after a round trip, so wait for it.
- **PF labs have no sandbox.** They have no Start Lab button and are submitted
  directly; the runner detects this.
- **The KC lane is self-healing.** It re-targets every KC whose Canvas score is
  not 100, so a second pass picks up the ones that did not take.
