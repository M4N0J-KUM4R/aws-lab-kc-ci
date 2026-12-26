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
| `scripts/ci-account.mjs` | selects one account for the per-KC or lab workflow |
| `scripts/kc-matrix.mjs` | discovers pending KC assignment IDs for one-job-per-KC execution |

## GitHub Actions

### Maximum KC parallelism

Use the dedicated workflows to give **each pending KC its own GitHub Actions
job** and run the lab job separately. Dispatch one pair per learner; future
learners need only an `accounts.json` row and matching password secret:

```bash
for account in acct4 acct5; do
  gh workflow run aws-kc-per-job.yml --repo M4N0J-KUM4R/aws-lab-kc-ci -f account="$account"
  gh workflow run aws-labs-only.yml --repo M4N0J-KUM4R/aws-lab-kc-ci -f account="$account"
done
```

The KC workflow queries Canvas first and creates one matrix job for each KC
still below 100. GitHub schedules those jobs up to its runner limits. Re-run
the workflow to retry only remaining KCs. Both workflows verify their own lane
against Canvas and do not capture screenshots.

### One job per lab or activity

The lab/activity matrix discovers unfinished Vocareum assignments and creates
one GitHub job for each item. Each job only starts, waits for readiness,
submits, and exits its assigned item; it does not provision AWS resources.
Jobs are bounded to five per account by default because Vocareum launches can
invalidate one another's session. Two different accounts can run in parallel.
The final job checks the expected lab and activity totals in Canvas. To run or
retry only unfinished items:

```bash
for account in acct4 acct5; do
  gh workflow run aws-lab-activity-per-job.yml --repo M4N0J-KUM4R/aws-lab-kc-ci \
    -f account="$account" -f parallel=5
done
```

Set `parallel` lower if Vocareum returns session errors, or higher if the
cohort's Vocareum session supports it. Do not overlap this workflow with the
labs-only or combined workflow for the same account. To queue behind an
existing same-account run instead, pass `-f after_run=RUN_ID`.

### Combined workflow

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

- **Vocareum lab sessions can conflict within one account.** The combined
  workflow therefore serializes its KC and lab lanes. The dedicated per-KC
  workflow isolates each KC in a separate runner; current course KCs launch
  through ContentController, whereas labs use Vocareum. If platform-side
  concurrency limits cause failures, re-dispatch to target only unfinished KCs.
- **Canvas is the only truth.** A lab counts as done when Canvas records a
  submission; a KC counts when its Canvas score is 100.
- **Readiness comes from Vocareum**, from `a=labready` answering
  `Lab status: ready`. The AWS credentials appear before the sandbox is up, and
  submitting too early is rejected with "The lab is still loading".
- **Vocareum sessions may collide.** A launch can invalidate another popup
  (`INVALID_SESSION`, with the popup landing on signup). The runner retries
  lost sessions; use bounded matrix concurrency rather than unlimited
  fan-out. Do not run two separate workflows for the same student at once.
- **Lab controls in these shells:** `#startawslab`, `#endawslab`,
  `#btn-submitasn`. The submit confirmation is a bootbox that only appears
  after a round trip, so wait for it.
- **PF labs have no sandbox.** They have no Start Lab button and are submitted
  directly; the runner detects this.
- **The KC lane is self-healing.** It re-targets every KC whose Canvas score is
  not 100, so a second pass picks up the ones that did not take.
