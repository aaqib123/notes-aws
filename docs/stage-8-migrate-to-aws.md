# Stage 8: Migrate to AWS

## Goal

By the end of this stage, the whole app runs on AWS, no access keys are stored on any server, and two API servers in different data centers share the work. Then you delete everything again, so it stops costing money. Expect this stage to take a full day, or a few evenings.

**This stage costs money.** Everything below together costs roughly $0.10 an hour in the `us-east-1` region, so about $2 to $3 a day, or $70 a month if you forget about it. New AWS accounts usually start with free credits that cover this. Prices change, so check the [AWS Pricing Calculator](https://calculator.aws/) first. When you stop for the day, run the clean-up in Step 9: with these commands, you can rebuild everything in under an hour.

### Read alongside

The “Log in JSON” section and the production checklist of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication) both apply here: production mode, a secret kept in a secret store, JSON logs, trusting the load balancer, and a health check that points at the readiness endpoint.

## Concepts

### What replaces what

| On your laptop | On AWS | What changes in the code |
| --- | --- | --- |
| MinIO | **Amazon S3** | Nothing: leave out `S3_ENDPOINT` and the keys |
| nginx | **Application Load Balancer** (ALB) | Nothing |
| Two API containers | Two **EC2** servers, each running one container | JSON logs |
| Redis and Kafka containers | The same containers on a third EC2 server | Nothing |
| `.env` | **Parameter Store**, for the secret | Nothing |
| `docker compose logs` | **CloudWatch Logs** | Nothing |
| Images built on your laptop | **ECR**, a private image registry | Nothing |

```mermaid
flowchart TD
    you["You"] -->|HTTP, port 80| alb["Application Load Balancer"]
    alb -->|port 3000| api1["API server 1<br/>us-east-1a"]
    alb -->|port 3000| api2["API server 2<br/>us-east-1b"]
    api1 --> data["Data server<br/>Redis, Kafka, stats-consumer"]
    api2 --> data
    api1 -->|IAM role| s3["Amazon S3"]
    api2 -->|IAM role| s3
```

### Regions, availability zones and VPCs

A **region** is a group of data centers, such as `us-east-1` in Virginia. Each region has several **availability zones** (AZs), which are separate buildings with their own power. Running one API server in each of two zones means a problem in one building doesn’t stop your app.

A **VPC** is your private network within a region, and a **subnet** is a part of it in one zone. Every account comes with a default VPC, which this lesson uses.

### IAM roles

Stage 7’s question, “who may do what to which resource?”, is answered on AWS by **IAM**. A **policy** is a JSON document that allows certain actions on certain resources.

A **role** is an identity that a server can take on. AWS gives the server temporary keys for the role, replaces them every few hours, and the AWS SDK finds them by itself. There is no key to leak, copy or forget. This is why `storageConfig()` in Stage 3 leaves the credentials out when none are set.

**Least privilege** means each role gets only what it needs. The API’s role may use one bucket and read one secret. The data server’s role can do neither.

### Security groups

A **security group** is a firewall around a server, and everything incoming is blocked unless a rule allows it. A rule can name another security group instead of an address. “Allow port 3000 from the load balancer’s group” stays correct when servers come and go.

That gives you three rings: you can reach only the load balancer, the load balancer can reach only the API, and only the API can reach Redis and Kafka.

### User data

You could log in to each server and set it up by hand, but the next one would then be slightly different. **User data** is a script that EC2 runs once, when a server first starts. The script is in git, so every server is built the same way, and replacing one is easier than repairing it.

## Steps

All paths are relative to `notes-aws/`. Start from a finished, tagged Stage 6 or 7. Install the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), version 2.32 or later, and check it with `aws --version`.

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

### Step 2: Move your data to S3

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

All four settings should be `true`. New buckets are private, and this one must stay that way, because it will hold password hashes.

Now copy your notes and users. MinIO speaks the same language as S3, so the same tool reads from it. With MinIO running (`docker compose up -d minio`):

```bash
AWS_ACCESS_KEY_ID=notes-local AWS_SECRET_ACCESS_KEY=notes-local-secret \
  aws s3 sync s3://notes ./export --endpoint-url http://localhost:9000
aws s3 sync ./export s3://$BUCKET
rm -r ./export
aws s3 ls s3://$BUCKET --recursive --summarize | tail -3
```

