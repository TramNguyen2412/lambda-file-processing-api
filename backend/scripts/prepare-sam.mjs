#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const backendRoot = resolve(__dirname, '..');
const distDir = resolve(backendRoot, 'dist');
const distLayerDir = resolve(backendRoot, 'dist-layer');

const rootPkg = JSON.parse(readFileSync(resolve(backendRoot, 'package.json'), 'utf8'));
const deps = rootPkg.dependencies || {};

// 1. Clean previous SAM staging directories
rmSync(distDir, { recursive: true, force: true });
rmSync(distLayerDir, { recursive: true, force: true });

// 2. Compile production handlers & layer modules into backend/dist/ (rootDir=src -> dist/handlers/*.js)
execSync('npx tsc -p tsconfig.build.json', { cwd: backendRoot, stdio: 'inherit' });

// 3. Provide minimal package.json in backend/dist/ so `sam build` runs cleanly without duplicating layer deps
mkdirSync(distDir, { recursive: true });
writeFileSync(
  resolve(distDir, 'package.json'),
  JSON.stringify(
    {
      name: 'service-health-monitor-lambdas',
      version: rootPkg.version || '1.0.0',
      private: true,
      dependencies: {},
    },
    null,
    2,
  ) + '\n',
);

// 4. Populate backend/dist-layer/package.json with shared runtime dependencies for CommonLayer
mkdirSync(distLayerDir, { recursive: true });
writeFileSync(
  resolve(distLayerDir, 'package.json'),
  JSON.stringify(
    {
      name: 'shm-common-layer',
      version: rootPkg.version || '1.0.0',
      private: true,
      dependencies: {
        pg: deps.pg,
        '@aws-sdk/client-apigatewaymanagementapi': deps['@aws-sdk/client-apigatewaymanagementapi'],
        '@aws-sdk/client-s3': deps['@aws-sdk/client-s3'],
        '@aws-sdk/client-secrets-manager': deps['@aws-sdk/client-secrets-manager'],
        '@aws-sdk/client-ses': deps['@aws-sdk/client-ses'],
        '@aws-sdk/client-sns': deps['@aws-sdk/client-sns'],
        '@aws-sdk/client-sqs': deps['@aws-sdk/client-sqs'],
        '@aws-sdk/lib-storage': deps['@aws-sdk/lib-storage'],
        '@aws-sdk/s3-request-presigner': deps['@aws-sdk/s3-request-presigner'],
        'cron-parser': deps['cron-parser'],
        exceljs: deps.exceljs,
      },
    },
    null,
    2,
  ) + '\n',
);

console.log('Prepared backend/dist/ and backend/dist-layer/ for SAM build.');
