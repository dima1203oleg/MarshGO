import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const MODES = ['bus', 'marshrutka', 'trolleybus', 'tram', 'metro', 'carpool', 'taxi', 'train', 'bike', 'scooter', 'carsharing', 'transfer'];
const MODE_MAP = { bus: 'BUS', marshrutka: 'MINIBUS', trolleybus: 'TROLLEYBUS', tram: 'TRAM', metro: 'METRO', carpool: 'COMMUNITY', taxi: 'TAXI', train: 'RAIL', bike: 'BICYCLE', scooter: 'SCOOTER', carsharing: 'CARSHARING', transfer: 'TRANSFER' };
const TRUSTED_WALK_SOURCES = new Set(['osrm-foot-route', 'gtfs-pathway']);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const count = (values) => Object.fromEntries([...values.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
const increment = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
const geometryPoints = (geometry) => Array.isArray(geometry) ? geometry.length : geometry && Array.isArray(geometry.coordinates) ? geometry.coordinates.length : 0;
const finiteDate = (value) => Number.isFinite(Date.parse(value));

function distanceMeters(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const lat1 = a[1] * rad;
  const lat2 = b[1] * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function auditWalkingPolicy(itineraries, input, routeDistanceMeters) {
  const findings = [];
  const explicitLimit = input.preferences?.maxWalkingMeters;
  const intercity = routeDistanceMeters > 30_000;
  const accessLimit = intercity ? 15_000 : 900;
  const egressLimit = intercity ? 15_000 : 1_000;
  let maxEndpointWalkMeters = 0;
  let maxTransferWalkMeters = 0;
  let maxTotalWalkMeters = 0;
  for (const [journeyIndex, journey] of itineraries.entries()) {
    const legs = journey.legs ?? [];
    let total = 0;
    for (const [legIndex, leg] of legs.entries()) {
      if (leg.mode !== 'WALK') continue;
      const meters = leg.distanceMeters;
      if (!Number.isFinite(meters) || meters < 0) {
        findings.push({ code: 'WALK_DISTANCE_INVALID', journeyIndex, legIndex, meters: meters ?? null });
        continue;
      }
      total += meters;
      const points = leg.geometryPoints ?? geometryPoints(leg.routeGeometry);
      const trusted = TRUSTED_WALK_SOURCES.has(leg.source);
      if (!trusted && points > 0) findings.push({ code: 'ESTIMATED_WALK_HAS_GEOMETRY', journeyIndex, legIndex, source: leg.source });
      if (trusted && points === 0) findings.push({ code: 'WALK_SOURCE_GEOMETRY_MISSING', journeyIndex, legIndex, source: leg.source });
      const role = legIndex === 0 ? 'access' : legIndex === legs.length - 1 ? 'egress' : 'transfer';
      if (role === 'transfer') {
        maxTransferWalkMeters = Math.max(maxTransferWalkMeters, meters);
        if (meters > 400) findings.push({ code: 'WALK_TRANSFER_LIMIT_EXCEEDED', journeyIndex, legIndex, meters, limit: 400 });
      } else {
        maxEndpointWalkMeters = Math.max(maxEndpointWalkMeters, meters);
        const baseLimit = role === 'access' ? accessLimit : egressLimit;
        const limit = explicitLimit === undefined && trusted ? baseLimit * 1.3 : baseLimit;
        if (meters > limit) findings.push({ code: `WALK_${role.toUpperCase()}_LIMIT_EXCEEDED`, journeyIndex, legIndex, meters, limit });
      }
    }
    maxTotalWalkMeters = Math.max(maxTotalWalkMeters, total);
    if (explicitLimit !== undefined && total > explicitLimit) {
      findings.push({ code: 'WALK_TOTAL_PREFERENCE_EXCEEDED', journeyIndex, meters: total, limit: explicitLimit });
    }
  }
  return { findings, maxEndpointWalkMeters, maxTransferWalkMeters, maxTotalWalkMeters, policy: { intercity, accessLimit, egressLimit, transferLimit: 400, explicitLimit: explicitLimit ?? null } };
}

export function auditDirectedMatrix(source, archive) {
  const sourceNodes = Object.fromEntries(Object.entries(source.nodes).filter(([, node]) => node.routingPolicy === 'SEARCH_ONLY'));
  const units = Object.keys(sourceNodes).sort();
  const expectedPairs = units.flatMap((from) => units.filter((to) => from !== to).map((to) => `${from}->${to}`)).sort();
  const probes = archive.probes;
  const actualIds = probes.map((probe) => probe.id).sort();
  assert.equal(units.length, 25);
  assert.equal(expectedPairs.length, 600);
  assert.equal(new Set(actualIds).size, 600);
  assert.deepEqual(actualIds, expectedPairs);
  assert.equal(archive.expectedServerSha, archive.runtimeBefore?.commitSha);
  assert.equal(archive.expectedServerSha, archive.runtimeAfter?.commitSha);
  assert.equal(archive.runtimeBefore?.instanceId, archive.runtimeAfter?.instanceId);
  assert.equal(archive.runtimeBefore?.sourceState, 'clean');
  assert.equal(archive.runtimeAfter?.sourceState, 'clean');
  assert.equal(archive.releaseStatus, 'NOT_RELEASED');
  assert.equal(archive.controls.filter((control) => control.positiveControlPassed).length, 1);
  assert.equal(archive.negativeControls.length, 2);
  assert.ok(archive.negativeControls.every((control) => control.status === 'passed' && control.http === 400));

  const contractFindings = [];
  const walkingFindings = [];
  const providerGeometryGaps = [];
  const transitModes = new Map();
  const walkSources = new Map();
  const partialReasons = new Map();
  const providerErrors = new Map();
  const nodeStats = Object.fromEntries(units.map((unit) => [unit, { outbound: 0, outboundTransit: 0, inbound: 0, inboundTransit: 0, journeys: 0 }]));
  const counts = { directedPairs: probes.length, nonempty: 0, walkOnly: 0, empty: 0, error: 0, journeys: 0, transitWitnesses: 0, transitLegs: 0, transitLegsWithGeometry: 0, transitLegsWithoutGeometry: 0, walkLegs: 0, walkLegsWithGeometry: 0, walkLegsWithoutGeometry: 0, walkLegsOver1000Meters: 0, maxWalkMeters: 0, maxTotalWalkMeters: 0, maxTransferWalkMeters: 0, unknownFareZero: 0, partial: 0, truncated: 0, emptyWithDiagnostics: 0, emptyWithoutDiagnostics: 0 };
  const latencies = [];
  let maxTransfers = 0;
  let maxSegments = 0;

  for (const probe of probes) {
    const [from, to] = probe.id.split('->');
    assert.deepEqual(probe.regionIds, [from, to]);
    assert.deepEqual(probe.selectedModes, MODES);
    assert.equal(probe.http, 200);
    assert.equal(probe.input.departureAt, archive.departureAt);
    assert.equal(probe.input.strategy, 'BALANCED');
    assert.deepEqual(probe.input.preferences.allowedTransportTypes, MODES);
    const expectedOrigin = sourceNodes[from].station ?? sourceNodes[from].center;
    const expectedDestination = sourceNodes[to].station ?? sourceNodes[to].center;
    assert.deepEqual(probe.input.origin, expectedOrigin);
    assert.deepEqual(probe.input.destination, expectedDestination);
    assert.equal(probe.returnedCount, probe.itineraries.length);
    assert.ok(Number.isInteger(probe.candidateCount) && probe.candidateCount >= probe.returnedCount);
    for (const finding of probe.findings ?? []) contractFindings.push(`${probe.id}:${finding}`);
    latencies.push(probe.wallMs);
    nodeStats[from].outbound++;
    nodeStats[to].inbound++;
    if (probe.status === 'empty') {
      counts.empty++;
      const diagnostics = [...(probe.partialReasons ?? []), ...(probe.blockedProviders ?? []), ...(probe.providerErrors ?? [])];
      if (diagnostics.length) counts.emptyWithDiagnostics++; else counts.emptyWithoutDiagnostics++;
    } else if (probe.status === 'nonempty') {
      counts.nonempty++;
      nodeStats[from].outboundTransit++;
      nodeStats[to].inboundTransit++;
    } else if (probe.status === 'walk-only') counts.walkOnly++;
    else counts.error++;
    if (probe.partial === true) counts.partial++;
    if (probe.candidateGenerationTruncated === true) counts.truncated++;
    for (const reason of probe.partialReasons ?? []) increment(partialReasons, reason);
    for (const reason of probe.providerErrors ?? []) increment(providerErrors, reason);
    counts.journeys += probe.itineraries.length;
    const routeDistanceMeters = distanceMeters(probe.input.origin.coordinates, probe.input.destination.coordinates);
    const walkAudit = auditWalkingPolicy(probe.itineraries, probe.input, routeDistanceMeters);
    counts.maxTotalWalkMeters = Math.max(counts.maxTotalWalkMeters, walkAudit.maxTotalWalkMeters);
    counts.maxTransferWalkMeters = Math.max(counts.maxTransferWalkMeters, walkAudit.maxTransferWalkMeters);
    for (const finding of walkAudit.findings) walkingFindings.push({ probe: probe.id, ...finding });

    for (const journey of probe.itineraries) {
      nodeStats[from].journeys++;
      assert.ok(journey.id);
      assert.ok(Array.isArray(journey.legs) && journey.legs.length > 0);
      assert.ok(Number.isInteger(journey.transfers) && journey.transfers >= 0);
      assert.equal(journey.segmentCount, journey.legs.length);
      let previous = Date.parse(probe.input.departureAt);
      let journeyTransit = 0;
      for (const leg of journey.legs) {
        const departure = Date.parse(leg.departureAt);
        const arrival = Date.parse(leg.arrivalAt);
        if (!finiteDate(leg.departureAt) || !finiteDate(leg.arrivalAt) || arrival <= departure || departure < previous) contractFindings.push(`${probe.id}:LEG_CHRONOLOGY_INVALID`);
        if (leg.durationSeconds !== undefined && leg.durationSeconds !== (arrival - departure) / 1000) contractFindings.push(`${probe.id}:LEG_DURATION_MISMATCH`);
        previous = arrival;
        const points = leg.geometryPoints ?? 0;
        if (leg.mode === 'WALK') {
          counts.walkLegs++;
          if (points > 0) counts.walkLegsWithGeometry++; else counts.walkLegsWithoutGeometry++;
          counts.maxWalkMeters = Math.max(counts.maxWalkMeters, leg.distanceMeters ?? 0);
          if ((leg.distanceMeters ?? 0) > 1_000) counts.walkLegsOver1000Meters++;
          increment(walkSources, leg.source);
        } else {
          journeyTransit++;
          counts.transitLegs++;
          if (points > 0) counts.transitLegsWithGeometry++;
          else {
            counts.transitLegsWithoutGeometry++;
            providerGeometryGaps.push({ probe: probe.id, journeyId: journey.id, mode: leg.mode, source: leg.source, providerName: leg.providerName, routeName: leg.routeName, distanceMeters: leg.distanceMeters });
          }
          increment(transitModes, leg.mode);
          if (!MODES.some((category) => MODE_MAP[category] === leg.mode || (category === 'carpool' && leg.mode === 'COMMUNITY_DEMAND'))) contractFindings.push(`${probe.id}:EXCLUDED_MODE_RETURNED:${leg.mode}`);
        }
      }
      assert.equal(journey.transitModes.length, journeyTransit);
      if (journey.totalDurationSeconds !== undefined && journey.totalDurationSeconds !== (previous - Date.parse(probe.input.departureAt)) / 1000) contractFindings.push(`${probe.id}:JOURNEY_DURATION_MISMATCH`);
      if (journeyTransit > 0) counts.transitWitnesses++;
      maxTransfers = Math.max(maxTransfers, journey.transfers);
      maxSegments = Math.max(maxSegments, journey.segmentCount);
      if (journey.priceStatus === 'UNKNOWN' && journey.totalPriceMinor === 0) counts.unknownFareZero++;
    }
  }

  const serialized = JSON.stringify(archive);
  assert.ok(!/Bearer\s+[A-Za-z0-9._-]+/i.test(serialized));
  assert.ok(!/"accessToken"\s*:/i.test(serialized));
  assert.ok(!/"password"\s*:/i.test(serialized));
  assert.ok(!/postgres(?:ql)?:\/\//i.test(serialized));
  const observedTransitModes = [...transitModes.keys()].sort();
  const unobservedModes = MODES.filter((mode) => !observedTransitModes.includes(MODE_MAP[mode]) && !(mode === 'carpool' && observedTransitModes.includes('COMMUNITY_DEMAND')));
  const zeroTransitUnits = units.filter((unit) => nodeStats[unit].inboundTransit === 0 && nodeStats[unit].outboundTransit === 0);
  const acceptanceIssues = [];
  if (counts.error || counts.emptyWithoutDiagnostics || contractFindings.length || counts.unknownFareZero) acceptanceIssues.push('PROBE_CONTRACT_ACCEPTANCE_FAILED');
  if (walkingFindings.length) acceptanceIssues.push('WALKING_POLICY_VIOLATIONS');
  if (counts.transitLegsWithoutGeometry) acceptanceIssues.push('PROVIDER_TRANSIT_GEOMETRY_INCOMPLETE');
  if (counts.walkLegsWithoutGeometry) acceptanceIssues.push('WALK_GEOMETRY_INCOMPLETE');
  if (unobservedModes.length || counts.empty || zeroTransitUnits.length) acceptanceIssues.push('NATIONAL_MODE_COVERAGE_INCOMPLETE');
  if (counts.partial || counts.truncated) acceptanceIssues.push('PARTIAL_OR_TRUNCATED_RESPONSES');
  const sortedLatencies = latencies.slice().sort((a, b) => a - b);
  const percentile = (p) => sortedLatencies[Math.min(sortedLatencies.length - 1, Math.ceil(sortedLatencies.length * p) - 1)];
  return {
    auditHarness: 'qoder-national-directed-matrix-independent-audit-v1',
    auditedAt: new Date().toISOString(),
    artifact: { expectedServerSha: archive.expectedServerSha, departureAt: archive.departureAt, startedAt: archive.startedAt, completedAt: archive.completedAt, originalHarnessAcceptance: archive.acceptanceStatus },
    acceptance: {
      probeAcceptanceStatus: acceptanceIssues.includes('PROBE_CONTRACT_ACCEPTANCE_FAILED') ? 'FAILED' : 'PASSED',
      walkingPolicyAcceptanceStatus: walkingFindings.length ? 'FAILED' : 'PASSED',
      geometryAcceptanceStatus: counts.transitLegsWithoutGeometry || counts.walkLegsWithoutGeometry ? 'PARTIAL' : 'PASSED',
      nationalCoverageAcceptanceStatus: 'PARTIAL',
      releaseStatus: 'NOT_RELEASED', acceptanceIssues,
    },
    counts: { ...counts, maxTransfers, maxSegments },
    coverage: { administrativeUnits: units.length, policyExcludedUnits: ['crimea', 'sevastopol'], totalAdministrativeUnits: 27, nonemptyPercent: Number((counts.nonempty / 600 * 100).toFixed(2)), observedTransitModes, unobservedModes, zeroTransitUnits, nodeStats },
    geometry: { transitCoveragePercent: Number((counts.transitLegsWithGeometry / counts.transitLegs * 100).toFixed(2)), walkCoveragePercent: Number((counts.walkLegsWithGeometry / counts.walkLegs * 100).toFixed(2)), providerGeometryGaps, walkSources: count(walkSources) },
    diagnostics: { contractFindings: [...new Set(contractFindings)], walkingFindings, partialReasons: count(partialReasons), providerErrors: count(providerErrors) },
    observedTransitLegs: count(transitModes),
    latencyMs: { count: sortedLatencies.length, p50: percentile(0.5), p95: percentile(0.95), max: sortedLatencies.at(-1) ?? null },
    limitations: [
      'One departure instant and BALANCED strategy do not establish service at other dates, hours or strategies.',
      'Administrative-center and station references do not cover every district, village, suburb or arbitrary address.',
      'WALK-only responses are not transit witnesses; empty responses are measurements, not proof that no service exists.',
      'Partial and truncated responses prevent a completeness claim; unknown fares are not zero fares.',
      'A scheduled leg without provider geometry remains a provider-data gap, not permission to invent a route line.',
    ],
  };
}

function main() {
  const started = performance.now();
  const [sourcePath, archivePath, outputPath] = process.argv.slice(2);
  assert.ok(sourcePath && archivePath && outputPath, 'Usage: node ops/scripts/national-directed-matrix-audit.mjs <source.json> <matrix.json> <audit.json>');
  const sourceBytes = readFileSync(sourcePath);
  const archiveBytes = readFileSync(archivePath);
  const source = JSON.parse(sourceBytes);
  const archive = JSON.parse(archiveBytes);
  assert.equal(sha256(sourceBytes), archive.sourceNodeSnapshotSha256);
  const result = auditDirectedMatrix(source, archive);
  result.artifact.bytes = archiveBytes.length;
  result.artifact.sha256 = sha256(archiveBytes);
  result.artifact.sourceSha256 = sha256(sourceBytes);
  result.auditDurationMs = Math.round(performance.now() - started);
  writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ acceptance: result.acceptance, counts: result.counts, artifact: result.artifact }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
