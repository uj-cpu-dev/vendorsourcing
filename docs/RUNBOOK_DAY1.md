# Day 1 runbook — finish the provisioning

~40 minutes. Steps 1–13 in order; step 14 is the gate.
Anything in `<angle brackets>` is a value you choose.

There are **four CHECKPOINTs**. Paste each one's output back to me — that's how
I verify rather than assume.

---

## 0 · Decisions (2 min)

| | value | notes |
|---|---|---|
| region | `us-east-1` | change consistently below if you prefer |
| domain | `<app.yourdomain.com>` | Caddy gets a cert for this; must be one you control DNS for |
| S3 bucket | `<yourco-vendorsourcing-backups>` | globally unique |
| your IP | `curl -s ifconfig.me` | SSH is locked to this |

Everything below assumes AWS CLI is configured with an admin profile.

---

## 1 · Backup bucket + IAM role

The instance gets an IAM role instead of AWS keys in `.env`. Keys on a box that
crawls the open internet are a bad trade.

```bash
export REGION=us-east-1
export BUCKET=<yourco-vendorsourcing-backups>

aws s3api create-bucket --bucket "$BUCKET" --region "$REGION"
aws s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration \
  "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"
aws s3api put-bucket-versioning --bucket "$BUCKET" \
  --versioning-configuration Status=Enabled

cat > /tmp/trust.json <<'EOF'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}
EOF
aws iam create-role --role-name vendorsourcing-ec2 \
  --assume-role-policy-document file:///tmp/trust.json

cat > /tmp/policy.json <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:PutObject","s3:GetObject","s3:DeleteObject"],
  "Resource":"arn:aws:s3:::${BUCKET}/*"},
 {"Effect":"Allow","Action":["s3:ListBucket"],"Resource":"arn:aws:s3:::${BUCKET}"},
 {"Effect":"Allow","Action":["cloudwatch:PutMetricData"],"Resource":"*"}]}
EOF
aws iam put-role-policy --role-name vendorsourcing-ec2 \
  --policy-name vendorsourcing --policy-document file:///tmp/policy.json

aws iam create-instance-profile --instance-profile-name vendorsourcing-ec2
aws iam add-role-to-instance-profile \
  --instance-profile-name vendorsourcing-ec2 --role-name vendorsourcing-ec2
```

---

## 2 · Security group

Port 80 is **required** — Caddy uses it for the ACME challenge. 5432 is
deliberately absent; Postgres binds to localhost only.

```bash
# -4 is REQUIRED. On a dual-stack machine plain `curl ifconfig.me` returns your
# IPv6 address, the rule is then built with an IPv6 range, the instance has no
# IPv6 address, and SSH times out with no useful error. Cost us an hour.
export MYIP=$(curl -4 -s ifconfig.me)
[ -z "$MYIP" ] && echo "No IPv4 egress — use SSM Session Manager instead (see Troubleshooting)"
export VPC=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true \
  --query 'Vpcs[0].VpcId' --output text)

export SG=$(aws ec2 create-security-group --group-name vendorsourcing \
  --description "vendor sourcing app" --vpc-id "$VPC" \
  --query GroupId --output text)

aws ec2 authorize-security-group-ingress --group-id "$SG" \
  --ip-permissions \
  "IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=${MYIP}/32,Description=ssh-admin}]" \
  "IpProtocol=tcp,FromPort=80,ToPort=80,IpRanges=[{CidrIp=0.0.0.0/0,Description=acme}]" \
  "IpProtocol=tcp,FromPort=443,ToPort=443,IpRanges=[{CidrIp=0.0.0.0/0,Description=https}]"

echo "SG=$SG  VPC=$VPC"
```

---

## 3 · Launch the instance

t4g.medium is **arm64**, so the AMI must be arm64 — pulled from SSM so it's
always current.

```bash
export AMI=$(aws ssm get-parameter --region "$REGION" \
  --name /aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id \
  --query 'Parameter.Value' --output text)

aws ec2 create-key-pair --key-name vendorsourcing \
  --query KeyMaterial --output text > ~/.ssh/vendorsourcing.pem
chmod 600 ~/.ssh/vendorsourcing.pem

export IID=$(aws ec2 run-instances \
  --image-id "$AMI" --instance-type t4g.medium \
  --key-name vendorsourcing --security-group-ids "$SG" \
  --iam-instance-profile Name=vendorsourcing-ec2 \
  --block-device-mappings \
    'DeviceName=/dev/sda1,Ebs={VolumeSize=30,VolumeType=gp3,DeleteOnTermination=true}' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=vendorsourcing}]' \
  --metadata-options 'HttpTokens=required' \
  --query 'Instances[0].InstanceId' --output text)

# Termination protection — this box holds the harvest.
aws ec2 modify-instance-attribute --instance-id "$IID" --disable-api-termination
echo "IID=$IID"
```

