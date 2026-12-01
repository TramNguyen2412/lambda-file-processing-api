# Deployment & Teardown Runbook — Service Health & Incident Management Platform

> **Region:** `ap-southeast-2` (Sydney) · **Target Account:** `963348789774`  
> **Scope:** Reference deployment, private Aurora migration, and safe teardown procedures.  
> **Status:** Deployed and E2E-verified on account `963348789774` (`ap-southeast-2`). Stacks `shm-network-dev`, `shm-database-dev` + `shm-aurora-dev` (Express VPC), and `service-health-monitor-dev` are active; `SnsPlatformAppArn` (`shm-android-dev`) is configured.

---

## 1. Staged Deployment Procedure (WSL Bash Reference)

Run all commands from a single WSL Bash session (`cd /mnt/d/Projects/lambda-file-processing-api && source ~/.nvm/nvm.sh`) so `npm`, `aws`, and `sam` share the same Linux environment and shell variables.

```bash
cd /mnt/d/Projects/lambda-file-processing-api
source ~/.nvm/nvm.sh
set -euo pipefail

AWS_REGION="ap-southeast-2"
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query "Account" --output text)
if [ "$AWS_ACCOUNT_ID" != "963348789774" ]; then
  echo "ERROR: Active AWS account '$AWS_ACCOUNT_ID' does not match target account '963348789774'." >&2
  exit 1
fi

# ===== STACK 1: Network (shm-network-dev) =====
aws cloudformation deploy \
  --region ap-southeast-2 \
  --stack-name shm-network-dev \
  --template-file template-network.yaml \
  --parameter-overrides Environment=dev EnableNatGateway=true

VPC_ID=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name shm-network-dev \
  --query "Stacks[0].Outputs[?OutputKey=='VpcId'].OutputValue" --output text)
NET_SUBNETS=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name shm-network-dev \
  --query "Stacks[0].Outputs[?OutputKey=='PrivateSubnetIds'].OutputValue" --output text)
LAMBDA_SG=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name shm-network-dev \
  --query "Stacks[0].Outputs[?OutputKey=='LambdaSecurityGroupId'].OutputValue" --output text)
AURORA_SG=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name shm-network-dev \
  --query "Stacks[0].Outputs[?OutputKey=='AuroraSecurityGroupId'].OutputValue" --output text)

# ===== STACK 2: Database Prerequisites (shm-database-dev) + Express VPC Aurora Cluster =====
aws cloudformation deploy \
  --region ap-southeast-2 \
  --stack-name shm-database-dev \
  --template-file template-database.yaml \
  --parameter-overrides \
    Environment=dev \
    PrivateSubnetIds="$NET_SUBNETS" \
    AuroraSecurityGroupId="$AURORA_SG"

DB_SUBNET_GROUP=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name shm-database-dev \
  --query "Stacks[0].Outputs[?OutputKey=='DBSubnetGroupName'].OutputValue" --output text)

# Provision Aurora Express Configuration (Free Plan compatible) then transition into private VPC
aws rds create-db-cluster \
  --region ap-southeast-2 \
  --db-cluster-identifier shm-aurora-dev \
  --engine aurora-postgresql \
  --with-express-configuration \
  --backup-retention-period 1 \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=2,SecondsUntilAutoPause=300 \
  --no-deletion-protection

aws rds wait db-cluster-available --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev

aws rds modify-db-cluster \
  --region ap-southeast-2 \
  --db-cluster-identifier shm-aurora-dev \
  --enable-vpc-networking \
  --no-enable-internet-access-gateway \
  --db-subnet-group-name "$DB_SUBNET_GROUP" \
  --vpc-security-group-ids "$AURORA_SG" \
  --master-user-authentication-type password \
  --manage-master-user-password \
  --apply-immediately

aws rds wait db-cluster-available --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev

AURORA_EP=$(aws rds describe-db-clusters --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev \
  --query "DBClusters[0].Endpoint" --output text)
DB_SECRET_ARN=$(aws rds describe-db-clusters --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev \
  --query "DBClusters[0].MasterUserSecret.SecretArn" --output text)
```

*(Run Section 2 Migration right after Stack 2 completes, then deploy Stack 3 and Frontend:)*

