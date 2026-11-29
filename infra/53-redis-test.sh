#!/usr/bin/env bash
# infra/53-redis-test.sh
# Tests Phase 6C L2 ElastiCache Redis/Valkey vs L1 Container Cache vs PostgreSQL DB.

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/50-vars-phase6.sh"

API_ID=$(aws apigatewayv2 get-apis --query "Items[?Name=='${API_NAME}'].ApiId | [0]" --output text)
API_URL="https://${API_ID}.execute-api.${AWS_REGION}.amazonaws.com/dev"

if [ -z "${FILE_ID:-}" ]; then
  echo "Usage: FILE_ID=<uuid> bash infra/53-redis-test.sh"
  exit 1
fi

echo "=== 1. Cold/DB Miss (populates Redis + Container Cache) ==="
curl -sS "$API_URL/file/$FILE_ID?skipLocalCache=true" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log('source='+d.source,'latencyMs='+d.latencyMs,'containerId='+d.containerId)"

echo "=== 2. L2 ElastiCache Hit (skipLocalCache=true) ==="
for i in 1 2 3; do
  curl -sS "$API_URL/file/$FILE_ID?skipLocalCache=true" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log('redis_req=$i','source='+d.source,'latencyMs='+d.latencyMs)"
done

echo "=== 3. L1 Container Cache Hit ==="
for i in 1 2; do
  curl -sS "$API_URL/file/$FILE_ID" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log('local_req=$i','source='+d.source,'latencyMs='+d.latencyMs)"
done
