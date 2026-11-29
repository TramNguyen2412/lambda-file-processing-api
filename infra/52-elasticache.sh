#!/usr/bin/env bash
# infra/52-elasticache.sh
# (Optional 6C) Provisions ElastiCache Valkey/Redis (cache.t4g.micro) inside the VPC
# and configures REDIS_HOST/REDIS_PORT on lambda-file-api-file-query.
# NOTE: ElastiCache incurs hourly charges (~$0.0128/h). Run 59-cleanup-phase6.sh when done.

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/50-vars-phase6.sh"

echo "=== Phase 6C (Optional): Provisioning ElastiCache (cache.t4g.micro) ==="

VPC_ID="${VPC_ID:-$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)}"
SUBNET_IDS="${SUBNET_IDS:-$(aws ec2 describe-subnets --filters Name=vpc-id,Values="$VPC_ID" --query 'Subnets[0:2].SubnetId' --output text | tr '\t' ',')}"
SG_LAMBDA=$(aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$VPC_ID" "Name=group-name,Values=$SG_LAMBDA_NAME" --query 'SecurityGroups[0].GroupId' --output text)

# 1. Security Group for Redis/Valkey (TCP 6379 from SG_LAMBDA)
SG_REDIS=$(aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$VPC_ID" "Name=group-name,Values=$SG_REDIS_NAME" --query 'SecurityGroups[0].GroupId' --output text)
if [ -z "$SG_REDIS" ] || [ "$SG_REDIS" = "None" ]; then
  SG_REDIS=$(aws ec2 create-security-group --group-name "$SG_REDIS_NAME" --description "ElastiCache Redis SG for $PROJECT" --vpc-id "$VPC_ID" --query 'GroupId' --output text)
fi
aws ec2 authorize-security-group-ingress --group-id "$SG_REDIS" --protocol tcp --port 6379 --source-group "$SG_LAMBDA" 2>/dev/null || true
echo "Redis SG: $SG_REDIS"

# 2. Cache Subnet Group
IFS=',' read -ra SUBNET_ARRAY <<< "$SUBNET_IDS"
aws elasticache create-cache-subnet-group \
  --cache-subnet-group-name "$REDIS_SUBNET_GROUP" \
  --cache-subnet-group-description "ElastiCache subnet group for $PROJECT" \
  --subnet-ids "${SUBNET_ARRAY[@]}" >/dev/null 2>&1 || true

# 3. Create ElastiCache Redis OSS cluster (single node cache.t4g.micro)
if ! aws elasticache describe-cache-clusters --cache-cluster-id "$REDIS_CLUSTER_ID" >/dev/null 2>&1; then
  aws elasticache create-cache-cluster \
    --cache-cluster-id "$REDIS_CLUSTER_ID" \
    --engine redis \
    --cache-node-type cache.t4g.micro \
    --num-cache-nodes 1 \
    --cache-subnet-group-name "$REDIS_SUBNET_GROUP" \
    --security-group-ids "$SG_REDIS" \
    --tags Key=Project,Value="$PROJECT" Key=Phase,Value=phase6 >/dev/null
  echo "Waiting for ElastiCache cluster $REDIS_CLUSTER_ID to become available (several minutes)..."
  aws elasticache wait cache-cluster-available --cache-cluster-id "$REDIS_CLUSTER_ID"
fi

REDIS_HOST=$(aws elasticache describe-cache-clusters --cache-cluster-id "$REDIS_CLUSTER_ID" --show-cache-node-info --query 'CacheClusters[0].CacheNodes[0].Endpoint.Address' --output text)
REDIS_PORT=$(aws elasticache describe-cache-clusters --cache-cluster-id "$REDIS_CLUSTER_ID" --show-cache-node-info --query 'CacheClusters[0].CacheNodes[0].Endpoint.Port' --output text)
echo "ElastiCache Endpoint: ${REDIS_HOST}:${REDIS_PORT}"

# 4. Update file-query Lambda with ioredis bundle + REDIS_HOST
SECRET_ARN=$(aws secretsmanager describe-secret --secret-id "$DB_SECRET_NAME" --query 'ARN' --output text)
aws lambda update-function-code --function-name "$FN_FILE_QUERY" --zip-file "fileb://${ZIP_DIR}/${FN_FILE_QUERY}.zip" >/dev/null
aws lambda wait function-updated --function-name "$FN_FILE_QUERY"
aws lambda update-function-configuration \
  --function-name "$FN_FILE_QUERY" \
  --environment "Variables={DB_SECRET_ARN=${SECRET_ARN},REDIS_HOST=${REDIS_HOST},REDIS_PORT=${REDIS_PORT}}" >/dev/null
aws lambda wait function-updated --function-name "$FN_FILE_QUERY"

echo "=== Phase 6C ElastiCache setup complete ==="
