#!/usr/bin/env python3
"""
Deploy vendorsourcing over SSM.

No SSH, no key in GitHub, and nothing added to the security group — which
matters here, because that group is locked to one home IP /32 and GitHub's
runners are not in it. SSM reaches the box from the inside out: the agent
polls AWS, so AWS never has to connect inward.

    python infra/ci/deploy.py                 deploy HEAD (or $GITHUB_SHA)
    python infra/ci/deploy.py --plan          what would change, change nothing
    python infra/ci/deploy.py --status        services, commit, memory, disk
    python infra/ci/deploy.py --rollback      back to the previously deployed commit
    python infra/ci/deploy.py --logs api      journal for one service
    python infra/ci/deploy.py --stop          stop api + worker
    python infra/ci/deploy.py --start         start them again

Everything configurable lives in infra/ci/config.json, committed with the code.

IT CAN SET SSM UP ITSELF

An instance only appears in SSM once it carries an IAM role allowing the
agent to register. If it does not, this creates that role, attaches
AmazonSSMManagedInstanceCore — the AWS-managed policy for exactly this and
nothing else — associates it with the instance, and waits for the agent.
It runs only when the instance is genuinely absent from SSM, so after the
first time it never runs again.

For that, the CI user needs:

    iam:CreateRole  iam:AttachRolePolicy  iam:PassRole
    iam:CreateInstanceProfile  iam:AddRoleToInstanceProfile
    ec2:DescribeIamInstanceProfileAssociations
    ec2:AssociateIamInstanceProfile

Worth being clear about what that means: anyone who can push to this
repository can then make the pipeline create an IAM role with a policy of
their choosing. Once the box is registered those permissions can be taken
away again — without them this code reports the problem instead of fixing
it, which is all it did before.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.request

import boto3
from botocore.exceptions import ClientError

HERE = pathlib.Path(__file__).resolve().parent
CFG = json.loads((HERE / "config.json").read_text())

REGION = os.environ.get("AWS_REGION") or CFG.get("region", "us-east-1")
APP_DIR = CFG["app_dir"]
APP_USER = CFG.get("app_user", "ubuntu")
BRANCH = CFG.get("branch", "main")
SERVICES = CFG.get("services", [])
SSM_ROLE = CFG.get("ssm_role_name", "VendorsourcingSSM")
SSM_POLICY = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"

# Where the box records what it is running. Rollback needs a previous commit
# to go back to, and "the one before HEAD in the log" is not that — it is
# whatever was committed before, which may never have been deployed.
STATE = f"{APP_DIR}/.deploy-state"


# ──────────────────────────────────────────────────────────────────────
# finding the box
# ──────────────────────────────────────────────────────────────────────
def find_instance() -> dict | None:
    """The running instance tagged Name=<instance_name>."""
    ec2 = boto3.client("ec2", region_name=REGION)
    res = ec2.describe_instances(Filters=[
        {"Name": "tag:Name", "Values": [CFG["instance_name"]]},
        {"Name": "instance-state-name", "Values": ["running"]},
    ])
    found = [i for r in res["Reservations"] for i in r["Instances"]]
    if not found:
        return None
    if len(found) > 1:
        print(f"  ! {len(found)} running instances tagged "
              f"{CFG['instance_name']} — using the newest")
        found.sort(key=lambda i: i["LaunchTime"], reverse=True)
    return found[0]


def require_instance() -> dict:
    inst = find_instance()
    if not inst:
        sys.exit(
            f"No running instance tagged Name={CFG['instance_name']} in {REGION}.\n"
            f"Check the tag, or the region in infra/ci/config.json.")
    return inst


def ssm_status(instance_id: str) -> dict | None:
    """What SSM knows about this instance, or nothing."""
    ssm = boto3.client("ssm", region_name=REGION)
    info = ssm.describe_instance_information(Filters=[
        {"Key": "InstanceIds", "Values": [instance_id]}])["InstanceInformationList"]
    return info[0] if info else None


def ensure_ssm_role(instance_id: str) -> bool:
    """Give the instance an IAM role that lets its agent register.

    Idempotent throughout: every step treats "already exists" as success, so
    a run that failed halfway is finished by the next one rather than
    leaving something half-made behind.
    """
    iam = boto3.client("iam")
    ec2 = boto3.client("ec2", region_name=REGION)

    trust = json.dumps({
        "Version": "2012-10-17",
        "Statement": [{
            "Effect": "Allow",
            "Principal": {"Service": "ec2.amazonaws.com"},
            "Action": "sts:AssumeRole",
        }],
    })

    def step(label: str, fn) -> None:
        try:
            fn()
            print(f"    {label}")
        except ClientError as e:
            code = e.response["Error"]["Code"]
            if code in ("EntityAlreadyExists", "LimitExceeded"):
                print(f"    {label} — already there")
            elif code in ("AccessDenied", "AccessDeniedException",
                          "UnauthorizedOperation"):
                raise SystemExit(
                    f"\n  Not allowed to {label}.\n\n"
                    "  To let the pipeline set SSM up itself, the CI user needs:\n"
                    "    iam:CreateRole iam:AttachRolePolicy iam:PassRole\n"
                    "    iam:CreateInstanceProfile iam:AddRoleToInstanceProfile\n"
                    "    ec2:DescribeIamInstanceProfileAssociations\n"
                    "    ec2:AssociateIamInstanceProfile\n\n"
                    "  Or do it once by hand: EC2 -> the instance -> Actions ->\n"
                    "  Security -> Modify IAM role.\n\n"
                    f"  ({code}: {e.response['Error'].get('Message','')})")
            else:
                raise

    print(f"  {instance_id} is not in SSM — setting it up")
    step("create the role",
         lambda: iam.create_role(
             RoleName=SSM_ROLE,
             AssumeRolePolicyDocument=trust,
             Description="Lets the vendorsourcing box register with SSM"))
    step("attach AmazonSSMManagedInstanceCore",
         lambda: iam.attach_role_policy(RoleName=SSM_ROLE, PolicyArn=SSM_POLICY))
    step("create the instance profile",
         lambda: iam.create_instance_profile(InstanceProfileName=SSM_ROLE))
    step("put the role in the profile",
         lambda: iam.add_role_to_instance_profile(
             InstanceProfileName=SSM_ROLE, RoleName=SSM_ROLE))

    # IAM is eventually consistent. Associating straight away fails with a
    # profile-not-found that only means the account has not caught up yet.
    time.sleep(10)

    existing = ec2.describe_iam_instance_profile_associations(Filters=[
        {"Name": "instance-id", "Values": [instance_id]},
        {"Name": "state", "Values": ["associating", "associated"]},
    ])["IamInstanceProfileAssociations"]

    if existing:
        arn = existing[0]["IamInstanceProfile"]["Arn"]
        name = arn.rsplit("/", 1)[-1]
        print(f"    it already has a profile: {name}")

        if not arn.endswith(f"/{SSM_ROLE}"):
            # Do NOT replace it — something else may rely on that profile,
            # and swapping it could break whatever set the box up.
            #
            # But attaching one more managed policy to the role inside it is
            # purely additive: it grants the agent permission to register and
            # takes nothing away. An earlier version stopped here and told
            # the operator to do this by hand, then waited five minutes for
            # an agent that was never going to get credentials. Stopping was
            # the right caution about the profile and the wrong conclusion
            # about the policy.
            try:
                roles = iam.get_instance_profile(
                    InstanceProfileName=name)["InstanceProfile"]["Roles"]
            except ClientError as e:
                print("    could not read it: "
                      f"{e.response['Error'].get('Message','')}")
                print(f"    Attach {SSM_POLICY} to its role by hand.")
                return False

            if not roles:
                print("    that profile holds no role, so nothing can be")
                print("    granted through it. Attach a role to it, or")
                print(f"    associate {SSM_ROLE} instead.")
                return False

            for r in roles:
                step(f"attach the policy to {r['RoleName']}",
                     lambda rn=r["RoleName"]: iam.attach_role_policy(
                         RoleName=rn, PolicyArn=SSM_POLICY))
    else:
        try:
            ec2.associate_iam_instance_profile(
                InstanceId=instance_id,
                IamInstanceProfile={"Name": SSM_ROLE})
            print("    associated it with the instance")
        except ClientError as e:
            print("    could not associate it: "
                  f"{e.response['Error'].get('Message','')}")
            return False

    # The agent retries registration on its own, but not instantly.
    print("  waiting for the agent to register (up to 5 minutes)")
    for i in range(30):
        time.sleep(10)
        if (info := ssm_status(instance_id)) and info.get("PingStatus") == "Online":
            print(f"    online after {(i + 1) * 10}s")
            return True
        if i % 3 == 2:
            print(f"    {(i + 1) * 10}s…")
    return False


def check_ssm(instance_id: str) -> None:
    """Fail early and clearly if the agent is not talking to AWS — or fix it.

    Without this the first SendCommand fails with InvalidInstanceId, which
    reads like a wrong instance id rather than what it actually means: the
    agent is not running, or the instance has no role letting it register.
    """
    info = ssm_status(instance_id)

    if not info:
        if ensure_ssm_role(instance_id):
            info = ssm_status(instance_id)

    if not info:
        sys.exit(
            f"\n{instance_id} still does not appear in SSM.\n\n"
            "  The role is in place, so what is usually left is:\n"
            "    - the ssm-agent is not installed or not running\n"
            "    - no route out to the SSM endpoints (a private subnet with\n"
            "      no NAT, or egress rules blocking ssm.*.amazonaws.com)\n\n"
            "  From your laptop:\n"
            "    ssh -i ~/.ssh/vendorsourcing.pem ubuntu@app.minimaxproperties.com \\\n"
            "      'sudo snap install amazon-ssm-agent --classic; \\\n"
            "       sudo snap start amazon-ssm-agent'")

    print(f"  ssm agent {info.get('AgentVersion','?')}  "
          f"ping {info.get('PingStatus','?')}  "
          f"platform {info.get('PlatformName','?')}")


# ──────────────────────────────────────────────────────────────────────
# running things on the box
# ──────────────────────────────────────────────────────────────────────
def run_remote(instance_id: str, lines: list[str], label: str,
               timeout: int = 1800, check: bool = True) -> tuple[int, str]:
    """Run a shell script on the box and stream back what it said.

    Commands run as root under SSM. Anything touching the checkout is dropped
    to APP_USER instead — npm ci as root leaves root-owned files in a tree
    that user otherwise owns, and the next deploy then fails on permissions
    in a way that looks nothing like its cause.
    """
    ssm = boto3.client("ssm", region_name=REGION)
    script = "\n".join(lines)

    # SSM runs this with /bin/sh. On Ubuntu that is dash, which has no
    # pipefail, so `set -o pipefail` aborts on line 1 with "Illegal option"
    # before anything runs. Rewritten here rather than trusted to every
    # caller: the constraint belongs with the function that knows about it.
    # Anything needing bash goes through as_app(), which runs `bash -lc`.
    script = script.replace("set -euo pipefail", "set -eu")

    print(f"\n\033[1m── {label}\033[0m")
    try:
        cmd = ssm.send_command(
            InstanceIds=[instance_id],
            DocumentName="AWS-RunShellScript",
            Parameters={"commands": [script],
                        "executionTimeout": [str(min(timeout, 172800))]},
            TimeoutSeconds=60,
            Comment=label[:100],
        )["Command"]["CommandId"]
    except ClientError as e:
        sys.exit(f"SendCommand failed: {e}")

    deadline = time.time() + timeout
    while True:
        time.sleep(3)
        try:
            inv = ssm.get_command_invocation(CommandId=cmd, InstanceId=instance_id)
        except ssm.exceptions.InvocationDoesNotExist:
            continue
        if inv["Status"] not in ("Pending", "InProgress", "Delayed"):
            break
        if time.time() > deadline:
            ssm.cancel_command(CommandId=cmd, InstanceIds=[instance_id])
            sys.exit(f"{label}: timed out after {timeout}s")

    out = (inv.get("StandardOutputContent") or "").rstrip()
    err = (inv.get("StandardErrorContent") or "").rstrip()
    for line in out.split("\n"):
        if line:
            print("  " + line)
    if err:
        print("  \033[33m-- stderr --\033[0m")
        for line in err.split("\n"):
            if line:
                print("  " + line)

    # SSM truncates inline output at 24KB. Say so rather than letting someone
    # conclude the script stopped where the text stops.
    if len(out) >= 24_000:
        print("  \033[33m(output truncated by SSM at 24KB)\033[0m")

    code = inv.get("ResponseCode", -1)
    if check and inv["Status"] != "Success":
        sys.exit(f"\n{label}: {inv['Status']} (exit {code})")
    return code, out


def as_app(*cmds: str, args: str = "") -> str:
    """One command string, run as the app user.

    Commands are joined with && so the chain stops at the first failure —
    `bash -lc` does not inherit the outer `set -e`.

    `args` is appended as positional parameters, so a value computed outside
    arrives as "$1" instead of being pasted into the script text. Pasting is
    how a commit sha with anything odd in it would become shell syntax, and
    it is also simply unreadable once it is three levels of quoting deep.
    """
    inner = " && ".join(cmds).replace("'", "'\\''")
    tail = f" _ {args}" if args else ""
    return f"sudo -u {APP_USER} -H bash -lc '{inner}'{tail}"


# ──────────────────────────────────────────────────────────────────────
# actions
# ──────────────────────────────────────────────────────────────────────
def target_sha() -> str:
    return os.environ.get("GITHUB_SHA", "").strip() or ""


def cmd_status(inst: dict) -> None:
    run_remote(inst["InstanceId"], [
        "set -u",
        f"cd {APP_DIR} 2>/dev/null || {{ echo 'no {APP_DIR}'; exit 1; }}",
        "echo '--- commit ---'",
        as_app(f"cd {APP_DIR}", "git log -1 --format='%h %cd %s' --date=short "
               "2>/dev/null || echo 'not a git checkout yet'"),
        f"cat {STATE} 2>/dev/null | sed 's/^/  state: /' || true",
        "echo",
        "echo '--- services ---'",
        *[f"printf '  %-28s %s\\n' {s} \"$(systemctl is-active {s} 2>/dev/null)\""
          for s in SERVICES],
        "echo",
        "echo '--- memory ---'",
        "free -m | sed 's/^/  /'",
        "swapon --show 2>/dev/null | sed 's/^/  /' || echo '  no swap'",
        "echo",
        "echo '--- disk ---'",
        "df -h / | sed 's/^/  /'",
    ], "status")


def cmd_plan(inst: dict) -> None:
    sha = target_sha()
    run_remote(inst["InstanceId"], [
        "set -u",
        "echo '--- running now ---'",
        as_app(f"cd {APP_DIR}", "git log -1 --format='  %H%n  %cd %s' --date=iso "
               "2>/dev/null || echo '  (not a git checkout — run bootstrap-box.sh)'"),
        "echo",
        f"echo '--- would deploy ---'",
        f"echo '  {sha or '(no GITHUB_SHA — would take the branch tip)'}'",
        "echo",
        "echo '--- what would change ---'",
        as_app(f"cd {APP_DIR}",
               "git fetch --quiet origin 2>/dev/null || true",
               f"git --no-pager diff --stat HEAD..{sha or 'origin/' + BRANCH} "
               "2>/dev/null || echo '  (cannot diff yet)'"),
        "echo",
        "echo 'Nothing was changed.'",
    ], "plan")


def cmd_deploy(inst: dict, sha: str) -> None:
    skip = "1" if CFG.get("skip_tests_on_box", True) else "0"
    ref = sha or f"origin/{BRANCH}"

    run_remote(inst["InstanceId"], [
        "set -eu",

        # Record what is running BEFORE touching anything, so --rollback has
        # a real previous deploy to return to rather than a guess from the log.
        f"prev=$({as_app(f'cd {APP_DIR}', 'git rev-parse HEAD 2>/dev/null')} || echo '')",
        f"echo \"  previous: ${{prev:-none}}\"",

        as_app(f"cd {APP_DIR}",
               "git fetch --quiet --prune origin",
               f"git checkout --quiet --force --detach {ref}",
               "git rev-parse HEAD | sed 's/^/  now at /'"),

        # The box's own deploy.sh stays the single source of truth for how a
        # deploy works. This only decides WHICH commit it runs against.
        f"echo '  running deploy.sh (SKIP_TESTS={skip})'",
        as_app(f"cd {APP_DIR}", f"SKIP_TESTS={skip} ./infra/scripts/deploy.sh"),

        f"new=$({as_app(f'cd {APP_DIR}', 'git rev-parse HEAD')})",
        f"printf 'prev=%s\\ncurrent=%s\\nat=%s\\n' \"$prev\" \"$new\" \"$(date -Is)\" "
        f"| sudo -u {APP_USER} tee {STATE} >/dev/null",
    ], f"deploy {ref[:12]}", timeout=2400)

    health(inst)

    # The gate. Everything above can succeed while the site is down — a bad
    # migration, a service that starts and exits, a config the new build
    # rejects. A deploy that cannot be reached afterwards is a failed deploy,
    # and the pipeline should say so rather than going green.
    print("\n\033[1m── is it actually up?\033[0m")
    if not public_health():
        sys.exit(
            "\nThe deploy finished but the site is not responding.\n\n"
            "  The new commit IS live on the box — this did not undo it.\n"
            "  To go back to what was running before:\n"
            "    Actions -> deploy -> Run workflow -> action: rollback\n\n"
            "  To see why first:\n"
            "    Actions -> deploy -> Run workflow -> service_logs: api")


def cmd_rollback(inst: dict) -> None:
    skip = "1" if CFG.get("skip_tests_on_box", True) else "0"

    # The guard runs in the outer (root) shell under `set -e`, and the commit
    # is handed to the inner shell as "$1". Reading the state file inside an
    # && chain meant a missing value could only be caught with a || block in
    # the middle of that chain, which is exactly the kind of precedence that
    # reads fine and does the wrong thing.
    run_remote(inst["InstanceId"], [
        "set -eu",
        f"[ -f {STATE} ] || {{ echo 'No {STATE} — nothing has been deployed by "
        "this workflow yet, so there is no previous commit to go back to.'; "
        "exit 1; }",
        f"prev=$(grep '^prev=' {STATE} | cut -d= -f2)",
        '[ -n "${prev:-}" ] || { echo "No previous commit recorded."; exit 1; }',
        'echo "  rolling back to $prev"',

        # Fetch on its own: a network blip should not stop a rollback to a
        # commit the box already has.
        as_app(f"cd {APP_DIR}", "git fetch --quiet --prune origin") + " || true",

        as_app(f"cd {APP_DIR}",
               'git checkout --quiet --force --detach "$1"',
               "git rev-parse HEAD | sed 's/^/  now at /'",
               args='"$prev"'),

        as_app(f"cd {APP_DIR}", f"SKIP_TESTS={skip} ./infra/scripts/deploy.sh"),
    ], "rollback", timeout=2400)

    health(inst)
    print("\n\033[1m── is it actually up?\033[0m")
    if not public_health():
        sys.exit("\nRolled back, but the site is still not responding. "
                 "Check the logs:\n"
                 "    Actions -> deploy -> Run workflow -> service_logs: api")


def cmd_logs(inst: dict, which: str) -> None:
    name = which if which.startswith("vendorsourcing-") else f"vendorsourcing-{which}"
    run_remote(inst["InstanceId"], [
        "set -u",
        f"journalctl -u {name} -n 200 --no-pager 2>/dev/null "
        f"|| echo 'no unit called {name}'",
    ], f"logs {name}", check=False)


def cmd_power(inst: dict, on: bool) -> None:
    verb = "start" if on else "stop"
    run_remote(inst["InstanceId"], [
        "set -u",
        *[f"sudo systemctl {verb} {s} && echo '  {verb}ed {s}'" for s in SERVICES],
        *[f"printf '  %-28s %s\\n' {s} \"$(systemctl is-active {s})\""
          for s in SERVICES],
    ], verb, check=False)


def public_health(wait: int = 180) -> bool:
    """Is the site actually up, checked from here?

    This matters more than the loopback probe below. The runner sits outside
    AWS, so it reaches the site the way a person does — through DNS, the
    proxy, the certificate, all of it. The box cannot do that: AWS does not
    hairpin, so curling the public address from the instance times out even
    when everything is fine.

    Retried, because the API has just restarted and a connection refused in
    the first few seconds means nothing.
    """
    url = CFG.get("health_url")
    if not url:
        print("  no health_url in config.json — skipping")
        return True

    print(f"  checking {url} from here")
    interval = 5
    deadline = time.time() + wait
    # Bounded by attempts as well as by the clock. A loop whose only exit is
    # elapsed time spins if sleep ever does nothing, and a CI step that spins
    # burns the job's whole timeout before saying anything.
    max_tries = max(1, wait // interval + 2)
    last = "no attempt"
    attempt = 0
    while time.time() < deadline and attempt < max_tries:
        attempt += 1
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": "vendorsourcing-ci"})
            with urllib.request.urlopen(req, timeout=10) as r:
                if 200 <= r.status < 300:
                    print(f"  HTTP {r.status} after {attempt} "
                          f"{'try' if attempt == 1 else 'tries'}")
                    return True
                last = f"HTTP {r.status}"
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
        except Exception as e:                     # URLError, timeouts, TLS
            last = f"{type(e).__name__}: {str(e)[:100]}"
        if attempt % 4 == 0:
            print(f"    still {last} — {int(deadline - time.time())}s left")
        time.sleep(interval)

    print(f"  never came back healthy. Last: {last}")
    return False


def health(inst: dict) -> None:
    """Checked over loopback from the box itself.

    deploy.sh warns about this in its own output: AWS does not hairpin, so
    curling the public address from the instance times out even when the site
    is perfectly fine from outside. Non-fatal — a failure here means the probe
    could not reach it, which is not the same as the service being down.
    """
    port_fallback = CFG.get("health_port_fallback", 3000)
    path = CFG.get("health_path", "/api/health")
    run_remote(inst["InstanceId"], [
        "set -u",
        f"cd {APP_DIR} || exit 0",
        "port=$(grep -E '^PORT=' .env 2>/dev/null | head -1 | cut -d= -f2 | tr -dc '0-9')",
        f'port="${{port:-{port_fallback}}}"',
        f'echo "  probing 127.0.0.1:$port{path}"',
        f'code=$(curl -s -o /dev/null -m 10 -w "%{{http_code}}" '
        f'"http://127.0.0.1:$port{path}" 2>/dev/null || echo 000)',
        'echo "  http $code"',
        'if [ "$code" = "000" ]; then',
        '  echo "  000 means this probe could not connect. That is not the same"',
        '  echo "  as the service being down: it may listen on a unix socket, or"',
        '  echo "  only behind the proxy. Check from your laptop instead:"',
        f'  echo "    curl -i https://app.minimaxproperties.com{path}"',
        'fi',
        *[f'printf "  %-28s %s\\n" {s} "$(systemctl is-active {s})"'
          for s in SERVICES],
    ], "health", check=False)


# ──────────────────────────────────────────────────────────────────────
def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--rollback", action="store_true")
    ap.add_argument("--stop", action="store_true")
    ap.add_argument("--start", action="store_true")
    ap.add_argument("--logs", metavar="SERVICE")
    args = ap.parse_args()

    print(f"region {REGION}  instance tag {CFG['instance_name']}")
    inst = require_instance()
    iid = inst["InstanceId"]
    print(f"  {iid}  {inst.get('InstanceType','?')}  "
          f"{inst.get('PublicIpAddress','no public ip')}")
    check_ssm(iid)

    if args.logs:
        cmd_logs(inst, args.logs)
    elif args.status:
        cmd_status(inst)
    elif args.plan:
        cmd_plan(inst)
    elif args.rollback:
        cmd_rollback(inst)
    elif args.stop:
        cmd_power(inst, on=False)
    elif args.start:
        cmd_power(inst, on=True)
    else:
        cmd_deploy(inst, target_sha())


if __name__ == "__main__":
    main()
