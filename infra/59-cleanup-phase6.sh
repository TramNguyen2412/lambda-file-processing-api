#!/usr/bin/env bash
# infra/59-cleanup-phase6.sh
# Safely removes Phase 6 resources (optional ElastiCache + Lambda Layer)
# without breaking Phase 2-5 functions.

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/50-vars-phase6.sh"

echo "=== Cleaning up Phase 6 resources ==="

# 1. Remove optional ElastiCache if deployed + clear REDIS_HOST from file-query
SECRET_ARN=$(aws secretsmanager describe-secret --secret-id "$DB_SECRET_NAME" --query 'ARN' --output text 2>/dev/null || echo "")
if [ -n "$SECRET_ARN" ] && aws lambda get-function --function-name "$FN_FILE_QUERY" >/dev/null 2>&1; then
  aws lambda update-function-configuration --function-name "$FN_FILE_QUERY" \
    --environment "Variables={DB_SECRET_ARN=${SECRET_ARN}}" >/dev/null 2>&1 || true
  aws lambda wait function-updated --function-name "$FN_FILE_QUERY" 2>/dev/null || true
fi

if aws elasticache describe-cache-clusters --cache-cluster-id "$REDIS_CLUSTER_ID" >/dev/null 2>&1; then
  aws elasticache delete-cache-cluster --cache-cluster-id "$REDIS_CLUSTER_ID" >/dev/null
  echo "Waiting for ElastiCache deletion..."
  aws elasticache wait cache-cluster-deleted --cache-cluster-id "$REDIS_CLUSTER_ID"
fi
aws elasticache delete-cache-subnet-group --cache-subnet-group-name "$REDIS_SUBNET_GROUP" 2>/dev/null || true

VPC_ID="${VPC_ID:-$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)}"
SG_REDIS=$(aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$VPC_ID" "Name=group-name,Values=$SG_REDIS_NAME" --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || echo "")
if [ -n "$SG_REDIS" ] && [ "$SG_REDIS" != "None" ]; then
  aws ec2 delete-security-group --group-id "$SG_REDIS" 2>/dev/null || true
fi

# 2. Rebuild standalone zips and restore BEFORE detaching Lambda Layer
echo "Rebuilding standalone zips (USE_LAYER=false)..."
USE_LAYER=false bash "$PROJECT_ROOT/scripts/package.sh" >/dev/null

LAYER_FUNCTIONS=(
  "$FN_UPLOAD_TO_S3"
  "$FN_S3_PROCESSOR"
  "$FN_FILE_QUERY"
  "$FN_JOB_PRODUCER"
  "$FN_JOB_CONSUMER"
  "$FN_AUDIT_CONSUMER"
  "$FN_SUMMARY_CONSUMER"
  "$FN_MAINTENANCE"
)

for FN in "${LAYER_FUNCTIONS[@]}"; do
  if aws lambda get-function --function-name "$FN" >/dev/null 2>&1; then
    if aws lambda update-function-code --function-name "$FN" --zip-file "fileb://${ZIP_DIR}/${FN}.zip" >/dev/null; then
      aws lambda wait function-updated --function-name "$FN"
      aws lambda update-function-configuration --function-name "$FN" --layers '[]' >/dev/null
      aws lambda wait function-updated --function-name "$FN"
      echo "Restored standalone code and detached layer: $FN"
    else
      echo "ERROR: Failed to restore standalone code for $FN; keeping Layer attached."
      exit 1
    fi
  fi
done

VERSIONS=$(aws lambda list-layer-versions --layer-name "$LAYER_NAME" --query 'LayerVersions[*].Version' --output text 2>/dev/null || echo "")
for V in $VERSIONS; do
  aws lambda delete-layer-version --layer-name "$LAYER_NAME" --version-number "$V" 2>/dev/null || true
  echo "Deleted layer version: $LAYER_NAME:$V"
done

echo "=== Phase 6 cleanup complete ==="
