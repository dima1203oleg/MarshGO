import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditDirectedMatrix, auditWalkingPolicy } from '../ops/scripts/national-directed-matrix-audit.mjs';

type Leg = { mode: string; distanceMeters?: number; source: string; geometryPoints: number };

const walk = (meters: number, source = 'walking-grid-estimate'): Leg => ({
  mode: 'WALK', distanceMeters: meters, source, geometryPoints: source === 'walking-grid-estimate' ? 0 : 2,
});
const transit = (geometryPoints = 2): Leg => ({ mode: 'RAIL', source: 'gtfs-static', geometryPoints });
const journey = (legs: Leg[]) => ({ legs });

test('allows the deployed 15 km intercity endpoint policy without calling it urban walking', () => {
  const result = auditWalkingPolicy([journey([walk(11_157), transit(), walk(834)])], {}, 126_131);
  assert.deepEqual(result.findings, []);
  assert.equal(result.maxEndpointWalkMeters, 11_157);
});

test('rejects the same long walk under urban endpoint limits', () => {
  const result = auditWalkingPolicy([journey([walk(11_157), transit()])], {}, 5_000);
  assert.ok(result.findings.some((finding) => finding.code === 'WALK_ACCESS_LIMIT_EXCEEDED'));
});

test('enforces the 400 m transfer limit independently of endpoint reach', () => {
  const result = auditWalkingPolicy([journey([transit(), walk(401), transit()])], {}, 126_131);
  assert.ok(result.findings.some((finding) => finding.code === 'WALK_TRANSFER_LIMIT_EXCEEDED'));
});

test('honors an explicit total walking preference as a hard cap', () => {
  const result = auditWalkingPolicy([journey([walk(700), transit(), walk(700)])], {
    preferences: { maxWalkingMeters: 1_000 },
  }, 126_131);
  assert.ok(result.findings.some((finding) => finding.code === 'WALK_TOTAL_PREFERENCE_EXCEEDED'));
});

test('rejects synthetic geometry on an estimated walk', () => {
  const result = auditWalkingPolicy([journey([{ ...walk(100), geometryPoints: 2 }, transit()])], {}, 126_131);
  assert.ok(result.findings.some((finding) => finding.code === 'ESTIMATED_WALK_HAS_GEOMETRY'));
});

test('rejects an urban egress beyond the deployed 1000 m default', () => {
  const result = auditWalkingPolicy([journey([transit(), walk(1_001)])], {}, 5_000);
  assert.ok(result.findings.some((finding) => finding.code === 'WALK_EGRESS_LIMIT_EXCEEDED'));
});

test('fails closed on a missing directed pair or changed runtime identity', () => {
  const source = JSON.parse(readFileSync(new URL('../docs/evidence/national-segment-matrix-2026-11-28-4c6e8a6-corrected-v2.json', import.meta.url), 'utf8'));
  const archive = JSON.parse(readFileSync(new URL('../docs/evidence/national-directed-matrix-2026-11-28-4c6e8a6.json', import.meta.url), 'utf8'));
  const incomplete = structuredClone(archive);
  incomplete.probes.pop();
  assert.throws(() => auditDirectedMatrix(source, incomplete), assert.AssertionError);
  const changedRuntime = structuredClone(archive);
  changedRuntime.runtimeAfter.instanceId = 'changed-instance';
  assert.throws(() => auditDirectedMatrix(source, changedRuntime), assert.AssertionError);
});

test('separates provider geometry gaps from HTTP response-contract acceptance', () => {
  const source = JSON.parse(readFileSync(new URL('../docs/evidence/national-segment-matrix-2026-11-28-4c6e8a6-corrected-v2.json', import.meta.url), 'utf8'));
  const archive = JSON.parse(readFileSync(new URL('../docs/evidence/national-directed-matrix-2026-11-28-4c6e8a6.json', import.meta.url), 'utf8'));
  const result = auditDirectedMatrix(source, archive);
  assert.equal(result.acceptance.probeAcceptanceStatus, 'PASSED');
  assert.equal(result.acceptance.walkingPolicyAcceptanceStatus, 'PASSED');
  assert.equal(result.acceptance.geometryAcceptanceStatus, 'PARTIAL');
  assert.equal(result.acceptance.nationalCoverageAcceptanceStatus, 'PARTIAL');
  assert.equal(result.acceptance.releaseStatus, 'NOT_RELEASED');
  assert.equal(result.counts.directedPairs, 600);
  assert.equal(result.counts.transitLegsWithoutGeometry, 2);
  assert.equal(result.counts.walkLegsOver1000Meters, 423);
  assert.equal(result.counts.maxWalkMeters, 11_157);
  assert.ok(result.acceptance.acceptanceIssues.includes('PROVIDER_TRANSIT_GEOMETRY_INCOMPLETE'));
  assert.ok(result.acceptance.acceptanceIssues.includes('NATIONAL_MODE_COVERAGE_INCOMPLETE'));
});