```bash
# ===== STACK 3: Application (service-health-monitor-dev) =====
npm --prefix backend ci
npm --prefix backend run build
sam validate --lint --template-file template.yaml
sam build --template-file template.yaml
sam deploy \
  --region ap-southeast-2 \
  --stack-name service-health-monitor-dev \
  --resolve-s3 \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    Environment=dev \
    PrivateSubnetIds="$NET_SUBNETS" \
    LambdaSecurityGroupId="$LAMBDA_SG" \
    DBClusterEndpoint="$AURORA_EP" \
    DBName=service_health_monitor \
    DBSecretArn="$DB_SECRET_ARN" \
    SesSenderEmail="<VERIFIED_SES_EMAIL>" \
    BillingAlertEmail="<ALERT_EMAIL>"

CF_URL=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name service-health-monitor-dev \
  --query "Stacks[0].Outputs[?OutputKey=='CloudFrontUrl'].OutputValue" --output text)

# Pass 2: Set FrontendOriginUrl on InvitationHandlerFunction (avoids CloudFront <-> HttpApi circular dependency)
sam deploy \
  --region ap-southeast-2 \
  --stack-name service-health-monitor-dev \
  --resolve-s3 \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    Environment=dev \
    PrivateSubnetIds="$NET_SUBNETS" \
    LambdaSecurityGroupId="$LAMBDA_SG" \
    DBClusterEndpoint="$AURORA_EP" \
    DBName=service_health_monitor \
    DBSecretArn="$DB_SECRET_ARN" \
    SesSenderEmail="<VERIFIED_SES_EMAIL>" \
    BillingAlertEmail="<ALERT_EMAIL>" \
    FrontendOriginUrl="$CF_URL" \
    SnsPlatformAppArn="${SNS_PLATFORM_APP_ARN:-}"

# ===== FRONTEND BUILD, S3 SYNC & CLOUDFRONT INVALIDATION =====
# Note: template.yaml configures CloudFrontDistribution CacheBehaviors PathPattern=/api/* -> HttpApiOrigin,
# so CloudFrontUrl serves both SPA assets and /api/* same-origin. HttpApiUrl is also captured for diagnostics.
HTTP_API_URL=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name service-health-monitor-dev \
  --query "Stacks[0].Outputs[?OutputKey=='HttpApiUrl'].OutputValue" --output text)
WS_URL=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name service-health-monitor-dev \
  --query "Stacks[0].Outputs[?OutputKey=='WebSocketUrl'].OutputValue" --output text)
USER_POOL_ID=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name service-health-monitor-dev \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)
CLIENT_ID=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name service-health-monitor-dev \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolClientId'].OutputValue" --output text)
FRONTEND_BUCKET=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name service-health-monitor-dev \
  --query "Stacks[0].Outputs[?OutputKey=='FrontendBucketName'].OutputValue" --output text)
REPORTS_BUCKET=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name service-health-monitor-dev \
  --query "Stacks[0].Outputs[?OutputKey=='ReportsBucketName'].OutputValue" --output text)

npm --prefix frontend ci
VITE_API_BASE_URL="$CF_URL" VITE_WS_URL="$WS_URL" \
VITE_COGNITO_USER_POOL_ID="$USER_POOL_ID" VITE_COGNITO_CLIENT_ID="$CLIENT_ID" \
npm --prefix frontend run build

aws s3 sync frontend/dist "s3://$FRONTEND_BUCKET" --delete --region ap-southeast-2
CF_DIST_ID=$(aws cloudformation describe-stack-resources --region ap-southeast-2 --stack-name service-health-monitor-dev \
  --logical-resource-id CloudFrontDistribution --query "StackResources[0].PhysicalResourceId" --output text)
aws cloudfront create-invalidation --distribution-id "$CF_DIST_ID" --paths "/*"
```

---

## 2. Private Aurora Migration Lambda & Failure-Safe Cleanup

- Uses official AWS RDS global CA bundle (`global-bundle.pem`) with `ssl: { rejectUnauthorized: true, ca: ... }`.
- Runs each migration file (`001`–`004`) in its own `BEGIN ... COMMIT` transaction.
- **Failure-safe `EXIT` trap:**
  - Tracks ownership (`CREATED_ROLE`, `CREATED_FUNCTION`, `CREATE_FUNCTION_ATTEMPTED`) so pre-existing IAM roles or Lambda functions are never deleted, and an ambiguous `create-function` failure preserves `shm-temp-migrator-role-dev` for manual verification instead of deleting it after a single `get-function` check.
  - Preserves the original migration failure exit code (`rc=$?`), and exits non-zero (`1`) if migration succeeded (`rc=0`) but temporary Lambda/IAM cleanup failed or was incomplete.
  - Handles unset `LAMBDA_SG` safely (`${LAMBDA_SG:-}`).
  - Distinguishes `ResourceNotFoundException` from real `delete-function` errors.
  - Note: AWS CLI provides `aws lambda wait function-exists` (for creation) and `function-active-v2`, **not** a `function-deleted` waiter; therefore deletion confirmation polls `aws lambda get-function` until `ResourceNotFoundException`, and then polls EC2 ENIs in `$LAMBDA_SG` before detaching `AWSLambdaVPCAccessExecutionRole` or deleting the IAM role.
  - Preserves `/aws/lambda/shm-temp-migrator-dev` CloudWatch logs for inspection.