---

## 4 · Database volume (separate from root)

Root gets replaced when an instance is rebuilt. The database must not be on it.

```bash
export AZ=$(aws ec2 describe-instances --instance-ids "$IID" \
  --query 'Reservations[0].Instances[0].Placement.AvailabilityZone' --output text)

export VOL=$(aws ec2 create-volume --availability-zone "$AZ" \
  --size 30 --volume-type gp3 --encrypted \
  --tag-specifications 'ResourceType=volume,Tags=[{Key=Name,Value=vendorsourcing-pgdata}]' \
  --query VolumeId --output text)

aws ec2 wait volume-available --volume-ids "$VOL"
aws ec2 attach-volume --volume-id "$VOL" --instance-id "$IID" --device /dev/sdf
echo "VOL=$VOL"
```

Snapshot policy (free service; you pay only snapshot storage):

```bash
cat > /tmp/dlm.json <<EOF
{"ResourceTypes":["VOLUME"],"TargetTags":[{"Key":"Name","Value":"vendorsourcing-pgdata"}],
 "Schedules":[{"Name":"daily","CreateRule":{"Interval":24,"IntervalUnit":"HOURS","Times":["07:00"]},
 "RetainRule":{"Count":14},"CopyTags":true}]}
EOF
aws dlm create-lifecycle-policy \
  --execution-role-arn "arn:aws:iam::$(aws sts get-caller-identity --query Account --output text):role/AWSDataLifecycleManagerDefaultRole" \
  --description "vendorsourcing pgdata" --state ENABLED \
  --policy-details file:///tmp/dlm.json
```

*If that errors about the role, run `aws dlm create-default-role` first.*

---

## 5 · Elastic IP + DNS

**Do this before step 7.** Caddy cannot get a certificate until the domain
resolves to the box.

> **Use a subdomain — `app.yourdomain.com`.** Do not point an apex domain that
> already serves anything at this instance. If the apex is parked or hosts a
> site, leave it and its `www` record completely alone; the app lives only on
> the subdomain. Editing the apex is how you take a live site down.

```bash
export EIP=$(aws ec2 allocate-address --domain vpc --query AllocationId --output text)
aws ec2 associate-address --instance-id "$IID" --allocation-id "$EIP"
aws ec2 describe-instances --instance-ids "$IID" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' --output text
```

Create an **A record** for `<app.yourdomain.com>` pointing at that IP. Then
wait for it:

```bash
dig +short <app.yourdomain.com>     # must return the IP before you continue
```

### CHECKPOINT 1 — paste me

```bash
echo "region=$REGION az=$AZ instance=$IID sg=$SG vol=$VOL"
dig +short <app.yourdomain.com>
```

---

## 6 · Copy the code up

```bash
export HOST=<app.yourdomain.com>
ssh -i ~/.ssh/vendorsourcing.pem ubuntu@$HOST 'sudo mkdir -p /opt/vendorsourcing && sudo chown ubuntu:ubuntu /opt/vendorsourcing'
# from the folder containing db/ infra/ .env.example
rsync -av -e "ssh -i ~/.ssh/vendorsourcing.pem" \
  db infra .env.example ubuntu@$HOST:/opt/vendorsourcing/
```

---

## 7 · Bootstrap

```bash
ssh -i ~/.ssh/vendorsourcing.pem ubuntu@$HOST
lsblk        # find the 30G volume with no mountpoint — usually nvme1n1
sudo bash /opt/vendorsourcing/infra/bootstrap.sh /dev/nvme1n1 <app.yourdomain.com>
```

