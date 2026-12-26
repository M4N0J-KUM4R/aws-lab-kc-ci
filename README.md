# AWS re/Start: labs and Knowledge Checks, from GitHub Actions

Automates multiple student accounts of the AWS re/Start course on Canvas + Vocareum:
the labs are started, waited for, submitted and exited, and the Knowledge Checks
are answered, with the result verified against the Canvas API.

## Layout

| path | what it is |
| --- | --- |
| `scripts/browser.mjs` | starts Blood Browser (headless, CDP; installed by the workflows) |
| `scripts/login.mjs` | logs into Canvas, saves the session to `state.json` |
| `scripts/kc-batch.template.js` | the KC answering logic and the answer key |
| `scripts/run-kcs.mjs` | KC lane: answers every KC that is not yet at 100 |
| `scripts/run-labs.mjs` | lab lane: start -> ready -> submit -> exit; configurable worker count |
| `scripts/lab-status.mjs` | determines which labs still need a Canvas score |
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

### Concurrent labs and activities with one shared Vocareum session

Vocareum invalidates a learner's session when independent GitHub jobs launch
the same learner's items simultaneously. Use one runner per account, with a
shared browser session and 32 concurrent lab/activity workers by default (16 in the combined workflow).
LTI launches are spaced three seconds apart, while sandbox readiness waits and
submissions overlap. Accounts run independently in parallel. The runner skips
Canvas-scored items and the verifier checks all 59 labs and 11 activities.

```bash
for account in acct4 acct5; do
  gh workflow run aws-labs-only.yml --repo M4N0J-KUM4R/aws-lab-kc-ci \
    -f account="$account" -f parallel=32
done
```

If a transient Vocareum login or Cloudflare challenge leaves an item without a
Canvas score, the workflow automatically retries only unscored items on a new
runner with one worker. A submitted-but-ungraded lab is not treated as done.

The per-item matrix workflow remains available for diagnosis, but its default
parallelism is one per account because independent jobs caused
`ERROR:INVALID_SESSION` at high concurrency.

The lab job uses the repository Actions variable `LABS_RUNNER` when set,
otherwise `ubuntu-latest`. Set it to the label of a **configured Linux runner**
with more CPU/RAM before running future accounts. The current personal GitHub
Pro repository has no larger or self-hosted runner registered; setting a label
without provisioning that runner would leave jobs queued.

### Combined workflow

The combined workflow runs **one job per account, the accounts in parallel**: each job
answers that account's Knowledge Checks, then drives its labs, then a
verification job checks the result against the Canvas API. Each lab lane opens
up to five Vocareum labs concurrently. Code pushes do not start jobs, preventing
duplicate live lab sessions. Dispatch a run from the Actions tab or with:

```bash
gh workflow run aws-labs-kcs.yml --repo M4N0J-KUM4R/aws-lab-kc-ci
```

To rerun just one account, pass `-f accounts=acct4`. Canvas progress is re-read
so scored KCs/labs are skipped. Avoid a second run for the same learner while
the first is active.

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
LAB_CONCURRENCY=5 LAB_KIND=both node scripts/run-labs.mjs
node scripts/verify.mjs        # exit code 1 when the targets are not met
```

Environment variables: `CCET_EMAIL`, `CCET_PASSWORD`, `CCET_STATE`, `CCET_COURSE_ID`,
`KC_LIMIT` (0 = all), `KC_PASSES`, `LAB_CONCURRENCY`, `LAB_KIND` (`lab` / `activity`),
`LAB_LIMIT`, `LAB_LAUNCH_SPACING_MS`, `LAB_READY_TIMEOUT`, `LAB_CANVAS_WAIT`, `LAB_FORCE_RESUBMIT=1`,
`LABS_EXPECT`, `KCS_EXPECT`, `BLOOD_BROWSER_PATH`.

## Notes that cost time to learn

- **Vocareum lab sessions can conflict within one account.** The combined
  workflow therefore serializes its KC and lab lanes. The dedicated per-KC
  workflow isolates each KC in a separate runner; current course KCs launch
  through ContentController, whereas labs use Vocareum. If platform-side
  concurrency limits cause failures, re-dispatch to target only unfinished KCs.
- **Canvas is the only truth.** A lab counts as done when Canvas records a
  positive score, not merely a submission; a KC counts when its score is 100.
- **Readiness comes from Vocareum**, from `a=labready` answering
  `Lab status: ready`. A sandbox session may still need to be started; the
  runner checks the live Cloud Access state before retrying Submit.
- **Vocareum sessions may collide.** A launch can invalidate another popup
  (`INVALID_SESSION`, with the popup landing on signup). The runner retries
  lost sessions; use a shared browser context rather than independent
  matrix jobs. Do not run two separate workflows for the same student at once.
- **Lab controls in these shells:** `#startawslab`, `#endawslab`,
  `#btn-submitasn`. The submit confirmation is a bootbox that only appears
  after a round trip, so wait for it.
- **PF labs have no sandbox.** They have no Start Lab button and are submitted
  directly; the runner detects this.
- **The KC lane is self-healing.** It re-targets every KC whose Canvas score is
  not 100, so a second pass picks up the ones that did not take.
