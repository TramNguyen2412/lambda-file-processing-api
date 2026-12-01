import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { getCorrelationId } from '../layer/auth';
import { jsonResponse } from '../layer/responseBuilder';

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const correlationId = getCorrelationId(event);
  return jsonResponse(
    200,
    {
      status: 'ok',
      service: 'service-health-monitor',
      phase: 'A',
      environment: process.env.ENVIRONMENT || 'dev',
      runtime: process.version,
      timestamp: new Date().toISOString(),
    },
    correlationId,
  );
}