Installs Docker, Node 22, Caddy; formats and mounts the DB volume by UUID
(nvme names aren't stable across reboots); installs systemd units and cron.
The app services are installed but **not started** — they need Day 2–3 code.

---

## 8 · Secrets

```bash
cd /opt/vendorsourcing
cp .env.example .env
openssl rand -base64 32   # -> POSTGRES_PASSWORD
openssl rand -base64 32   # -> APP_PASSWORD (used in APP_DATABASE_URL)
openssl rand -base64 48   # -> JWT_SECRET
nano .env
```

Set `POSTGRES_PASSWORD`, both connection strings, `JWT_SECRET`,
`GOOGLE_PLACES_API_KEY`, `APP_DOMAIN`, `BACKUP_S3_BUCKET`, `AWS_REGION`.
Leave `MONTHLY_QUERY_BUDGET=1000` and `TEMPLATES_PER_PASS=2`.

```bash
chmod 600 .env
```

The Google key goes here and nowhere else. Not in the repo, not to me.

---

## 9 · Start Postgres

`docker-compose.yml` must sit at the **project root**, not in `infra/` —
Compose resolves `.env` relative to the compose file, and every script in
`infra/scripts` calls `docker compose` from the project root.

```bash
cd /opt/vendorsourcing
[ -f infra/docker-compose.yml ] && mv infra/docker-compose.yml .   # older packages
docker compose up -d
docker compose ps                       # db should be healthy
```

**`permission denied ... /var/run/docker.sock`** means the `docker` group
bootstrap added you to hasn't applied yet. Log out, log back in, retry.

Confirm it initialised on the right disk before going further:

```bash
sudo ls /mnt/pgdata | head             # expect base, pg_wal, PG_VERSION
```

An empty `/mnt/pgdata` means Postgres wrote to the root volume. Fix that now,
not after the ZIP load.

---

## 10 · Migrate

Must come **before** setting the `app` role password — migration 009 is what
creates that role.

```bash
set -a; . ./.env; set +a
chmod +x infra/scripts/*.sh
./infra/scripts/migrate.sh
```

Expect ten `applying` lines and `applied | 10`.

---

## 11 · Give the `app` role a password

009 created the role with no password; it needs one to log in.

```bash
docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing \
  -c "alter role app with password '<APP_PASSWORD>';"
```

Use the same value as in `APP_DATABASE_URL`. Generate with
`openssl rand -hex 32` — base64 output contains `+`, `/` and `=`, which are
invalid unencoded in a connection URL and fail later as an auth error.

`ERROR: role "app" does not exist` means step 10 hasn't run.

---

## 12 · Load the ZIP table

```bash
./infra/scripts/load-zips.sh
```

Expect ~41,000 rows, 50-odd states, ~19,000 distinct towns. The script aborts
below 30,000 rather than load a truncated file.

---

## 13 · Seed your organisation and admin user

```bash
docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing <<'SQL'
insert into organisations (name) values ('<Your Company>') returning id;
SQL
```

Take that UUID:

```bash
docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing <<'SQL'
insert into users (org_id, email, password_hash, role)
values ('<ORG_UUID>', '<you@company.com>', 'PLACEHOLDER', 'admin');

insert into settings (org_id, key, value) values
  ('<ORG_UUID>','monthly_query_budget','1000'),
  ('<ORG_UUID>','templates_per_pass','2'),
  ('<ORG_UUID>','service_radius_miles','25'),
  ('<ORG_UUID>','monthly_email_target','1000');
SQL
```

`PLACEHOLDER` is fine — Day 2 replaces it with a real argon2 hash when I build
the auth flow.

---

## 14 · CHECKPOINT 2 — the Day 1 gate

```bash
cd /opt/vendorsourcing && set -a && . ./.env && set +a
docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing <<'SQL'
select count(*) as zips, count(distinct state_code) as states,
       count(distinct (lower(city), state_code)) as towns from zip_codes;
select * from resolve_place('98022');
select * from estimate_coverage((select id from organisations limit 1), '56560');
select add_coverage((select id from organisations limit 1), '56560', 25);
select city, state_code, allowed_states, population
  from towns order by priority desc;
select count(*) as town_trades from town_trades;
SQL
curl -sI https://<app.yourdomain.com> | head -1
```

**Pass looks like:** ~41,000 ZIPs · `resolve_place('98022')` → Enumclaw WA ·
Moorhead's `allowed_states` = `{MN,ND}` with Fargo and West Fargo present ·
`town_trades` = towns × 20 · Caddy returning a status line over HTTPS.

Paste the whole output back.

---

## 15 · Google key — verify it actually works

One Enterprise call, ~$0.035, and worth it four days before Day 5:

```bash
curl -s -X POST 'https://places.googleapis.com/v1/places:searchText' \
  -H 'Content-Type: application/json' \
  -H "X-Goog-Api-Key: $GOOGLE_PLACES_API_KEY" \
  -H 'X-Goog-FieldMask: places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.businessStatus' \
  -d '{"textQuery":"plumber in Moorhead, MN","pageSize":5}' | head -40
```

Real results = key is correct. A 403 mentioning *blocked* or *restricted*
means API restrictions don't include **Places API (New)** — it's listed
separately from the legacy "Places API", and only appears once enabled in
Library. Paste any error and I'll decode it.

### CHECKPOINT 3 — paste me
That response (or the error), plus:

```bash
aws budgets describe-budgets --account-id $(aws sts get-caller-identity --query Account --output text) \
  --query 'Budgets[].BudgetName' --output text
```

A $25 budget alert should exist. If not, create one in Billing → Budgets before
Day 5 — a loop bug is a billing incident, not an error message.

---

## 16 · Prove the backup works

```bash
./infra/scripts/backup.sh
aws s3 ls s3://$BACKUP_S3_BUCKET/db/
```

### CHECKPOINT 4 — paste me
The `s3 ls` output. A backup nobody has run is a hypothesis; Day 10 does the
full restore drill.

---

---

## Troubleshooting — SSH times out

Everything below assumes `Operation timed out` (no response), not
`Connection refused` (something answered).

**1. Confirm the basics in one block.** Doesn't depend on shell variables
surviving from earlier steps:

```bash
REGION=us-east-1
IID=$(aws ec2 describe-instances --region $REGION \
  --filters Name=tag:Name,Values=vendorsourcing \
            Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query 'Reservations[].Instances[].InstanceId' --output text)
SG=$(aws ec2 describe-instances --region $REGION --instance-ids $IID \
  --query 'Reservations[0].Instances[0].SecurityGroups[0].GroupId' --output text)

aws ec2 describe-instances --region $REGION --instance-ids $IID \
  --query 'Reservations[0].Instances[0].{state:State.Name,publicIp:PublicIpAddress,
           subnet:SubnetId,vpc:VpcId,sg:SecurityGroups[0].GroupId}' --output table

# BOTH address families — an IPv4-only query hides an IPv6-only rule
aws ec2 describe-security-groups --region $REGION --group-ids $SG \
  --query 'SecurityGroups[0].IpPermissions[?FromPort==`22`]' --output json

echo "your IPv4: $(curl -4 -s ifconfig.me)"
echo "your IPv6: $(curl -6 -s ifconfig.me)"
dig +short app.yourdomain.com @1.1.1.1
```

**2. Read it:**

| symptom | cause | fix |
|---|---|---|
| port 22 has `Ipv6Ranges` but empty `IpRanges` | `curl ifconfig.me` returned IPv6; the instance is IPv4-only | add the `curl -4` address, below |
| SG CIDR ≠ your current IPv4 | address rotated (VPN, hotspot, dynamic IP) | same fix |
| `publicIp` is null | subnet doesn't auto-assign | associate the Elastic IP |
| no `0.0.0.0/0 -> igw-*` route | private subnet | relaunch in a public subnet |
| DNS ≠ Elastic IP | record not added or not propagated | wait / recheck Namecheap |

```bash
aws ec2 authorize-security-group-ingress --region $REGION --group-id $SG \
  --protocol tcp --port 22 --cidr $(curl -4 -s ifconfig.me)/32
ssh -4 -i ~/.ssh/vendorsourcing.pem ubuntu@app.yourdomain.com
```

**3. If `curl -4` is empty, or your network blocks outbound 22**, skip SSH
entirely — SSM connects outbound from the instance:

```bash
aws iam attach-role-policy --role-name vendorsourcing-ec2 \
  --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
sleep 120
aws ssm describe-instance-information --region $REGION \
  --query 'InstanceInformationList[].{id:InstanceId,ping:PingStatus}' --output table
aws ssm start-session --region $REGION --target $IID
```

On SSM, replace the `rsync` in step 6 with the bucket the instance role can
already read:

```bash
# from your machine
aws s3 cp --recursive db  s3://$BUCKET/deploy/db/
aws s3 cp --recursive infra s3://$BUCKET/deploy/infra/
aws s3 cp .env.example s3://$BUCKET/deploy/
# in the SSM session
sudo mkdir -p /opt/vendorsourcing && sudo chown ubuntu:ubuntu /opt/vendorsourcing
aws s3 cp --recursive s3://$BUCKET/deploy/ /opt/vendorsourcing/
```

---

## What I do next

With CHECKPOINT 2 green, Day 1 is closed and Day 2 (auth) starts against your
real database. I'll need from you at that point only: the email address for
your admin login.

Still outstanding for **Day 4**, no rush until Wednesday: the full region list,
and the property extract (city/state/ZIP is enough).
