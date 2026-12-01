import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { emitMetric, sanitizeLogContext, scrubSensitiveString } from '../src/layer/logger';

const repoRoot = path.resolve(__dirname, '..', '..', '..');

test('Logger redacts nested sensitive keys and scrubs JWTs/query-string secrets', () => {
  const scrubbed = scrubSensitiveString(
    'Failed calling https://example.com/cb?token=abc123&ticket=xyz789 with Bearer eyJhbGciOi.eyJzdWIiOiIxIn0.sig123',
  );
  assert.equal(scrubbed.includes('abc123'), false);
  assert.equal(scrubbed.includes('xyz789'), false);
  assert.equal(scrubbed.includes('eyJhbGciOi'), false);

  const ctx = sanitizeLogContext({
    correlationId: 'corr-1',
    nested: {
      ticketId: 'secret-ticket',
      queryStringParameters: { ticket: 'secret' },
      authorization: 'Bearer aaa.bbb.ccc',
    },
  });
  const nested = ctx.nested as Record<string, unknown>;
  assert.equal(nested.ticketId, '[REDACTED]');
  assert.equal(nested.queryStringParameters, '[REDACTED]');
  assert.equal(nested.authorization, '[REDACTED]');
});

test('emitMetric outputs valid CloudWatch EMF JSON', () => {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (msg?: unknown) => logs.push(String(msg));
  try {
    emitMetric('HealthCheckLatencyMs', 42, 'Milliseconds', { Environment: 'dev' });
  } finally {
    console.log = origLog;
  }
  const parsed = JSON.parse(logs[0]);
  assert.equal(parsed._aws.CloudWatchMetrics[0].Namespace, 'SHM/Platform');
  assert.equal(parsed.HealthCheckLatencyMs, 42);
});

test('SAM templates pass security, least-privilege IAM, retention, and timeout invariants', () => {
  const appYaml = fs.readFileSync(path.join(repoRoot, 'template.yaml'), 'utf8');
  const dbYaml = fs.readFileSync(path.join(repoRoot, 'template-database.yaml'), 'utf8');

  // 1. No VpcConfig in Globals.Function
  const globalsSection = appYaml.split('Parameters:')[0];
  assert.equal(/VpcConfig:/m.test(globalsSection), false);

  // 2. Every Lambda function has a unique dedicated IAM Role (no shared roles)
  const roleMatches = [...appYaml.matchAll(/^\s+Role:\s+!GetAtt\s+(\w+)\.Arn/gm)].map((m) => m[1]);
  assert.equal(roleMatches.length, 25, `Expected 25 Lambda functions, found ${roleMatches.length}`);
  assert.equal(new Set(roleMatches).size, 25, 'Every Lambda must have its own dedicated IAM Role');

  // 3. No wildcard Resource: '*' in template.yaml IAM policies
  assert.equal(/Resource:\s*['"]\*['"]/m.test(appYaml), false);

  // 4. WebSocket DataTraceEnabled is false & CloudFront Security Headers Policy attached
  assert.equal(/DataTraceEnabled:\s*false/m.test(appYaml), true);
  assert.equal(/ResponseHeadersPolicyId:\s*!Ref\s+FrontendResponseHeadersPolicy/m.test(appYaml), true);

  // 5. Retain policy on FcmServiceAccountSecret & DBSubnetGroup in template-database.yaml (Aurora Express provisioned separately)
  assert.equal(
    /FcmServiceAccountSecret:[\s\S]*?DeletionPolicy:\s*Retain/m.test(dbYaml),
    true,
    'Expected Retain on FcmServiceAccountSecret',
  );
  assert.equal(/Type:\s*AWS::RDS::DBSubnetGroup/m.test(dbYaml), true);
  assert.equal(/shm\/dev\/db-credentials/m.test(dbYaml), false);

  // 6. SES bounce/complaint SNS -> SQS wiring in template.yaml
  assert.equal(/Type:\s*AWS::SES::ConfigurationSetEventDestination/m.test(appYaml), true);
  assert.equal(/TopicARN:\s*!Ref\s+SesBounceTopic/m.test(appYaml), true);

  // 7. ReportQueue VisibilityTimeout (720) >= 6 * ReportGeneratorFunction Timeout (120)
  assert.equal(/QueueName:\s*!Sub shm-report-queue-\$\{Environment\}[\s\S]*?VisibilityTimeout:\s*720/m.test(appYaml), true);
  assert.equal(/FunctionName:\s*!Sub shm-report-generator-\$\{Environment\}[\s\S]*?Timeout:\s*120/m.test(appYaml), true);
});

test('SQL migrations contain all required public status page, incident, and report schema elements', () => {
  const sqlDir = path.join(repoRoot, 'sql', 'shm');
  const allSql = ['001_phase_a_foundation.sql', '002_phase_b_monitoring.sql', '003_phase_c_incidents_notifications.sql', '004_phase_d_reports.sql']
    .map((f) => fs.readFileSync(path.join(sqlDir, f), 'utf8'))
    .join('\n');

  for (const required of [
    'status_page_enabled',
    'idx_incidents_open_monitor',
    'idx_services_public',
    'idx_incidents_public',
    'idx_maint_public',
    'scheduled_reports',
    'report_runs',
    'occurrence_key',
  ]) {
    assert.equal(allSql.includes(required), true, `Missing required SQL element: ${required}`);
  }
});