```bash
CREATED_ROLE=0
CREATED_FUNCTION=0
CREATE_FUNCTION_ATTEMPTED=0

cleanup_temp_infra() {
  local rc=$?
  local cleanup_failed=0
  set +e

  if [ "$CREATED_FUNCTION" -eq 1 ]; then
    # 1. Delete temporary Lambda function created by this run and distinguish missing vs real failure
    local del_err
    del_err=$(aws lambda delete-function --region ap-southeast-2 --function-name shm-temp-migrator-dev 2>&1)
    local del_rc=$?
    if [ "$del_rc" -ne 0 ] && [[ "$del_err" != *"ResourceNotFoundException"* ]]; then
      echo "WARN: Failed to delete shm-temp-migrator-dev: $del_err" >&2
      [ "$CREATED_ROLE" -eq 1 ] && echo "WARN: Preserving IAM role 'shm-temp-migrator-role-dev'. Delete function manually, wait for ENIs, then delete role." >&2
      cleanup_failed=1
    else
      # 2. Confirm Lambda function is gone (poll get-function until ResourceNotFoundException; no function-deleted waiter exists)
      local fn_gone=0
      local fn_deadline=$((SECONDS + 120))
      while [ "$SECONDS" -lt "$fn_deadline" ]; do
        local get_err
        get_err=$(aws lambda get-function --region ap-southeast-2 --function-name shm-temp-migrator-dev 2>&1)
        if [ $? -ne 0 ] && [[ "$get_err" == *"ResourceNotFoundException"* ]]; then
          fn_gone=1
          break
        fi
        sleep 5
      done
      if [ "$fn_gone" -ne 1 ]; then
        [ "$CREATED_ROLE" -eq 1 ] && echo "WARN: Timed out confirming deletion of shm-temp-migrator-dev; preserving IAM role 'shm-temp-migrator-role-dev'." >&2
        cleanup_failed=1
      elif [ "$CREATED_ROLE" -eq 1 ]; then
        # 3. Wait for temporary Lambda VPC ENIs to disappear before deleting role created by this run
        if [ -z "${LAMBDA_SG:-}" ]; then
          echo "WARN: LAMBDA_SG is unset; cannot verify ENI release. Preserving IAM role 'shm-temp-migrator-role-dev'." >&2
          echo "Manual retry: verify 0 ENIs in Lambda SG, then run: aws iam delete-role-policy / detach-role-policy / delete-role." >&2
          cleanup_failed=1
        else
          local eni_count="1"
          local eni_query_failed=0
          local eni_deadline=$((SECONDS + 600))
          while [ "$SECONDS" -lt "$eni_deadline" ]; do
            local eni_out
            if ! eni_out=$(aws ec2 describe-network-interfaces --region ap-southeast-2 \
              --filters "Name=group-id,Values=$LAMBDA_SG" "Name=description,Values=*AWS Lambda VPC ENI*" \
              --query "length(NetworkInterfaces)" --output text 2>&1); then
              echo "WARN: EC2 ENI query failed ($eni_out). Preserving IAM role 'shm-temp-migrator-role-dev'." >&2
              eni_query_failed=1
              break
            fi
            eni_count="$eni_out"
            if [ "$eni_count" = "0" ]; then
              break
            fi
            echo "Waiting for $eni_count temporary Lambda ENI(s) to release..."
            sleep 15
          done

          if [ "$eni_query_failed" -ne 0 ] || [ "$eni_count" != "0" ]; then
            echo "WARN: IAM role 'shm-temp-migrator-role-dev' and its VPC execution policy were NOT deleted." >&2
            echo "Manual retry once ENIs clear: delete inline policy 'ReadDbSecret', detach 'AWSLambdaVPCAccessExecutionRole', then 'aws iam delete-role --role-name shm-temp-migrator-role-dev'." >&2
            cleanup_failed=1
          fi
        fi
      fi
    fi
  elif [ "$CREATED_ROLE" -eq 1 ] && [ "$CREATE_FUNCTION_ATTEMPTED" -eq 1 ]; then
    # create-function failed or ended ambiguously (e.g. timeout/connection loss): never delete the role based on an immediate get-function check
    echo "WARN: 'aws lambda create-function' did not complete cleanly; preserving IAM role 'shm-temp-migrator-role-dev' for manual verification." >&2
    echo "Manual check: verify whether 'shm-temp-migrator-dev' exists in Lambda before deleting 'shm-temp-migrator-role-dev'." >&2
    cleanup_failed=1
  fi

  # 4. Delete IAM role only if created by this run and no cleanup precondition failed
  if [ "$CREATED_ROLE" -eq 1 ] && [ "$cleanup_failed" -eq 0 ]; then
    local iam_ok=1
    local err=""
    if ! err=$(aws iam delete-role-policy --role-name shm-temp-migrator-role-dev --policy-name ReadDbSecret 2>&1); then
      [[ "$err" == *"NoSuchEntity"* ]] || { echo "WARN: delete-role-policy failed: $err" >&2; iam_ok=0; }
    fi
    if ! err=$(aws iam detach-role-policy --role-name shm-temp-migrator-role-dev \
      --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole 2>&1); then
      [[ "$err" == *"NoSuchEntity"* ]] || { echo "WARN: detach-role-policy failed: $err" >&2; iam_ok=0; }
    fi
    if [ "$iam_ok" -eq 1 ]; then
      if ! err=$(aws iam delete-role --role-name shm-temp-migrator-role-dev 2>&1); then
        [[ "$err" == *"NoSuchEntity"* ]] || { echo "WARN: delete-role failed: $err" >&2; iam_ok=0; }
      fi
    fi
    if [ "$iam_ok" -ne 1 ]; then
      echo "WARN: IAM cleanup incomplete; role 'shm-temp-migrator-role-dev' may still exist." >&2
      cleanup_failed=1
    fi
  fi

  rm -rf /tmp/shm-migrator
  # CloudWatch Log Group /aws/lambda/shm-temp-migrator-dev is preserved intentionally.
  local final_rc="$rc"
  if [ "$final_rc" -eq 0 ] && [ "$cleanup_failed" -ne 0 ]; then
    final_rc=1
  fi
  exit "$final_rc"
}
trap cleanup_temp_infra EXIT

# Package migrator
rm -rf /tmp/shm-migrator && mkdir -p /tmp/shm-migrator/sql
cp sql/shm/001_phase_a_foundation.sql sql/shm/002_phase_b_monitoring.sql \
   sql/shm/003_phase_c_incidents_notifications.sql sql/shm/004_phase_d_reports.sql /tmp/shm-migrator/sql/
curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o /tmp/shm-migrator/rds-global-bundle.pem

cat > /tmp/shm-migrator/index.mjs <<'EOF'
import fs from 'node:fs';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import pg from 'pg';

export async function handler() {
  const sm = new SecretsManagerClient({});
  const sec = await sm.send(new GetSecretValueCommand({ SecretId: process.env.DB_SECRET_ARN }));
  const { username, password } = JSON.parse(sec.SecretString);
  const rdsCa = fs.readFileSync(new URL('./rds-global-bundle.pem', import.meta.url), 'utf8');
  const ssl = { rejectUnauthorized: true, ca: rdsCa };

  const adminClient = new pg.Client({
    host: process.env.DB_HOST, port: 5432, database: 'postgres',
    user: username, password, ssl, connectionTimeoutMillis: 45000,
  });
  await adminClient.connect();
  try {
    const exists = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [process.env.DB_NAME]);
    if (exists.rowCount === 0) {
      await adminClient.query(`CREATE DATABASE "${process.env.DB_NAME}"`);
    }
  } finally {
    await adminClient.end();
  }

  const client = new pg.Client({
    host: process.env.DB_HOST, port: 5432, database: process.env.DB_NAME,
    user: username, password, ssl, connectionTimeoutMillis: 45000,
  });
  await client.connect();
  const applied = [];
  try {
    for (const file of fs.readdirSync('./sql').sort()) {
      const sql = fs.readFileSync(`./sql/${file}`, 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('COMMIT');
        applied.push(file);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${e.message}`);
      }
    }
    const maxConn = await client.query('SHOW max_connections');
    return { applied, maxConnections: maxConn.rows[0].max_connections };
  } finally {
    await client.end();
  }
}
EOF