Don’t skip the `rm`: the folder contains password hashes, and a careless `git add .` would commit them.

### Step 3: Store the secret

Create a **new** JWT secret for AWS. A secret from your laptop shouldn’t also protect a public server.

```bash
aws ssm put-parameter --name /notes/jwt-secret --type SecureString \
  --value "$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"
```

`SecureString` means it is stored encrypted. The API servers read it when they start, so it is never in git, in an image, or in your user data.

### Step 4: Write the roles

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

Create `infra/aws/api-policy.json`. It says **what** the API’s role may do. Compare it with the table in Stage 7: each statement has actions and a resource. `ACCOUNT_ID` is filled in when you use the file.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListNotes",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::notes-aws-ACCOUNT_ID"
    },
    {
      "Sid": "ReadAndWriteNotes",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::notes-aws-ACCOUNT_ID/*"
    },
    {
      "Sid": "ReadJwtSecret",
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": "arn:aws:ssm:us-east-1:ACCOUNT_ID:parameter/notes/jwt-secret"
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

Create `infra/aws/data-policy.json`. The data server never touches S3 or the secret, so its role can’t either.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "WriteLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:ACCOUNT_ID:log-group:/notes/stats-consumer:*"
    }
  ]
}
```

Create both roles. The two policies attached in the loop are ready-made by AWS: one lets the server download your images, and the other lets you open a terminal on it from the browser, without SSH. An **instance profile** is the wrapper that connects a role to a server.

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

### Step 5: Build the images and push them

CloudWatch can search JSON logs by field, so make the API write them in production. In `api/src/main.ts`, add `ConsoleLogger` to the import from `@nestjs/common`, and pass a logger when creating the app:

```typescript
import { ConsoleLogger, ValidationPipe } from '@nestjs/common';
```

```typescript
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // One JSON object per line in production, readable text everywhere else.
    logger: new ConsoleLogger({ json: process.env.NODE_ENV === 'production' }),
  });
```

Now create two image repositories, build the images, and push them:

```bash
for NAME in api stats-consumer; do
  aws ecr create-repository --repository-name notes-$NAME
done
aws ecr get-login-password | docker login --username AWS --password-stdin $REGISTRY
for NAME in api stats-consumer; do
  docker build --platform linux/amd64 -f $NAME/Dockerfile -t $REGISTRY/notes-$NAME:latest .
  docker push $REGISTRY/notes-$NAME:latest
done
```

`--platform linux/amd64` matters if your laptop has an ARM processor, such as a recent Mac. The servers you create below have Intel or AMD processors.

### Step 6: Set up the network rules

Look up your default VPC and one subnet in each of two zones, then create the three security groups:

```bash
VPC=$(aws ec2 describe-vpcs --filters Name=is-default,Values=true \
  --query "Vpcs[0].VpcId" --output text)
subnet() { aws ec2 describe-subnets --query "Subnets[0].SubnetId" --output text \
  --filters Name=vpc-id,Values=$VPC Name=default-for-az,Values=true Name=availability-zone,Values=$1; }
SUBNET_A=$(subnet us-east-1a)
SUBNET_B=$(subnet us-east-1b)

group() { aws ec2 create-security-group --group-name $1 --description "$2" --vpc-id $VPC \
  --query GroupId --output text; }
ALB_SG=$(group notes-alb "Load balancer")
API_SG=$(group notes-api "API servers")
DATA_SG=$(group notes-data "Redis and Kafka")

MY_IP=$(curl -s https://checkip.amazonaws.com)
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 80 --cidr $MY_IP/32
aws ec2 authorize-security-group-ingress --group-id $API_SG --protocol tcp --port 3000 --source-group $ALB_SG
aws ec2 authorize-security-group-ingress --group-id $DATA_SG --protocol tcp --port 6379 --source-group $API_SG
aws ec2 authorize-security-group-ingress --group-id $DATA_SG --protocol tcp --port 9094 --source-group $API_SG
```

The load balancer accepts requests **only from your own address**. That is deliberate. Without a domain name you can’t have HTTPS yet, so passwords travel unencrypted, and this app shouldn’t be open to the world like that. The last section explains what to do before you open it up.

There is no rule for port 22 (SSH), because you don’t need one.

### Step 7: Start the servers

Create `infra/aws/data-server.sh`. It starts the same three containers as Docker Compose does on your laptop.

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

docker network create notes

docker run -d --name redis --network notes --restart unless-stopped \
  -p 6379:6379 -v redis-data:/data \
  redis:8-alpine redis-server --appendonly yes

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
  -e KAFKA_BROKERS=kafka:9092 \
  -e REDIS_URL=redis://redis:6379 \
  $REGISTRY/notes-stats-consumer:latest
```

Create `infra/aws/api-server.sh`. There is no `S3_ENDPOINT` and there are no keys: this is the settings change that Stage 3 promised.

```bash
#!/bin/bash
set -euo pipefail
REGISTRY=ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com

dnf install -y docker
systemctl enable --now docker

# Allowed by this server's IAM role. Nothing secret is written in this file.
export JWT_SECRET=$(aws ssm get-parameter --region us-east-1 --name /notes/jwt-secret \
  --with-decryption --query Parameter.Value --output text)

aws ecr get-login-password --region us-east-1 |
  docker login --username AWS --password-stdin $REGISTRY
docker run -d --name api --hostname "$(hostname)" --restart unless-stopped \
  -p 3000:3000 \
  --log-driver awslogs --log-opt awslogs-region=us-east-1 --log-opt awslogs-group=/notes/api \
  -e JWT_SECRET \
  -e S3_REGION=us-east-1 \
  -e S3_BUCKET=notes-aws-ACCOUNT_ID \
  -e REDIS_URL=redis://DATA_IP:6379 \
  -e KAFKA_BROKERS=DATA_IP:9094 \
  $REGISTRY/notes-api:latest
```

Start the data server first, because the API servers need its address:

```bash
# server <name> <type> <security group> <subnet> <user data>
server() { aws ec2 run-instances --instance-type $2 --security-group-ids $3 --subnet-id $4 \
  --user-data "$5" --iam-instance-profile Name=$1 \
  --image-id resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
  --metadata-options HttpTokens=required,HttpPutResponseHopLimit=2 \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$1}]" \
  --query "Instances[0].InstanceId" --output text; }

DATA_ID=$(server notes-data t3.small $DATA_SG $SUBNET_A \
  "$(sed "s/ACCOUNT_ID/$ACCOUNT/g" infra/aws/data-server.sh)")
DATA_IP=$(aws ec2 describe-instances --instance-ids $DATA_ID \
  --query "Reservations[0].Instances[0].PrivateIpAddress" --output text)

API_DATA="$(sed "s/ACCOUNT_ID/$ACCOUNT/g; s/DATA_IP/$DATA_IP/g" infra/aws/api-server.sh)"
API_1=$(server notes-api t3.micro $API_SG $SUBNET_A "$API_DATA")
API_2=$(server notes-api t3.micro $API_SG $SUBNET_B "$API_DATA")
echo "data: $DATA_ID ($DATA_IP), api: $API_1 $API_2"
```

If the first command fails with `Invalid IAM Instance Profile`, wait 15 seconds and try again. New roles take a moment to reach every part of AWS.

`HttpPutResponseHopLimit=2` is easy to miss and hard to debug. The SDK gets the role’s temporary keys from a special address on the server. By default the answer may travel only one network step, and a container is one step further away. With the default of 1, your API would report that it can’t find any credentials.

### Step 8: Put the load balancer in front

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

The two `wait` lines can take a few minutes. When the address appears, both API servers have passed their readiness check, which means they can reach S3 with their role.

Work through the Checkpoint now, then save your work:

```bash
git add .
git commit -m "Stage 8: run on AWS"
git tag stage-8
git push origin main
git push origin stage-8
```

### Step 9: Delete everything

Do this as soon as you are finished for the day. The order matters, because AWS refuses to delete things that are still in use.

```bash
# Load balancer and servers: these cost money every hour
aws elbv2 delete-load-balancer --load-balancer-arn $ALB
aws elbv2 wait load-balancers-deleted --load-balancer-arns $ALB
aws elbv2 delete-target-group --target-group-arn $TARGETS
aws ec2 terminate-instances --instance-ids $DATA_ID $API_1 $API_2
aws ec2 wait instance-terminated --instance-ids $DATA_ID $API_1 $API_2

# Security groups, from the inside out
for GROUP in $DATA_SG $API_SG $ALB_SG; do aws ec2 delete-security-group --group-id $GROUP; done

# Images, logs and the secret
for NAME in api stats-consumer; do
  aws ecr delete-repository --repository-name notes-$NAME --force
  aws logs delete-log-group --log-group-name /notes/$NAME
done
aws ssm delete-parameter --name /notes/jwt-secret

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

The bucket costs almost nothing, so you may want to keep it. This deletes it, **with every note and user in it**:

```bash
aws s3 rb s3://$BUCKET --force
```

Then check that nothing is left running:

```bash
aws ec2 describe-instances --filters Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query "Reservations[].Instances[].InstanceId" --output text
aws elbv2 describe-load-balancers --query "LoadBalancers[].LoadBalancerName" --output text
aws ec2 describe-volumes --query "Volumes[].VolumeId" --output text
```

All three should print nothing. Look at **Billing** in the console the next day as well, to be sure.

## Checkpoint

```bash
API=http://$DNS
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }

# 1. Two servers take turns, and see your real address
for i in 1 2 3 4; do curl -s $API/whoami; echo; done

# 2. The account you created on your laptop works here
ADA=$(curl -s -X POST $API/auth/login -H "$JSON" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}' | field accessToken)
curl -s $API/notes -H "Authorization: Bearer $ADA" | field length

# 3. Create a note, and find it in S3
NOTE_ID=$(curl -s -X POST $API/notes -H "Authorization: Bearer $ADA" -H "$JSON" \
  -d '{"title":"Hello from AWS","content":"no keys anywhere"}' | field id)
aws s3 ls s3://$BUCKET/notes/ --recursive | grep $NOTE_ID

# 4. The event reached the stats consumer
aws logs tail /notes/stats-consumer --since 5m

# 5. The API's log is JSON
aws logs tail /notes/api --since 1h --format short | tail -5

# 6. Take one server out of service, then stop it, while requests keep coming
aws elbv2 deregister-targets --target-group-arn $TARGETS --targets Id=$API_2
aws elbv2 wait target-deregistered --target-group-arn $TARGETS --targets Id=$API_2
aws ec2 stop-instances --instance-ids $API_2
for i in $(seq 30); do curl -s -o /dev/null -w "%{http_code} " $API/whoami; sleep 1; done; echo

# 7. Bring it back
aws ec2 wait instance-stopped --instance-ids $API_2
aws ec2 start-instances --instance-ids $API_2
aws ec2 wait instance-running --instance-ids $API_2
aws elbv2 register-targets --target-group-arn $TARGETS --targets Id=$API_2
aws elbv2 wait target-in-service --target-group-arn $TARGETS --targets Id=$API_2
```

To see for yourself that no key is stored on a server, open the EC2 console, select a `notes-api` server, and choose **Connect**, then **Session Manager**. In the terminal that opens:

```bash
sudo docker exec api env | cut -d= -f1
sudo ls -a /root/.aws
```

You are done with Stage 8 when every item below is true:

- [ ] `/whoami` shows two different servers, and your own public address
- [ ] You can log in with the account from your laptop, and your old notes are there
- [ ] The new note is in S3, and its event is in the consumer’s log
- [ ] All thirty requests return `200` while one server is stopped
- [ ] The container’s settings include no `S3_ACCESS_KEY`, `S3_SECRET_KEY` or `AWS_SECRET_ACCESS_KEY`, and `/root/.aws` doesn’t exist
- [ ] From your phone’s mobile connection, the address doesn’t load at all, because it isn’t your IP address
- [ ] Your work is committed and tagged `stage-8`
- [ ] You ran the clean-up in Step 9, and the three checks at its end print nothing

## Break it on purpose

1. **Stop a server without warning.** Run `aws ec2 stop-instances --instance-ids $API_2` without deregistering it first, while a loop sends requests. You may see some slow requests or `502` and `504` errors for up to about 20 seconds, until two health checks have failed. nginx retried on the other copy by itself, but the ALB doesn’t. This is why real deployments always deregister first.
2. **Take a permission away.** Remove `"s3:PutObject"` from `api-policy.json`, and run the `put-role-policy` command for `api` again. Within a minute, creating a note fails with `500` while reading still works. The API’s log names the exact action that was denied. Put it back.
3. **Close a door.** Run `aws ec2 revoke-security-group-ingress --group-id $DATA_SG --protocol tcp --port 6379 --source-group $API_SG`. New connections to Redis now hang rather than fail, because a security group silently drops what it blocks. When something on AWS times out, suspect a security group first. Undo it with the matching `authorize-` command.
4. **Replace a server.** Terminate one API server, create a new one with the `server` function, and register it. Nobody has to log in, and no data is lost, because the server held nothing worth keeping. That is what all the work on stateless copies in Stages 3 to 5 was for.

## Troubleshooting

To look inside a server, connect with **Session Manager** as in the Checkpoint. `sudo cat /var/log/cloud-init-output.log` shows everything the user data script printed, including the error that stopped it.

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `get-caller-identity` shows an account that isn’t yours | Credentials from environment variables or another tool win over `aws login` | Use a computer without them, or AWS CloudShell in your own account’s console |
| A target stays `unhealthy` | The API isn’t running, or it can’t reach S3 | Connect to the server and run `sudo docker ps -a`, then check the log in `/notes/api` |
| `Could not load credentials from any providers` | The hop limit is 1, or the server has no role | Recheck `--metadata-options` and `--iam-instance-profile` |
| `AccessDenied` in the API’s log | The policy doesn’t match the bucket’s name or the action | Compare the log message with `api-policy.json` |
| `PermanentRedirect` or `301` from S3 | The bucket is in another region | Use `us-east-1` everywhere |
| The address doesn’t load at all | Your own IP address changed | Add a rule with your new address, as in Step 6 |
| `exec format error` in the container’s log | The image was built for ARM | Build again with `--platform linux/amd64` |
| Everything works but no events arrive | Kafka advertises the wrong address, or port 9094 is closed | Look for `Kafka` in the API’s log, and check the rules in Step 6 |
| `InvalidParameterValue` naming `/aws/service/...` | Git Bash changed the path | Run `export MSYS_NO_PATHCONV=1` |
| `DependencyViolation` when deleting a security group | Something still uses it | Wait until the servers are terminated and the load balancer is gone, then try again |

If you closed the terminal, run the first block of Step 2, then this one to find everything again:

```bash
sg() { aws ec2 describe-security-groups --filters Name=group-name,Values=$1 \
  --query "SecurityGroups[0].GroupId" --output text; }
ids() { aws ec2 describe-instances --query "Reservations[].Instances[].InstanceId" --output text \
  --filters Name=tag:Name,Values=$1 Name=instance-state-name,Values=pending,running,stopping,stopped; }
ALB_SG=$(sg notes-alb); API_SG=$(sg notes-api); DATA_SG=$(sg notes-data)
DATA_ID=$(ids notes-data); read -r API_1 API_2 <<< "$(ids notes-api)"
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
- **Infrastructure as code.** Describe Steps 2 to 8 in **AWS CDK**, which you can write in TypeScript, or in **Terraform**. Creating and deleting everything becomes one command, and changes can be reviewed like code.
- **Auto Scaling.** An Auto Scaling group replaces broken servers by itself and adds more when it gets busy. Your user data script is already most of what it needs.
- **Managed Redis and Kafka.** The data server is a **single point of failure**: if it stops, nobody can log in. **ElastiCache** and **Amazon MSK** run Redis and Kafka across several zones for you. For the app, it is a matter of changing `REDIS_URL` and `KAFKA_BROKERS`, but MSK in particular costs far more than everything in this lesson.
- **Containers without servers.** **ECS with Fargate** runs your images without any EC2 servers to look after.
- **Managed sign-in.** **Amazon Cognito** can replace the authentication from Stage 2, with password resets and multi-factor login included.

That is the end of the guide. You started with an array in memory, and finished with a replicated, cached, event-driven API on AWS, and you have seen each part fail and recover along the way.

---

[Back to the overview](README.md)
