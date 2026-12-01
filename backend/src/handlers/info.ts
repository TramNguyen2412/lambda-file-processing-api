import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { getCorrelationId } from '../layer/auth';
import { jsonResponse } from '../layer/responseBuilder';

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const correlationId = getCorrelationId(event);
  return jsonResponse(
    200,
    {
      product: 'Service Health & Incident Management Platform',
      region: process.env.AWS_REGION || 'ap-southeast-2',
      phase: 'A',
      capabilities: ['cognito-jwt-auth', 'multi-workspace-rbac', 'ses-invitations'],
    },
    correlationId,
  );
}