(cd /tmp/shm-migrator && npm init -y)
node -e "const p=require('/tmp/shm-migrator/package.json'); p.type='module'; require('fs').writeFileSync('/tmp/shm-migrator/package.json', JSON.stringify(p,null,2));"
npm --prefix /tmp/shm-migrator install --omit=dev pg @aws-sdk/client-secrets-manager
(cd /tmp/shm-migrator && zip -rq migrator.zip index.mjs rds-global-bundle.pem sql package.json node_modules)
unzip -l /tmp/shm-migrator/migrator.zip | grep -E 'index\.mjs|rds-global-bundle\.pem|sql/00[1-4]|package\.json|node_modules/pg/package\.json'

# Preflight ownership check: abort if either resource already exists or cannot be verified absent
if role_check=$(aws iam get-role --role-name shm-temp-migrator-role-dev 2>&1); then
  echo "ERROR: IAM role 'shm-temp-migrator-role-dev' already exists. Aborting without modifying or deleting it." >&2
  exit 1
elif [[ "$role_check" != *"NoSuchEntity"* ]]; then
  echo "ERROR: Unable to verify IAM role 'shm-temp-migrator-role-dev': $role_check" >&2
  exit 1
fi

if fn_check=$(aws lambda get-function --region ap-southeast-2 --function-name shm-temp-migrator-dev 2>&1); then
  echo "ERROR: Lambda function 'shm-temp-migrator-dev' already exists. Aborting without modifying or deleting it." >&2
  exit 1
