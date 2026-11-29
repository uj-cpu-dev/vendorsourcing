# Deploying from GitHub Actions

Unzip this over `~/vendorsourcing`. It adds four files and changes nothing
that already exists:

```
.github/workflows/deploy.yml     the workflow
infra/ci/config.json             region, instance tag, paths, services
infra/ci/deploy.py               the SSM deployer
infra/ci/requirements.txt        boto3
infra/scripts/bootstrap-box.sh   one-time box setup
```

---

## Before the first push

```bash
./infra/scripts/pre-push-check.sh
```

`.env` holds your database password and the Places key. A repository is
private today and something else tomorrow, and a credential in the history
stays there after you delete the file — rewriting history is the only way
out, and by then it has to be rotated anyway.

The check refuses if `.env`, a `.pem` or a key is tracked, if `.env` is not
ignored, if anything harvest-sized has crept in, or if a tracked file
contains something shaped like a credential. It can be a git hook:

```bash
ln -s ../../infra/scripts/pre-push-check.sh .git/hooks/pre-push
```

The bundled `.gitignore` already covers `.env`, keys, `node_modules`,
build output, `*.bak` files the fix scripts left behind, and the harvest
CSVs — `emails.csv` above all, which never leaves your laptop.

---

## The two secrets

Repository → Settings → Secrets and variables → Actions:

| Secret | What it is |
| --- | --- |
| `AWS_ACCESS_KEY_VENDOR` | access key for an IAM user that can run SSM commands |
| `AWS_SECRET_ACCESS_KEY_VENDOR` | its secret |

Nothing else. No SSH key, no instance id, no region — those live in
`infra/ci/config.json`, committed with the code.

The IAM user needs very little. `ec2:DescribeInstances` to find the box,
and `ssm:SendCommand`, `ssm:GetCommandInvocation`,
`ssm:DescribeInstanceInformation`, `ssm:CancelCommand` to work it. Scope
`SendCommand` to that one instance ARN and the `AWS-RunShellScript`
document; it is the permission that runs arbitrary shell as root, so it is
worth the extra two lines.

---

## Why SSM and not SSH

The security group is locked to your home IP as a `/32`. GitHub's runners
are not in it, and opening port 22 to their published ranges to get around
that would be trading a precise rule for a very broad one — plus a private
key sitting in GitHub that you would then have to rotate.

SSM inverts the direction. The agent on the box polls AWS outward, so AWS
never connects inward and the security group does not change at all. It is
the same mechanism your `multi-folder-domain` workflow already uses.

---

## Why the tests moved

They ran on the box, and on 28 Nov the kernel killed four of them mid-deploy:

```
Out of memory: Killed process 264890 (node)  anon-rss: 745620kB
Mem:  total 1834   available 746        Swap: 0
```

Each test process peaks near 745MB on a 1.8GB machine with Postgres already
holding 479MB. `deploy.sh` read the SIGKILLs as failing tests and refused to
ship, which was the right call on the information it had.

A runner has 16GB, so the suite now runs there against a throwaway Postgres
container, and `deploy.py` calls `deploy.sh` with `SKIP_TESTS=1`. That also
stops the suite pointing at your live database, which it does on the box —
there is no `TEST_DATABASE_URL`, and several test files `delete from vendors`
in their setup. RLS is what has been saving you. That is a thin margin to
rely on, and now you do not have to.

To put them back on the box, set `skip_tests_on_box: false` in
`infra/ci/config.json`.

---

## Setting it up

**1. Push the repo**, including `.env` in `.gitignore` — it holds database
credentials and the Places key, and it must never be committed. The box keeps
its own copy, untouched by any deploy.

**2. Prepare the box**, once, while you still have SSH:

```bash
./infra/scripts/bootstrap-box.sh git@github.com:you/vendorsourcing.git
```

It creates a deploy key and prints the public half, turns `/opt/vendorsourcing`
into a git checkout in place, and checks the SSM agent and IAM role. Add the
printed key to the repo as a **read-only** deploy key, then run the first
fetch it tells you to.

`/opt/vendorsourcing` is an rsync target today, so this converts it with
`git init` + `fetch` + `checkout -f` rather than cloning fresh. That keeps
every untracked file where it is — `.env` above all. The script prints
whether `.env` is there before and tells you how to confirm it afterwards.

**3. Prove the path** without changing anything: Actions → deploy → Run
workflow → **action: status**. It prints the live commit, both services,
memory and disk. If that works, everything works.

---

## Using it

Push to `main` → tests, then deploy.
Open a PR → tests only, never a deploy.

From the Actions tab:

| action | what it does |
| --- | --- |
| `deploy` | the normal path |
| `plan` | the commit live now, the one that would land, and the diff. Changes nothing |
| `status` | services, commit, memory, disk |
| `rollback` | back to the previously **deployed** commit |
| `stop` / `start` | both services |

`service_logs: worker` fetches that journal instead of doing anything else.

`skip_tests: true` deploys without waiting for the suite. It annotates the
run with a warning, because `rls` and `leak` are the tests that cover
cross-org exposure.

---

## Rollback is a recorded commit, not `HEAD~1`

Each deploy writes `/opt/vendorsourcing/.deploy-state`:

```
prev=<the commit that was running>
current=<the commit now running>
at=<timestamp>
```

`--rollback` returns to `prev`. "The commit before HEAD in the log" would be
whatever was committed before — which may never have been deployed at all,
and on a bad day is a commit you have never run anywhere.

---

## Two things this does not solve

**The box still builds.** `deploy.sh` runs `tsc` and `vite build` on the
instance. With the 2GB swap we added that is fine, but if deploys start
failing on memory again, building in Actions and shipping `dist/` is the
next step.

**The tests still have no database of their own.** They point at
`DATABASE_URL`. In CI that is a throwaway container, so it no longer matters
there — but if you ever set `skip_tests_on_box: false`, they are back to
deleting from the live database and relying on RLS to scope it. The real fix
is a `TEST_DATABASE_URL` the test files use instead, which is an hour's work
and worth doing before that flag ever gets flipped.
