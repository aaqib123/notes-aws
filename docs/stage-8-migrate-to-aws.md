# Stage 8: Migrate to AWS

## Goal

By the end of this stage, the whole app runs on AWS. Your notes are in a managed Postgres database that backs itself up and that nobody can reach from the internet. Attached files are in S3, no AWS access key is stored on any server, and two API servers in different data centers share the work. Then you delete everything again, so it stops costing money. Expect this stage to take a full day, or a few evenings.

**This stage costs money.** Everything below together costs roughly $0.11 an hour in the `us-east-1` region, so about $3 a day, or $80 a month if you forget about it. New AWS accounts usually start with free credits that cover this. Prices change, so check the [AWS Pricing Calculator](https://calculator.aws/) first. When you stop for the day, run the clean-up in Step 10: with these commands, you can rebuild everything in about an hour.

### Read alongside

The “Log in JSON” section and the production checklist of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication) both apply here: production mode, a secret kept in a secret store, JSON logs, trusting the load balancer, and a health check that points at the readiness endpoint. For the database, skim [best practices for Amazon RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_BestPractices.html).

## Concepts

### What replaces what

| On your laptop | On AWS | What changes in the code |
| --- | --- | --- |
| The Postgres container | **Amazon RDS** | Nothing: only `DATABASE_URL` changes |
| MiniStack | **Amazon S3** | Nothing: leave out `S3_ENDPOINT` and the keys |
| nginx | **Application Load Balancer** (ALB) | Nothing |
| Two API containers | Two **EC2** servers, each running one container | JSON logs |
| Redis and Kafka containers | The same containers on a third EC2 server | Nothing |
| `api/.env` | **Parameter Store**, for the secrets | Nothing |
| `docker compose logs` | **CloudWatch Logs** | Nothing |
| Images built on your laptop | **ECR**, a private image registry | Nothing |

```mermaid
flowchart TD
    you["You"] -->|HTTP, port 80| alb["Application Load Balancer"]
    alb -->|port 3000| api1["API server 1<br/>us-east-1a"]
    alb -->|port 3000| api2["API server 2<br/>us-east-1b"]
    api1 --> data["Data server<br/>Redis, Kafka, stats-consumer"]
    api2 --> data
    api1 -->|port 5432, TLS| db[("Amazon RDS<br/>private subnets")]
    api2 -->|port 5432, TLS| db
    data -->|port 5432, TLS| db
    api1 -->|IAM role| s3["Amazon S3"]
    api2 -->|IAM role| s3
```

### Regions, availability zones and VPCs

A **region** is a group of data centers, such as `us-east-1` in Virginia. Each region has several **availability zones** (AZs), which are separate buildings with their own power. Running one API server in each of two zones means a problem in one building doesn’t stop your app.

A **VPC** is your private network within a region, and a **subnet** is a part of it in one zone. Every account comes with a default VPC, which this lesson uses.

Whether a subnet is **public** or **private** depends on its **route table**, the list that says where traffic may go. A public subnet has a route to the internet. A private one doesn’t, so nothing in it can be reached from outside, even if somebody makes a mistake in a firewall rule. The default VPC has only public subnets, so you add two private ones for the database.

### A managed database

You could run the Postgres container on one of your servers, and that would be cheaper. **Amazon RDS** runs the same Postgres for you, and does the work that people tend to put off:

- **Backups.** It makes a copy every day and saves every change in between. You can go back to any second within that time, which is called **point-in-time recovery**.
- **Patches.** Small updates are installed for you, in a time window that you choose.
- **Monitoring.** Connections, free space and slow queries are in the console from the first minute.

What stays your job is everything inside the database: the tables, the migrations, the indexes, and the number of connections.

Two options are worth knowing, although this lesson doesn’t pay for them. **Multi-AZ** keeps an exact second copy in another zone and switches to it when the first one fails. It is for staying online. A **read replica** is a copy that answers queries, slightly behind the original. It is for getting faster. Neither replaces a backup, because a wrong `DELETE` is copied as faithfully as anything else.

### IAM roles

“Who may do what to which resource?” is answered on AWS by **IAM**. A **policy** is a JSON document that allows certain actions on certain resources, and everything it doesn’t mention is refused.

A **role** is an identity that a server can take on. AWS gives the server temporary keys for the role, replaces them every few hours, and the AWS SDK finds them by itself. There is no key to leak, copy or forget. This is why `StorageService` in Stage 3 leaves the credentials out when none are set.

**Least privilege** means each role gets only what it needs. The API’s role may use one bucket and read two secrets. The data server’s role can’t touch the bucket at all.

### Security groups

A **security group** is a firewall around a server, and everything incoming is blocked unless a rule allows it. A rule can name another security group instead of an address. “Allow port 3000 from the load balancer’s group” stays correct when servers come and go.

That gives you rings: you can reach only the load balancer, the load balancer can reach only the API, and only your own servers can reach the database, Redis and Kafka.

### User data

You could log in to each server and set it up by hand, but the next one would then be slightly different. **User data** is a script that EC2 runs once, when a server first starts. The script is in git, so every server is built the same way, and replacing one is easier than repairing it.

## Steps

All paths are relative to `notes-aws/`, and so are all commands. Start from a finished, tagged Stage 6 or 7. Install the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), version 2.32 or later, and check it with `aws --version`.

Use **one Git Bash or WSL terminal** for all steps, because later commands use variables set by earlier ones. If you close it, run the block at the start of Step 2 again, and the lookup block in Troubleshooting.

### Step 1: Secure your account

Do this part in the browser:

1. Create an account at [aws.amazon.com](https://aws.amazon.com/). The email and password you choose belong to the **root user**, who can do anything, including closing the account.
2. Sign in as root, open **Security credentials** from the menu at the top right, and turn on **MFA** (multi-factor authentication).
3. Open **IAM**, then **Users**, and create a user for yourself, with console access. Attach the `AdministratorAccess` policy directly.
4. Sign out, sign in as the new user, and turn on MFA for it too. From now on, leave root alone.

Many guides tell you to create an access key for the CLI. You don’t need one. This opens your browser, and gives the CLI temporary credentials that expire by themselves:

```bash
aws login --region us-east-1
aws sts get-caller-identity
```

The second command shows who the CLI thinks you are. Check two things before you go on:

- **`Account` is the number of your own account**, which the console shows in the menu at the top right. On a work computer, other AWS credentials may already be set up, and they win over `aws login`. If you see any other number, stop: everything below would be created in, and later deleted from, somebody else’s account.
- **`Arn` ends in your user’s name**, not in `root`.

Next, set up a warning before you create anything that costs money. Replace the email address with your own:

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
aws budgets create-budget --account-id $ACCOUNT \
  --budget '{"BudgetName":"notes-aws","BudgetType":"COST","TimeUnit":"MONTHLY","BudgetLimit":{"Amount":"10","Unit":"USD"}}' \
  --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":50},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"you@example.com"}]}]'
```

You get an email when the month’s costs pass $5, which is 50% of $10. It is only a warning: nothing is switched off, and it can arrive several hours late.

### Step 2: Create the bucket

Set the variables that the rest of the lesson uses, then create a bucket. Bucket names are shared by all AWS customers, so yours includes your account number.

```bash
export AWS_REGION=us-east-1 AWS_PAGER="" MSYS_NO_PATHCONV=1
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET=notes-aws-$ACCOUNT
REGISTRY=$ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com
echo "Using account $ACCOUNT"   # must be your own
```

```bash
aws s3api create-bucket --bucket $BUCKET
aws s3api get-public-access-block --bucket $BUCKET
```

All four settings should be `true`. New buckets are private, and this one must stay that way. Your users reach their files only through the temporary links from Stage 3.

### Step 3: Build the network

Look up your default VPC and one of its public subnets in each of two zones. Then create two private subnets, with a route table that has no way out:

```bash
VPC=$(aws ec2 describe-vpcs --filters Name=is-default,Values=true \
  --query "Vpcs[0].VpcId" --output text)
subnet() { aws ec2 describe-subnets --query "Subnets[0].SubnetId" --output text \
  --filters Name=vpc-id,Values=$VPC Name=default-for-az,Values=true Name=availability-zone,Values=$1; }
SUBNET_A=$(subnet us-east-1a)
SUBNET_B=$(subnet us-east-1b)

private_subnet() { aws ec2 create-subnet --vpc-id $VPC --availability-zone $1 --cidr-block $2 \
  --tag-specifications "ResourceType=subnet,Tags=[{Key=Name,Value=notes-private}]" \
  --query Subnet.SubnetId --output text; }
PRIVATE_A=$(private_subnet us-east-1a 172.31.128.0/24)
PRIVATE_B=$(private_subnet us-east-1b 172.31.129.0/24)
ROUTES=$(aws ec2 create-route-table --vpc-id $VPC \
  --tag-specifications "ResourceType=route-table,Tags=[{Key=Name,Value=notes-private}]" \
  --query RouteTable.RouteTableId --output text)
aws ec2 associate-route-table --route-table-id $ROUTES --subnet-id $PRIVATE_A
aws ec2 associate-route-table --route-table-id $ROUTES --subnet-id $PRIVATE_B
aws ec2 describe-route-tables --route-table-ids $ROUTES --query "RouteTables[0].Routes"
```

The last command shows one route, `172.31.0.0/16` to `local`: these subnets can talk to the rest of your VPC and to nothing else. If you see `InvalidSubnet.Conflict`, your VPC already uses that range, so pick another one, such as `172.31.130.0/24`.

Now the security groups:

```bash
group() { aws ec2 create-security-group --group-name $1 --description "$2" --vpc-id $VPC \
  --query GroupId --output text; }
ALB_SG=$(group notes-alb "Load balancer")
API_SG=$(group notes-api "API servers")
DATA_SG=$(group notes-data "Redis and Kafka")
DB_SG=$(group notes-db "Postgres")

# allow <port> <into this group> <from this group>
allow() { aws ec2 authorize-security-group-ingress --protocol tcp --port $1 --group-id $2 --source-group $3; }
allow 3000 $API_SG $ALB_SG
allow 6379 $DATA_SG $API_SG
allow 9094 $DATA_SG $API_SG
allow 5432 $DB_SG $API_SG
allow 5432 $DB_SG $DATA_SG

MY_IP=$(curl -s https://checkip.amazonaws.com)
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 80 --cidr $MY_IP/32
```

The load balancer accepts requests **only from your own address**. That is deliberate. Without a domain name you can’t have HTTPS yet, so passwords travel unencrypted, and this app shouldn’t be open to the world like that. The last section explains what to do before you open it up.

There is no rule for port 22 (SSH), because you don’t need one.

### Step 4: Create the database

RDS wants subnets in at least two zones, even for a single server, so that it can move the database if it ever has to. Look up the newest Postgres 17, and create the smallest instance:

```bash
aws rds create-db-subnet-group --db-subnet-group-name notes \
  --db-subnet-group-description "Private subnets" --subnet-ids $PRIVATE_A $PRIVATE_B
PG_VERSION=$(aws rds describe-db-engine-versions --engine postgres \
  --db-parameter-group-family postgres17 --query "DBEngineVersions[-1].EngineVersion" --output text)
DB_PASSWORD=$(node -p "require('crypto').randomBytes(24).toString('hex')")

aws rds create-db-instance --db-instance-identifier notes \
  --engine postgres --engine-version $PG_VERSION --db-instance-class db.t4g.micro \
  --allocated-storage 20 --storage-type gp3 --storage-encrypted \
  --db-name notes --master-username notes --master-user-password $DB_PASSWORD \
  --db-subnet-group-name notes --vpc-security-group-ids $DB_SG --no-publicly-accessible \
  --backup-retention-period 1 --no-multi-az --query DBInstance.DBInstanceStatus
aws rds wait db-instance-available --db-instance-identifier notes
```

The last line waits until the database is ready, which takes 5 to 10 minutes. `--backup-retention-period 1` keeps one day of backups. A real app would keep at least seven.

Now store the two secrets. The database address contains the password, so the whole address is a secret. The other one is a **new** JWT secret, because a secret from your laptop shouldn’t also protect a public server.

```bash
DB_HOST=$(aws rds describe-db-instances --db-instance-identifier notes \
  --query "DBInstances[0].Endpoint.Address" --output text)
aws ssm put-parameter --name /notes/database-url --type SecureString \
  --value "postgres://notes:$DB_PASSWORD@$DB_HOST:5432/notes?sslmode=verify-full&sslrootcert=/rds-ca.pem"
aws ssm put-parameter --name /notes/jwt-secret --type SecureString \
  --value "$(node -p "require('crypto').randomBytes(32).toString('base64')")"
unset DB_PASSWORD
```

`SecureString` means it is stored encrypted. The servers read it when they start, so it is never in git, in an image, or in your user data.

Look at the end of the address. RDS refuses connections without TLS, and `sslmode=verify-full` goes one step further: the client also checks that the certificate is genuine and belongs to this very server. Without that check, the traffic is encrypted, but you can’t be sure who is reading it at the other end. The certificate is signed by Amazon’s own authority, which your programs don’t know, so the servers download its certificate to `/rds-ca.pem`.

### Step 5: Write the roles

Create `infra/aws/trust-policy.json`. It says **who** may take on a role: EC2 servers.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "ec2.amazonaws.com" },
      "Action": "sts:AssumeRole"
    }
  ]
}
```

Create `infra/aws/api-policy.json`. It says **what** the API’s role may do. `ACCOUNT_ID` is filled in when you use the file. The first two rules are the ones from `infra/local/api-policy.json`, with the real bucket’s name.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListFiles",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::notes-aws-ACCOUNT_ID"
    },
    {
      "Sid": "ReadAndWriteFiles",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::notes-aws-ACCOUNT_ID/notes/*"
    },
    {
      "Sid": "ReadSecrets",
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": [
        "arn:aws:ssm:us-east-1:ACCOUNT_ID:parameter/notes/database-url",
        "arn:aws:ssm:us-east-1:ACCOUNT_ID:parameter/notes/jwt-secret"
      ]
    },
    {
      "Sid": "WriteLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:ACCOUNT_ID:log-group:/notes/api:*"
    }
  ]
}
```

`ListBucket` looks unnecessary, but it isn’t only for listing. Without it, S3 answers `403` instead of `404` for a file that doesn’t exist, because even that would be information. Your API relies on the `404` to say “not uploaded yet”.

Create `infra/aws/data-policy.json`. The data server needs the database, but never the files or the JWT secret, so its role can’t have them.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadDatabaseUrl",
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": "arn:aws:ssm:us-east-1:ACCOUNT_ID:parameter/notes/database-url"
    },
    {
      "Sid": "WriteLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:ACCOUNT_ID:log-group:/notes/stats-consumer:*"
    }
  ]
}
```

Create both roles. The two policies attached in the loop are ready-made by AWS: one lets the server download your images, and the other lets you run commands on it without SSH. An **instance profile** is the wrapper that connects a role to a server.

```bash
for NAME in api data; do
  aws iam create-role --role-name notes-$NAME \
    --assume-role-policy-document "$(cat infra/aws/trust-policy.json)"
  aws iam put-role-policy --role-name notes-$NAME --policy-name notes-$NAME \
    --policy-document "$(sed "s/ACCOUNT_ID/$ACCOUNT/g" infra/aws/$NAME-policy.json)"
  aws iam attach-role-policy --role-name notes-$NAME \
    --policy-arn arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly
  aws iam attach-role-policy --role-name notes-$NAME \
    --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
  aws iam create-instance-profile --instance-profile-name notes-$NAME
  aws iam add-role-to-instance-profile --instance-profile-name notes-$NAME --role-name notes-$NAME
done
```

Create the places where logs will go, and keep them for a week:

```bash
for NAME in api stats-consumer; do
  aws logs create-log-group --log-group-name /notes/$NAME
  aws logs put-retention-policy --log-group-name /notes/$NAME --retention-in-days 7
done
```

### Step 6: Build the images and push them

CloudWatch can search JSON logs by field, so make the API write them in production. In `api/src/main.ts`, add this import, and replace the line that creates the app:

```typescript
import { ConsoleLogger } from '@nestjs/common';
```

```typescript
const app = await NestFactory.create<NestNodeApplication>(AppModule, adapter, {
  // One JSON object per line in production, readable text everywhere else.
  logger: new ConsoleLogger({
    json: process.env.NODE_ENV === 'production',
    redact: ['authorization', 'password', 'accessToken', 'refreshToken'],
  }),
});
```

`redact` hides these fields if an object that contains them is ever logged. Logs are read by more people, and kept in more places, than your database.

Now create three image repositories, build the images, and push them:

```bash
for NAME in api migrate stats-consumer; do
  aws ecr create-repository --repository-name notes-$NAME --query repository.repositoryUri
done
aws ecr get-login-password | docker login --username AWS --password-stdin $REGISTRY

export DOCKER_DEFAULT_PLATFORM=linux/amd64
docker build -f api/Dockerfile -t $REGISTRY/notes-api .
docker build -f api/Dockerfile --target build -t $REGISTRY/notes-migrate .
docker build -f stats-consumer/Dockerfile -t $REGISTRY/notes-stats-consumer .
for NAME in api migrate stats-consumer; do docker push $REGISTRY/notes-$NAME; done
unset DOCKER_DEFAULT_PLATFORM
```

The `migrate` image is the first half of the API’s Dockerfile, as in Docker Compose. It has the migrations and the tools to run them, which the API’s own image leaves out.

`linux/amd64` matters if your laptop has an ARM processor, such as a recent Mac. The servers you create below have Intel or AMD processors.

### Step 7: Start the data server

Create `infra/aws/data-server.sh`. It starts the same containers as Docker Compose does on your laptop, and adds two small tools that you need in the next step.

```bash
#!/bin/bash
set -euo pipefail
REGISTRY=ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com

dnf install -y docker
systemctl enable --now docker

# Ask EC2 for this server's private address, which Kafka has to hand out to its clients.
TOKEN=$(curl -sf -X PUT http://169.254.169.254/latest/api/token \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 300")
IP=$(curl -sf http://169.254.169.254/latest/meta-data/local-ipv4 \
  -H "X-aws-ec2-metadata-token: $TOKEN")

# The database address, allowed by this server's IAM role, in a file that only root can read.
mkdir -p /opt/notes
curl -sf -o /opt/notes/rds-ca.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
DATABASE_URL=$(aws ssm get-parameter --region us-east-1 --name /notes/database-url \
  --with-decryption --query Parameter.Value --output text)
(umask 077; echo "DATABASE_URL=$DATABASE_URL" > /opt/notes/db.env)

docker network create notes

docker run -d --name redis --network notes --restart unless-stopped -p 6379:6379 \
  redis:8-alpine redis-server --save "" --maxmemory 64mb --maxmemory-policy allkeys-lru

docker run -d --name kafka --network notes --restart unless-stopped \
  -p 9094:9094 -v kafka-data:/var/lib/kafka/data \
  -e KAFKA_NODE_ID=1 \
  -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 \
  -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
  -e KAFKA_LISTENERS=INTERNAL://:9092,VPC://:9094,CONTROLLER://:9093 \
  -e KAFKA_ADVERTISED_LISTENERS=INTERNAL://kafka:9092,VPC://$IP:9094 \
  -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=INTERNAL:PLAINTEXT,VPC:PLAINTEXT,CONTROLLER:PLAINTEXT \
  -e KAFKA_INTER_BROKER_LISTENER_NAME=INTERNAL \
  -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
  -e KAFKA_AUTO_CREATE_TOPICS_ENABLE=false \
  -e KAFKA_LOG_DIRS=/var/lib/kafka/data \
  -e KAFKA_HEAP_OPTS="-Xms512m -Xmx512m" \
  apache/kafka:4.2.0

# Kafka needs a moment before it accepts commands.
until docker exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --if-not-exists --topic note-events --partitions 3; do
  sleep 3
done

aws ecr get-login-password --region us-east-1 |
  docker login --username AWS --password-stdin $REGISTRY
docker run -d --name stats-consumer --network notes --restart unless-stopped \
  --log-driver awslogs --log-opt awslogs-region=us-east-1 --log-opt awslogs-group=/notes/stats-consumer \
  --env-file /opt/notes/db.env -v /opt/notes/rds-ca.pem:/rds-ca.pem:ro \
  -e KAFKA_BROKERS=kafka:9092 \
  $REGISTRY/notes-stats-consumer

# "pg psql ..." and "pg pg_restore ..." run a Postgres tool against the database.
cat > /usr/local/bin/pg <<'END'
#!/bin/bash
docker run --rm -i --env-file /opt/notes/db.env -v /opt/notes/rds-ca.pem:/rds-ca.pem:ro \
  postgres:17-alpine sh -c '"$0" "$@" -d "$DATABASE_URL"' "$@"
END

# "migrate" downloads the newest migrations and applies them.
cat > /usr/local/bin/migrate <<END
#!/bin/bash
set -e
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin $REGISTRY
docker run --rm --pull always --env-file /opt/notes/db.env -v /opt/notes/rds-ca.pem:/rds-ca.pem:ro \
  $REGISTRY/notes-migrate npm run db:migrate
END
chmod +x /usr/local/bin/pg /usr/local/bin/migrate
```

Define two helpers, and start the server:

```bash
# server <name> <type> <security group> <subnet> <user data>
server() { aws ec2 run-instances --instance-type $2 --security-group-ids $3 --subnet-id $4 \
  --user-data "$5" --iam-instance-profile Name=$1 \
  --image-id resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
  --metadata-options HttpTokens=required,HttpPutResponseHopLimit=2 \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$1}]" \
  --query "Instances[0].InstanceId" --output text; }

# on_server <instance> <command>: runs a command there, as root, and prints what it says
on_server() {
  local ID=$(aws ssm send-command --instance-ids $1 --document-name AWS-RunShellScript \
    --parameters "$(node -p 'JSON.stringify({ commands: [process.argv[1]] })' "$2")" \
    --query Command.CommandId --output text)
  sleep 2
  aws ssm wait command-executed --command-id $ID --instance-id $1
  aws ssm get-command-invocation --command-id $ID --instance-id $1 \
    --query "[StandardOutputContent, StandardErrorContent]" --output text
}

DATA_ID=$(server notes-data t3.small $DATA_SG $SUBNET_A \
  "$(sed "s/ACCOUNT_ID/$ACCOUNT/g" infra/aws/data-server.sh)")
DATA_IP=$(aws ec2 describe-instances --instance-ids $DATA_ID \
  --query "Reservations[0].Instances[0].PrivateIpAddress" --output text)
echo "data: $DATA_ID ($DATA_IP)"
```

If this fails with `Invalid IAM Instance Profile`, wait 15 seconds and try again. New roles take a moment to reach every part of AWS.

`HttpPutResponseHopLimit=2` is easy to miss and hard to debug. The SDK gets the role’s temporary keys from a special address on the server. By default the answer may travel only one network step, and a container is one step further away. With a limit of 1, your API would report that it can’t find any credentials.

`on_server` uses **Systems Manager**, which reaches the server through an agent running on it. That is why no port has to be open. The server needs about three minutes to set itself up. Ask how it is doing until it says `status: done`:

```bash
on_server $DATA_ID "cloud-init status"
```

During the first minute you get an `InvalidInstanceId` error, because the agent hasn’t reported in yet. If it says `status: error`, look up the reason with `on_server $DATA_ID "tail -30 /var/log/cloud-init-output.log"`.

### Step 8: Move your data

Your database isn’t reachable from your laptop, and it should stay that way. So the notes travel in a file. With the containers running on your laptop (`docker compose up -d`), save everything except the statistics, which belong to the other service:

```bash
docker compose exec -T db pg_dump -U notes -Fc --no-owner --exclude-schema=stats notes > notes.dump
aws s3 cp notes.dump s3://$BUCKET/import/notes.dump
LINK=$(aws s3 presign s3://$BUCKET/import/notes.dump --expires-in 300)
on_server $DATA_ID "curl -sf '$LINK' | pg pg_restore --no-owner"
```

The data server’s role can’t read the bucket, and you don’t have to change that. The link carries **your** permission, for this one file, for five minutes. It is the same trick your API uses for attachments. Now delete both copies, because they contain everyone’s password hashes and notes:

```bash
rm notes.dump
aws s3 rm s3://$BUCKET/import/notes.dump
```

Then run the migrations. This is the **release step**: whenever you deploy a new version, push the new `migrate` image and run this once, before the new API starts.

```bash
on_server $DATA_ID "migrate"
on_server $DATA_ID "pg psql -c 'SELECT count(*) FROM notes'"
```

After copying your data there should be nothing left to migrate, because the list of applied migrations was in the file too. If you want to start with an empty database instead, skip the copying and run only `migrate`.

Why not let every API server run the migrations when it starts? Because two servers start at the same moment, and because a failed migration should stop a release, not leave you with servers that restart forever.

Now copy the attached files. MiniStack speaks the same language as S3, so the same tool reads from it. The first command runs in a container, which already has MiniStack’s keys, and the second sends the files to AWS with yours:

```bash
docker compose run --rm -v "$PWD/export:/export" --entrypoint aws setup-storage \
  s3 sync s3://notes-files /export
aws s3 sync ./export s3://$BUCKET
rm -rf ./export
aws s3 ls s3://$BUCKET --recursive --summarize | tail -3
```

### Step 9: Start the API behind a load balancer

Create `infra/aws/api-server.sh`. There is no `S3_ENDPOINT` and there are no S3 keys: this is the settings change that Stage 3 promised.

```bash
#!/bin/bash
set -euo pipefail
REGISTRY=ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com

dnf install -y docker
systemctl enable --now docker

mkdir -p /opt/notes
curl -sf -o /opt/notes/rds-ca.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem

# Allowed by this server's IAM role. Nothing secret is written in this script.
secret() {
  aws ssm get-parameter --region us-east-1 --name $1 --with-decryption --query Parameter.Value --output text
}
DATABASE_URL=$(secret /notes/database-url)
JWT_SECRET=$(secret /notes/jwt-secret)
export DATABASE_URL JWT_SECRET

aws ecr get-login-password --region us-east-1 |
  docker login --username AWS --password-stdin $REGISTRY
docker run -d --name api --hostname "$(hostname)" --restart unless-stopped \
  -p 3000:3000 -v /opt/notes/rds-ca.pem:/rds-ca.pem:ro \
  --log-driver awslogs --log-opt awslogs-region=us-east-1 --log-opt awslogs-group=/notes/api \
  -e DATABASE_URL \
  -e JWT_SECRET \
  -e S3_BUCKET=notes-aws-ACCOUNT_ID \
  -e S3_REGION=us-east-1 \
  -e REDIS_URL=redis://DATA_IP:6379 \
  -e KAFKA_BROKERS=DATA_IP:9094 \
  $REGISTRY/notes-api
```

Start one server in each zone:

```bash
API_DATA="$(sed "s/ACCOUNT_ID/$ACCOUNT/g; s/DATA_IP/$DATA_IP/g" infra/aws/api-server.sh)"
API_1=$(server notes-api t3.micro $API_SG $SUBNET_A "$API_DATA")
API_2=$(server notes-api t3.micro $API_SG $SUBNET_B "$API_DATA")
echo "api: $API_1 $API_2"
```

A **target group** is the list of servers behind the load balancer, along with their health check. It uses `/ready` rather than `/health`, for the reasons from Stage 4.

```bash
TARGETS=$(aws elbv2 create-target-group --name notes-api --protocol HTTP --port 3000 \
  --vpc-id $VPC --target-type instance --health-check-path /ready \
  --health-check-interval-seconds 10 --healthy-threshold-count 2 --unhealthy-threshold-count 2 \
  --query "TargetGroups[0].TargetGroupArn" --output text)
aws elbv2 modify-target-group-attributes --target-group-arn $TARGETS \
  --attributes Key=deregistration_delay.timeout_seconds,Value=15
aws ec2 wait instance-running --instance-ids $API_1 $API_2
aws elbv2 register-targets --target-group-arn $TARGETS --targets Id=$API_1 Id=$API_2

ALB=$(aws elbv2 create-load-balancer --name notes --type application \
  --subnets $SUBNET_A $SUBNET_B --security-groups $ALB_SG \
  --query "LoadBalancers[0].LoadBalancerArn" --output text)
aws elbv2 create-listener --load-balancer-arn $ALB --protocol HTTP --port 80 \
  --default-actions Type=forward,TargetGroupArn=$TARGETS

aws elbv2 wait load-balancer-available --load-balancer-arns $ALB
aws elbv2 wait target-in-service --target-group-arn $TARGETS
DNS=$(aws elbv2 describe-load-balancers --load-balancer-arns $ALB \
  --query "LoadBalancers[0].DNSName" --output text)
echo "http://$DNS"
```

The two `wait` lines can take a few minutes. When the address appears, both API servers have passed their readiness check, which means they reached the database with the secret from Parameter Store.

Work through the Checkpoint now, then save your work:

```bash
git add .
git commit -m "Stage 8: run on AWS"
git tag stage-8
git push origin main
git push origin stage-8
```

### Step 10: Delete everything

Do this as soon as you are finished for the day. The order matters, because AWS refuses to delete things that are still in use.

```bash
# Load balancer and servers: these cost money every hour
aws elbv2 delete-load-balancer --load-balancer-arn $ALB
aws elbv2 wait load-balancers-deleted --load-balancer-arns $ALB
aws elbv2 delete-target-group --target-group-arn $TARGETS
aws ec2 terminate-instances --instance-ids $DATA_ID $API_1 $API_2

# The database, **with every note in it**, and its backups
aws rds delete-db-instance --db-instance-identifier notes --skip-final-snapshot --delete-automated-backups \
  --query DBInstance.DBInstanceStatus
aws ec2 wait instance-terminated --instance-ids $DATA_ID $API_1 $API_2
aws rds wait db-instance-deleted --db-instance-identifier notes
aws rds delete-db-subnet-group --db-subnet-group-name notes

# The network, from the inside out
for GROUP in $DB_SG $DATA_SG $API_SG $ALB_SG; do aws ec2 delete-security-group --group-id $GROUP; done
for SUBNET in $PRIVATE_A $PRIVATE_B; do aws ec2 delete-subnet --subnet-id $SUBNET; done
aws ec2 delete-route-table --route-table-id $ROUTES

# Images, logs and secrets
for NAME in api migrate stats-consumer; do
  aws ecr delete-repository --repository-name notes-$NAME --force --query repository.repositoryName
done
for NAME in api stats-consumer; do aws logs delete-log-group --log-group-name /notes/$NAME; done
for NAME in database-url jwt-secret; do aws ssm delete-parameter --name /notes/$NAME; done

# Roles
for NAME in api data; do
  aws iam remove-role-from-instance-profile --instance-profile-name notes-$NAME --role-name notes-$NAME
  aws iam delete-instance-profile --instance-profile-name notes-$NAME
  aws iam delete-role-policy --role-name notes-$NAME --policy-name notes-$NAME
  aws iam detach-role-policy --role-name notes-$NAME \
    --policy-arn arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly
  aws iam detach-role-policy --role-name notes-$NAME \
    --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
  aws iam delete-role --role-name notes-$NAME
done
```

The notes in this database are only a copy of those on your laptop, so nothing is lost. If you added something worth keeping, replace `--skip-final-snapshot --delete-automated-backups` with `--final-db-snapshot-identifier notes-final`. That keeps one last copy, which costs a few cents a month until you delete it.

You may read that you can **stop** a database instead of deleting it. That works for a weekend, but you still pay for its disk, and AWS **starts it again by itself after seven days**. Many surprising bills began that way.

The bucket costs almost nothing, so you may want to keep it. This deletes it, with every file in it:

```bash
aws s3 rb s3://$BUCKET --force
```

Then check that nothing is left:

```bash
aws ec2 describe-instances --filters Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query "Reservations[].Instances[].InstanceId" --output text
aws elbv2 describe-load-balancers --query "LoadBalancers[].LoadBalancerName" --output text
aws ec2 describe-volumes --query "Volumes[].VolumeId" --output text
aws rds describe-db-instances --query "DBInstances[].DBInstanceIdentifier" --output text
aws rds describe-db-snapshots --query "DBSnapshots[].DBSnapshotIdentifier" --output text
```

All five should print nothing. Look at **Billing** in the console the next day as well, to be sure.

## Checkpoint

Replace the email address and password in step 2 with an account that you created on your laptop.

```bash
API=http://$DNS
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }

# 1. Two servers take turns, and see your real address
for i in 1 2 3 4; do curl -s $API/whoami; echo; done

# 2. The account you created on your laptop works here, and its notes are there
AUTH="Authorization: Bearer $(curl -s -X POST $API/auth/token -H "$JSON" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}' | field accessToken)"
curl -s $API/notes -H "$AUTH" | field length

# 3. Create a note and attach a file, which goes straight to S3
NOTE_ID=$(curl -s -X POST $API/notes -H "$AUTH" -H "$JSON" -d '{"title":"Hello from AWS"}' | field id)
printf 'no keys anywhere' > hello.txt
CREATED=$(curl -s -X POST $API/notes/$NOTE_ID/attachments -H "$AUTH" -H "$JSON" \
  -d '{"filename":"hello.txt","contentType":"text/plain","size":16}')
FILE_ID=$(echo "$CREATED" | field attachment.id)
curl -s -o /dev/null -w "%{http_code}\n" -X PUT -H "Content-Type: text/plain" \
  --data-binary @hello.txt "$(echo "$CREATED" | field uploadUrl)"
curl -s -X POST $API/notes/$NOTE_ID/attachments/$FILE_ID/complete -H "$AUTH"; echo
curl -s "$(curl -s $API/notes/$NOTE_ID/attachments/$FILE_ID/download -H "$AUTH" | field url)"; echo
aws s3 ls s3://$BUCKET/notes/$NOTE_ID/
rm hello.txt

# 4. The event reached the stats consumer
aws logs tail /notes/stats-consumer --since 5m

# 5. The API's log is JSON
aws logs tail /notes/api --since 1h --format short | tail -5

# 6. The database: encrypted connections, and how many it allows
on_server $DATA_ID "pg psql -c 'SHOW max_connections' -c \"SELECT ssl, count(*) FROM pg_stat_ssl
  JOIN pg_stat_activity USING (pid) WHERE usename = 'notes' GROUP BY ssl\""
curl -m 5 telnet://$DB_HOST:5432; echo "exit code $?"

# 7. No AWS key on the server
on_server $API_1 "docker exec api env | cut -d= -f1; ls -a /root/.aws"

# 8. Take one server out of service, then stop it, while requests keep coming
aws elbv2 deregister-targets --target-group-arn $TARGETS --targets Id=$API_2
aws elbv2 wait target-deregistered --target-group-arn $TARGETS --targets Id=$API_2
aws ec2 stop-instances --instance-ids $API_2
for i in $(seq 30); do curl -s -o /dev/null -w "%{http_code} " $API/whoami; sleep 1; done; echo

# 9. Bring it back
aws ec2 wait instance-stopped --instance-ids $API_2
aws ec2 start-instances --instance-ids $API_2
aws ec2 wait instance-running --instance-ids $API_2
aws elbv2 register-targets --target-group-arn $TARGETS --targets Id=$API_2
aws elbv2 wait target-in-service --target-group-arn $TARGETS --targets Id=$API_2
```

You are done with Stage 8 when every item below is true:

- [ ] `/whoami` shows two different servers, and your own public address
- [ ] You can sign in with the account from your laptop, and your old notes are there
- [ ] The upload returns `200`, the download prints `no keys anywhere`, and the file is in S3
- [ ] The new note’s event is in the consumer’s log
- [ ] Every connection shows `t` for `ssl`, and the database allows roughly 80 to 110 connections
- [ ] From your laptop, the database can’t be reached: the exit code is not 0
- [ ] The container’s settings include no `S3_ACCESS_KEY`, `S3_SECRET_KEY` or `AWS_SECRET_ACCESS_KEY`, and `/root/.aws` doesn’t exist
- [ ] All thirty requests return `200` while one server is stopped
- [ ] From your phone’s mobile connection, the address doesn’t load at all, because it isn’t your IP address
- [ ] In the RDS console, under **notes**, **Monitoring** shows the number of connections
- [ ] Your work is committed and tagged `stage-8`
- [ ] You ran the clean-up in Step 10, and the five checks at its end print nothing

Two API servers with up to ten connections each use a fifth of what this small database allows. That leaves room for more servers, but not for fifty of them. When you get there, **RDS Proxy** shares a few connections between many servers.

## Break it on purpose

1. **Lose your notes, and get them back.** Note the time, wait ten minutes, then delete everything:

   ```bash
   BEFORE=$(date -u +%Y-%m-%dT%H:%M:%SZ); sleep 600
   on_server $DATA_ID "pg psql -c 'DELETE FROM notes'"
   aws rds describe-db-instances --db-instance-identifier notes \
     --query "DBInstances[0].LatestRestorableTime"
   ```

   Repeat the last command until the time it shows is later than `$BEFORE`. RDS saves the changes every five minutes, so it is always slightly behind. Then restore:

   ```bash
   aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier notes \
     --target-db-instance-identifier notes-restored --restore-time $BEFORE \
     --db-instance-class db.t4g.micro --db-subnet-group-name notes \
     --vpc-security-group-ids $DB_SG --no-publicly-accessible --query DBInstance.DBInstanceStatus
   aws rds wait db-instance-available --db-instance-identifier notes-restored
   OLD_HOST=$(aws rds describe-db-instances --db-instance-identifier notes-restored \
     --query "DBInstances[0].Endpoint.Address" --output text)
   on_server $DATA_ID "sed -i.bak 's/$DB_HOST/$OLD_HOST/' /opt/notes/db.env
     pg psql -c 'SELECT count(*) FROM notes'
     mv /opt/notes/db.env.bak /opt/notes/db.env"
   ```

   The notes are there. A restore never overwrites the old database: it creates a **new one**, with a new address. Switching over would mean changing `/notes/database-url` and restarting the servers. A backup you have never restored is only a hope, so practise this before you need it. The second database costs money as well, so delete it now:

   ```bash
   aws rds delete-db-instance --db-instance-identifier notes-restored --skip-final-snapshot \
     --delete-automated-backups --query DBInstance.DBInstanceStatus
   aws rds wait db-instance-deleted --db-instance-identifier notes-restored
   ```

2. **Stop a server without warning.** Run `aws ec2 stop-instances --instance-ids $API_2` without deregistering it first, while a loop sends requests. You may see some slow requests or `502` and `504` errors for up to about 20 seconds, until two health checks have failed. nginx retried on the other copy by itself, but the ALB doesn’t. This is why real deployments always deregister first.
3. **Take a permission away.** Remove `"s3:PutObject"` from `api-policy.json`, and run the `put-role-policy` command for `api` again. Within a minute, uploading a file fails with `403`, although the API still hands out links: a link is only worth what its signer may do. Notes keep working. Put it back.
4. **Close a door.** Run the command below. After about ten seconds, `/ready` returns `503`, because new connections to the database hang until the two-second limit from Stage 4 ends them. A security group silently drops what it blocks. When something on AWS times out, suspect a security group first. Undo it with `allow 5432 $DB_SG $API_SG`.

   ```bash
   aws ec2 revoke-security-group-ingress --protocol tcp --port 5432 --group-id $DB_SG --source-group $API_SG
   ```
5. **Replace a server.** Terminate one API server, create a new one with the `server` function, and register it. Nobody has to log in, and no data is lost, because the server held nothing worth keeping. That is what all the work on stateless copies in Stages 3 to 5 was for.

## Troubleshooting

To look inside a server, use `on_server`. `on_server $API_1 "tail -30 /var/log/cloud-init-output.log"` shows the last lines that the user data script printed, including the error that stopped it.

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `get-caller-identity` shows an account that isn’t yours | Credentials from environment variables or another tool win over `aws login` | Use a computer without them, or AWS CloudShell in your own account’s console |
| A target stays `unhealthy` | The API isn’t running, or it can’t reach the database | Run `on_server $API_1 "docker ps -a"`, then check the log in `/notes/api` |
| `no pg_hba.conf entry ... no encryption` | The address has no `sslmode`, and RDS insists on TLS | Recheck `/notes/database-url` in Step 4 |
| `self-signed certificate in certificate chain` or `unable to verify the first certificate` | The program doesn’t know Amazon’s certificate authority | Recheck `sslrootcert` in the address, and the `-v` line with `rds-ca.pem` |
| `/ready` returns `503` after exactly two seconds | A security group blocks port 5432 | Recheck the `allow` lines in Step 3 |
| `password authentication failed` | The password in the parameter isn’t the one the database has | Set a new one with `aws rds modify-db-instance --master-user-password`, and store the address again with `--overwrite` |
| `relation "notes" does not exist` | The migrations didn’t run | Run `on_server $DATA_ID "migrate"` and read the output |
| `pg_restore` reports `already exists` | You already ran the migrations, or restored once before | Empty it with `on_server $DATA_ID "pg psql -c 'DROP SCHEMA public CASCADE' -c 'DROP SCHEMA drizzle CASCADE' -c 'CREATE SCHEMA public'"`, then restore again |
| `Could not load credentials from any providers` | The hop limit is 1, or the server has no role | Recheck `--metadata-options` and `--iam-instance-profile` |
| `AccessDenied` in the API’s log | The policy doesn’t match the bucket’s name or the action | Compare the log message with `api-policy.json` |
| `PermanentRedirect` or `301` from S3 | The bucket is in another region | Use `us-east-1` everywhere |
| The address doesn’t load at all | Your own IP address changed | Add a rule with your new address, as in Step 3 |
| `exec format error` in the container’s log | The image was built for ARM | Build again with `DOCKER_DEFAULT_PLATFORM` set |
| Everything works but no events arrive | Kafka advertises the wrong address, or port 9094 is closed | Look for `OutboxRelay` in the API’s log, and check the rules in Step 3 |
| `InvalidParameterValue` naming `/aws/service/...` | Git Bash changed the path | Run `export MSYS_NO_PATHCONV=1` |
| `DependencyViolation` when deleting part of the network | Something still uses it | Wait until the servers, the database and the load balancer are gone, then try again |

If you closed the terminal, run the first block of Step 2 and the block with `server` and `on_server` in Step 7, without its last five lines. Then run this one to find everything again:

```bash
sg() { aws ec2 describe-security-groups --filters Name=group-name,Values=$1 \
  --query "SecurityGroups[0].GroupId" --output text; }
ids() { aws ec2 describe-instances --query "Reservations[].Instances[].InstanceId" --output text \
  --filters Name=tag:Name,Values=$1 Name=instance-state-name,Values=pending,running,stopping,stopped; }
ALB_SG=$(sg notes-alb); API_SG=$(sg notes-api); DATA_SG=$(sg notes-data); DB_SG=$(sg notes-db)
read -r PRIVATE_A PRIVATE_B <<< "$(aws ec2 describe-subnets \
  --filters Name=tag:Name,Values=notes-private --query "Subnets[].SubnetId" --output text)"
ROUTES=$(aws ec2 describe-route-tables --filters Name=tag:Name,Values=notes-private \
  --query "RouteTables[0].RouteTableId" --output text)
DB_HOST=$(aws rds describe-db-instances --db-instance-identifier notes \
  --query "DBInstances[0].Endpoint.Address" --output text)
DATA_ID=$(ids notes-data); read -r API_1 API_2 <<< "$(ids notes-api)"
DATA_IP=$(aws ec2 describe-instances --instance-ids $DATA_ID \
  --query "Reservations[0].Instances[0].PrivateIpAddress" --output text)
ALB=$(aws elbv2 describe-load-balancers --names notes \
  --query "LoadBalancers[0].LoadBalancerArn" --output text)
DNS=$(aws elbv2 describe-load-balancers --names notes \
  --query "LoadBalancers[0].DNSName" --output text)
TARGETS=$(aws elbv2 describe-target-groups --names notes-api \
  --query "TargetGroups[0].TargetGroupArn" --output text)
```

## Going further (optional)

You now have every part of the original plan working. These are good next projects, roughly in order of usefulness:

- **HTTPS.** Buy a domain, get a free certificate from **AWS Certificate Manager**, and add a listener on port 443. Only then open the load balancer to everyone, with `--cidr 0.0.0.0/0`.
- **A frontend.** An Angular app on another address needs two permissions: its address in `CORS_ORIGINS` for the API, and a **CORS rule on the bucket**, because browsers upload to S3 directly. Copy `infra/local/cors.json` to `infra/aws/cors.json`, put the app’s real address in it, and run `aws s3api put-bucket-cors --bucket $BUCKET --cors-configuration file://infra/aws/cors.json`.
- **Infrastructure as code.** Describe Steps 2 to 9 in **AWS CDK**, which you can write in TypeScript, or in **Terraform**. Creating and deleting everything becomes one command, and changes can be reviewed like code.
- **Separate database users.** The API and the stats consumer sign in as the same user, who owns everything. Give the consumer a user that may use only the `stats` schema, and the API one that can’t change tables. Only `migrate` needs more.
- **Auto Scaling.** An Auto Scaling group replaces broken servers by itself and adds more when it gets busy. Your user data script is already most of what it needs.
- **Managed Redis and Kafka.** The data server is a **single point of failure**, although your app survives its loss: without Redis it falls back to Postgres, and events wait in the outbox. **ElastiCache** and **Amazon MSK** run both across several zones for you. For the app, it is a matter of changing `REDIS_URL` and `KAFKA_BROKERS`, but MSK in particular costs far more than everything in this lesson.
- **Containers without servers.** **ECS with Fargate** runs your images without any EC2 servers to look after.
- **Managed sign-in.** **Amazon Cognito** can replace the authentication from Stage 2, with password resets and multi-factor login included.

That is the end of the guide. You started with one table and one process, and finished with a replicated, cached, event-driven API on AWS, and you have seen each part fail and recover along the way.

---

[Back to the overview](README.md)