elif [[ "$fn_check" != *"ResourceNotFoundException"* ]]; then
  echo "ERROR: Unable to verify Lambda function 'shm-temp-migrator-dev': $fn_check" >&2
  exit 1
fi

# Create role + function, wait until exists & active, invoke & verify
aws iam create-role --role-name shm-temp-migrator-role-dev \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
CREATED_ROLE=1
aws iam attach-role-policy --role-name shm-temp-migrator-role-dev --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole
aws iam put-role-policy --role-name shm-temp-migrator-role-dev --policy-name ReadDbSecret \
  --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"secretsmanager:GetSecretValue\",\"Resource\":\"$DB_SECRET_ARN\"}]}"
sleep 10

CREATE_FUNCTION_ATTEMPTED=1
aws lambda create-function --region ap-southeast-2 --function-name shm-temp-migrator-dev \
  --runtime nodejs24.x --handler index.handler --timeout 120 --memory-size 256 \
  --role "arn:aws:iam::963348789774:role/shm-temp-migrator-role-dev" \
  --zip-file fileb:///tmp/shm-migrator/migrator.zip \
  --vpc-config "SubnetIds=$NET_SUBNETS,SecurityGroupIds=$LAMBDA_SG" \
  --environment "Variables={DB_HOST=$AURORA_EP,DB_NAME=service_health_monitor,DB_SECRET_ARN=$DB_SECRET_ARN}"
CREATED_FUNCTION=1
aws lambda wait function-exists --region ap-southeast-2 --function-name shm-temp-migrator-dev
aws lambda wait function-active-v2 --region ap-southeast-2 --function-name shm-temp-migrator-dev

INVOKE_META=$(aws lambda invoke --region ap-southeast-2 --function-name shm-temp-migrator-dev /tmp/shm-migrator/out.json --output json)
node -e '
const fs = require("fs");
const meta = JSON.parse(process.argv[1]);
const payload = JSON.parse(fs.readFileSync("/tmp/shm-migrator/out.json", "utf8"));
if (meta.StatusCode !== 200 || meta.FunctionError) {
  console.error("Migration failed (logs preserved in /aws/lambda/shm-temp-migrator-dev):", meta, payload);
  process.exit(1);
}
const expected = [
  "001_phase_a_foundation.sql",
  "002_phase_b_monitoring.sql",
  "003_phase_c_incidents_notifications.sql",
  "004_phase_d_reports.sql"
];
if (JSON.stringify(payload.applied) !== JSON.stringify(expected)) {
  console.error("Incomplete migrations:", payload);
  process.exit(1);
}
console.log("Verified all 4 migrations. Aurora max_connections =", payload.maxConnections);
' "$INVOKE_META"
```

*(Optional after inspecting logs: `aws logs delete-log-group --region ap-southeast-2 --log-group-name /aws/lambda/shm-temp-migrator-dev`.)*

---

## 3. Full Teardown Procedure (Strict Reverse Order)

### Teardown Initialization & Preflight (Fresh WSL Session Safe)

Run this preflight **before** deleting any stack so non-secret identifiers are persisted to `/tmp/shm-teardown-state.env` (never store passwords or `SecretString` values):

```bash
cd /mnt/d/Projects/lambda-file-processing-api
source ~/.nvm/nvm.sh
set -euo pipefail

AWS_REGION="ap-southeast-2"
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query "Account" --output text)
if [ "$AWS_ACCOUNT_ID" != "963348789774" ]; then
  echo "ERROR: Active AWS account '$AWS_ACCOUNT_ID' does not match target account '963348789774'." >&2
  exit 1
fi

STATE_FILE="/tmp/shm-teardown-state.env"
STACK1_ID=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name shm-network-dev --query "Stacks[0].StackId" --output text)
VPC_ID=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name shm-network-dev --query "Stacks[0].Outputs[?OutputKey=='VpcId'].OutputValue" --output text)
LAMBDA_SG=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name shm-network-dev --query "Stacks[0].Outputs[?OutputKey=='LambdaSecurityGroupId'].OutputValue" --output text)
AURORA_SG=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name shm-network-dev --query "Stacks[0].Outputs[?OutputKey=='AuroraSecurityGroupId'].OutputValue" --output text)
STACK2_ID=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name shm-database-dev --query "Stacks[0].StackId" --output text)
STACK3_ID=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name service-health-monitor-dev --query "Stacks[0].StackId" --output text)
FRONTEND_BUCKET=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name service-health-monitor-dev --query "Stacks[0].Outputs[?OutputKey=='FrontendBucketName'].OutputValue" --output text)
REPORTS_BUCKET=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name service-health-monitor-dev --query "Stacks[0].Outputs[?OutputKey=='ReportsBucketName'].OutputValue" --output text)

