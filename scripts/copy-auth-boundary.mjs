#!/usr/bin/env node
// tsc emits the .ts wrapper but does not copy the shared .mjs dependency.
// Keep the runtime image and the release gate on the same boundary module.
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'src/services/authDeploymentBoundary.mjs');
const targetDir = path.join(root, 'dist/services');
mkdirSync(targetDir, { recursive: true });
copyFileSync(source, path.join(targetDir, 'authDeploymentBoundary.mjs'));
console.log('copied authDeploymentBoundary.mjs to dist/services');