for var_name in AWS_ACCOUNT_ID AWS_REGION STACK1_ID STACK2_ID STACK3_ID VPC_ID LAMBDA_SG AURORA_SG FRONTEND_BUCKET REPORTS_BUCKET; do
  val="${!var_name:-}"
  if [ -z "$val" ] || [ "$val" = "None" ]; then
    echo "ERROR: Required teardown identifier '$var_name' is empty or 'None'." >&2
    exit 1
  fi
done

umask 077
cat > "$STATE_FILE" <<EOF
AWS_ACCOUNT_ID=$AWS_ACCOUNT_ID
AWS_REGION=$AWS_REGION
STACK1_ID=$STACK1_ID
STACK2_ID=$STACK2_ID
STACK3_ID=$STACK3_ID
VPC_ID=$VPC_ID
LAMBDA_SG=$LAMBDA_SG
AURORA_SG=$AURORA_SG
FRONTEND_BUCKET=$FRONTEND_BUCKET
REPORTS_BUCKET=$REPORTS_BUCKET
EOF

# Load persisted non-secret identifiers (safe across fresh WSL sessions)
set -a
source /tmp/shm-teardown-state.env
set +a
```

### Step A: Empty S3 Buckets (Versioning-Aware + Partial-Failure Checked)

```bash
empty_s3_bucket() {
  local BUCKET="$1"
  local VER_STATUS
  # Abort if get-bucket-versioning fails; never assume versioning is disabled on CLI error
  VER_STATUS=$(aws s3api get-bucket-versioning --region ap-southeast-2 --bucket "$BUCKET" --query "Status" --output text)

  # Use s3 rm ONLY when versioning is confirmed disabled (None / empty)
  if [ "$VER_STATUS" = "None" ] || [ -z "$VER_STATUS" ]; then
    aws s3 rm "s3://$BUCKET" --recursive --region ap-southeast-2
    return 0
  fi

  if [ "$VER_STATUS" != "Enabled" ] && [ "$VER_STATUS" != "Suspended" ]; then
    echo "ERROR: Unexpected versioning status '$VER_STATUS' for $BUCKET" >&2
    return 1
  fi

  # Enabled or Suspended: paginate all Versions + DeleteMarkers in an isolated subshell so mktemp dir is always removed without overwriting any parent EXIT trap
  (
    local WORK_DIR
    WORK_DIR=$(mktemp -d)
    trap 'rm -rf "$WORK_DIR"' EXIT
    local KEY_MARKER=""
    local VER_MARKER=""

    while :; do
      local ARGS=(--region ap-southeast-2 --bucket "$BUCKET" --no-paginate --max-keys 500 --output json)
      [ -n "$KEY_MARKER" ] && ARGS+=(--key-marker "$KEY_MARKER")
      [ -n "$VER_MARKER" ] && ARGS+=(--version-id-marker "$VER_MARKER")

      local PAGE
      PAGE=$(aws s3api list-object-versions "${ARGS[@]}")

      local BATCH_COUNT
      BATCH_COUNT=$(echo "$PAGE" | node -e '
        const fs = require("fs");
        const dir = process.argv[1];
        const p = JSON.parse(fs.readFileSync(0, "utf8"));
        const items = [...(p.Versions || []), ...(p.DeleteMarkers || [])]
          .map(x => ({ Key: x.Key, VersionId: x.VersionId }));
        let batches = 0;
        for (let i = 0; i < items.length; i += 1000) {
          fs.writeFileSync(`${dir}/batch-${batches}.json`, JSON.stringify({ Objects: items.slice(i, i + 1000), Quiet: false }));
          batches++;
        }
        console.log(batches);
      ' "$WORK_DIR")

      local b=0
      while [ "$b" -lt "$BATCH_COUNT" ]; do
        local DEL_RES
        DEL_RES=$(aws s3api delete-objects --region ap-southeast-2 --bucket "$BUCKET" --delete "file://${WORK_DIR}/batch-${b}.json" --output json)
        echo "$DEL_RES" | node -e '
          const res = JSON.parse(require("fs").readFileSync(0, "utf8"));
          if (Array.isArray(res.Errors) && res.Errors.length > 0) {
            console.error("S3 delete-objects partial failure:", JSON.stringify(res.Errors, null, 2));
            process.exit(1);
          }
        '
        b=$((b + 1))
      done

      local IS_TRUNCATED
      IS_TRUNCATED=$(echo "$PAGE" | node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(p.IsTruncated ? "true" : "false");')
      [ "$IS_TRUNCATED" = "true" ] || break

      KEY_MARKER=$(echo "$PAGE" | node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(p.NextKeyMarker || "");')
      VER_MARKER=$(echo "$PAGE" | node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(p.NextVersionIdMarker || "");')
      if [ -z "$KEY_MARKER" ] && [ -z "$VER_MARKER" ]; then
        echo "ERROR: list-object-versions returned IsTruncated=true without continuation markers for $BUCKET." >&2
        exit 1
      fi
    done
  )
}

empty_s3_bucket "$FRONTEND_BUCKET"
empty_s3_bucket "$REPORTS_BUCKET"
```

### Step B: Delete Stack 3 (`service-health-monitor-dev`)

```bash
# Prompts for explicit human confirmation before deleting Stack 3
sam delete --stack-name service-health-monitor-dev --region ap-southeast-2
```

### Step C: Delete Retained Aurora Resources, Then Stack 2 (`shm-database-dev`)

> **Important:** A CloudFormation stack with `DeletionPolicy: Retain` resources can reach `DELETE_COMPLETE` while retained physical resources **still exist** if they were not deleted beforehand (`DELETE_SKIPPED`). Choose either the **Snapshot-Preserving** procedure (default recommendation) or the **Explicit Data-Discard** procedure below before deleting Stack 2. Manual snapshots are retained and continue incurring snapshot storage charges until you deliberately delete them.

```bash
# 1. Delete Aurora DB instance(s) provisioned via Express Configuration
AURORA_INSTANCES=$(aws rds describe-db-clusters --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev \
  --query "DBClusters[0].DBClusterMembers[].DBInstanceIdentifier" --output text)
for inst in $AURORA_INSTANCES; do
  [ -z "$inst" ] || [ "$inst" = "None" ] && continue
  aws rds delete-db-instance --region ap-southeast-2 --db-instance-identifier "$inst" --skip-final-snapshot
  aws rds wait db-instance-deleted --region ap-southeast-2 --db-instance-identifier "$inst"
done

# 2A. Option 1 (Recommended Default — Snapshot-Preserving): Create final cluster snapshot
FINAL_SNAP_ID="shm-aurora-dev-final-$(date +%Y%m%d%H%M%S)"
aws rds delete-db-cluster --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev \
  --final-db-cluster-snapshot-identifier "$FINAL_SNAP_ID"
aws rds wait db-cluster-deleted --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev
if ! aws rds wait db-cluster-snapshot-available --region ap-southeast-2 \
  --db-cluster-snapshot-identifier "$FINAL_SNAP_ID"; then
  SNAP_STATUS=$(aws rds describe-db-cluster-snapshots --region ap-southeast-2 \
    --db-cluster-snapshot-identifier "$FINAL_SNAP_ID" \
    --query "DBClusterSnapshots[0].Status" --output text 2>&1 || true)
  echo "ERROR: Final snapshot '$FINAL_SNAP_ID' availability could not be confirmed (status: $SNAP_STATUS)." >&2
  exit 1
fi
echo "Final snapshot retained and available: $FINAL_SNAP_ID (must be deleted manually if no longer needed)"

# 2B. Option 2 (Explicit Data-Discard — ONLY if you deliberately intend to discard all data):
# aws rds delete-db-cluster --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev --skip-final-snapshot
# aws rds wait db-cluster-deleted --region ap-southeast-2 --db-cluster-identifier shm-aurora-dev

# 3. Delete Stack 2 and wait for DELETE_COMPLETE
aws cloudformation delete-stack --region ap-southeast-2 --stack-name shm-database-dev
aws cloudformation wait stack-delete-complete --region ap-southeast-2 --stack-name shm-database-dev

# 4. Verify DELETE_SKIPPED for retained resources and DELETE_COMPLETE for DBSubnetGroup using pre-captured STACK2_ID
aws cloudformation describe-stack-events --region ap-southeast-2 --stack-name "$STACK2_ID" --output json | node -e '
  const evs = JSON.parse(require("fs").readFileSync(0, "utf8")).StackEvents || [];
  const latest = new Map();
  for (const e of evs) {
    if (!latest.has(e.LogicalResourceId)) latest.set(e.LogicalResourceId, e.ResourceStatus);
  }
  for (const id of ["FcmServiceAccountSecret"]) {
    if (latest.get(id) !== "DELETE_SKIPPED") {
      console.error(`Expected DELETE_SKIPPED for ${id}, got ${latest.get(id)}`);
      process.exit(1);
    }
  }
  if (latest.get("DBSubnetGroup") !== "DELETE_COMPLETE") {
    console.error(`Expected DELETE_COMPLETE for DBSubnetGroup, got ${latest.get("DBSubnetGroup")}`);
    process.exit(1);
  }
  console.log("Verified Stack 2 events: retained=DELETE_SKIPPED, DBSubnetGroup=DELETE_COMPLETE");
'

# 5. Verify physical DBSubnetGroup is absent (must return DBSubnetGroupNotFoundFault)
SUBNET_ERR=$(aws rds describe-db-subnet-groups --region ap-southeast-2 --db-subnet-group-name shm-aurora-subnets-dev 2>&1 || true)
[[ "$SUBNET_ERR" == *"DBSubnetGroupNotFoundFault"* ]] || { echo "ERROR: DBSubnetGroup still exists: $SUBNET_ERR" >&2; exit 1; }

# 6. Delete retained FCM secret and SNS Platform Application (if created)
aws secretsmanager delete-secret --region ap-southeast-2 --secret-id shm/dev/fcm-service-account --force-delete-without-recovery
aws sns delete-platform-application --region ap-southeast-2 --platform-application-arn arn:aws:sns:ap-southeast-2:963348789774:app/GCM/shm-android-dev 2>/dev/null || true
```

### Step D: Network Stack (`shm-network-dev`) Precondition & Teardown

```bash
# 1. Confirm Stack 3 and Stack 2 are absent (abort on access denied, expired creds, or network errors)
for S in service-health-monitor-dev shm-database-dev; do
  OUT=$(aws cloudformation describe-stacks --region ap-southeast-2 --stack-name "$S" 2>&1) && {
    echo "ERROR: Stack $S still exists; aborting Stack 1 deletion." >&2
    exit 1
  }
  if [[ "$OUT" != *"does not exist"* ]]; then
    echo "ERROR: Unable to verify absence of stack $S: $OUT" >&2
    exit 1
  fi
done

# 2. Poll external Lambda/Aurora ENIs in LAMBDA_SG & AURORA_SG; ABORT if any remain
EXT_COUNT="1"
EXT_ENIS="[]"
eni_deadline=$((SECONDS + 300))
while [ "$SECONDS" -lt "$eni_deadline" ]; do
  EXT_ENIS=$(aws ec2 describe-network-interfaces --region ap-southeast-2 \
    --filters "Name=group-id,Values=$LAMBDA_SG,$AURORA_SG" \
    --query "NetworkInterfaces[].{Id:NetworkInterfaceId,Group:Groups[0].GroupId,Desc:Description,Status:Status}" --output json)
  EXT_COUNT=$(echo "$EXT_ENIS" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).length)')
  if [ "$EXT_COUNT" = "0" ]; then
    break
  fi
  echo "Waiting for $EXT_COUNT external ENI(s) in LAMBDA_SG/AURORA_SG to release..."
  sleep 15
done
if [ "$EXT_COUNT" != "0" ]; then
  echo "ERROR: Aborting shm-network-dev deletion; external ENIs still attached:" >&2
  echo "$EXT_ENIS" >&2
  exit 1
fi

# 3. Delete Stack 1 and wait for DELETE_COMPLETE
aws cloudformation delete-stack --region ap-southeast-2 --stack-name shm-network-dev
aws cloudformation wait stack-delete-complete --region ap-southeast-2 --stack-name shm-network-dev

# 4. Verify VPC and all its ENIs (including NAT Gateway ENI) are gone
VPC_CHECK=$(aws ec2 describe-vpcs --region ap-southeast-2 --vpc-ids "$VPC_ID" 2>&1 || true)
[[ "$VPC_CHECK" == *"InvalidVpcID.NotFound"* ]] || { echo "ERROR: VPC still exists: $VPC_CHECK" >&2; exit 1; }
REM_ENIS=$(aws ec2 describe-network-interfaces --region ap-southeast-2 --filters "Name=vpc-id,Values=$VPC_ID" --query "length(NetworkInterfaces)" --output text)
[ "$REM_ENIS" = "0" ] || { echo "ERROR: Remaining ENIs in VPC: $REM_ENIS" >&2; exit 1; }
rm -f /tmp/shm-teardown-state.env
```

### Step E: Remaining Manual Cleanup
- Auto-created Lambda CloudWatch Log Groups (`/aws/lambda/shm-*`, including `/aws/lambda/shm-temp-migrator-dev` after log inspection).
- Any manual RDS snapshots (`aws rds describe-db-cluster-snapshots --db-cluster-identifier shm-aurora-dev`).
