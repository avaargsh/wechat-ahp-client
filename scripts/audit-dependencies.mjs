import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptsLowSeverityAuditExit, isCompleteAuditReport, summarizeAuditReport } from './audit-report-policy.mjs';

const exceptionFile = new URL('../security/dependency-audit-exceptions.json', import.meta.url);
const { exceptions } = JSON.parse(readFileSync(exceptionFile, 'utf8'));
const exceptionByAdvisory = new Map(exceptions.map((exception) => [exception.advisory, exception]));
const today = new Date().toISOString().slice(0, 10);
// Keep the installer and lockfile at pnpm 10. The audit-only client uses the
// registry Bulk API so two affected versions do not inflate the advisory count.
const clientVersion = '11.25.0';
const clientIntegrity = 'XN6SW08HX3Jetx+64YpC/+eEUkeJ8ZthxzHLhyHsKKruFg4BqNWvT+2ypCzb8wDv4j2zVrDUoXtNY+EfirfJVg==';
const registry = 'https://registry.npmjs.org';

function auditLockedGraph() {
  const temp = mkdtempSync(join(tmpdir(), 'wechat-dependency-audit-'));
  try {
    const tarball = join(temp, 'pnpm.tgz');
    execFileSync('curl', [
      '--fail', '--silent', '--show-error', '--proto', '=https',
      '--max-time', '45', '--retry', '2',
      '--output', tarball, `${registry}/pnpm/-/pnpm-${clientVersion}.tgz`,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    const digest = createHash('sha512').update(readFileSync(tarball)).digest('base64');
    if (digest !== clientIntegrity) throw new Error('Audit client digest mismatch');
    execFileSync('tar', ['-xzf', tarball, '-C', temp], { stdio: ['ignore', 'ignore', 'pipe'] });

    // pnpm audit reads the graph directly from the lockfile. A lockfile-only
    // directory prevents the audit client interpreting pnpm 10 workspace settings.
    const graph = join(temp, 'locked-graph');
    mkdirSync(graph);
    copyFileSync(new URL('../pnpm-lock.yaml', import.meta.url), join(graph, 'pnpm-lock.yaml'));
    console.log(`Checking locked graph with pnpm audit ${clientVersion}`);
    // Do not ask the client to pre-filter severity: the policy below must see
    // all advisory details to validate the report's counts before applying High.
    return spawnSync(process.execPath, [
      join(temp, 'package', 'bin', 'pnpm.mjs'), 'audit', '--json', `--registry=${registry}`,
    ], { cwd: graph, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

let audit;
try {
  audit = auditLockedGraph();
} catch (error) {
  console.error(`Unable to prepare pinned audit client: ${error.code ?? error.message}`);
  process.exit(1);
}

if (audit.error) {
  console.error(`Unable to run pnpm audit: ${audit.error.message}`);
  process.exit(1);
}

let report;
try {
  report = JSON.parse(audit.stdout);
} catch {
  console.error('pnpm audit did not return valid JSON. Failing closed.');
  if (audit.stderr) console.error(audit.stderr.trim());
  process.exit(1);
}

if (!isCompleteAuditReport(report)) {
  console.error('pnpm audit returned an incomplete or inconsistent advisory map/metadata. Failing closed.');
  const counts = summarizeAuditReport(report);
  // Emit only bounded severity counts. Malformed registry payloads may contain
  // arbitrary data and should not be copied wholesale into public CI logs.
  console.error(JSON.stringify(counts ?? { diagnostic: 'invalid-audit-report-shape' }));
  process.exit(1);
}

const highAdvisories = Object.values(report.advisories).filter((advisory) =>
  ['high', 'critical'].includes(advisory.severity),
);
const failures = [];

for (const advisory of highAdvisories) {
  const id = advisory.github_advisory_id;
  const exception = exceptionByAdvisory.get(id);
  if (!exception) {
    failures.push(`${id ?? `npm:${advisory.id}`} ${advisory.module_name}: no active exception`);
    continue;
  }

  if (today >= exception.expiresOn) {
    failures.push(`${id} ${exception.package}: exception expired on ${exception.expiresOn}`);
    continue;
  }

  if (advisory.module_name !== exception.package) {
    failures.push(`${id}: expected package ${exception.package}, found ${advisory.module_name}`);
    continue;
  }

  const findings = (advisory.findings ?? []).flatMap((finding) =>
    (finding.paths ?? []).map((path) => ({ version: finding.version, path })),
  );
  const expected = exception.versions.flatMap((version) =>
    exception.paths.map((path) => ({ version, path })),
  );
  const sortFindings = (items) =>
    items.map(({ version, path }) => `${version}\t${path}`).sort().join('\n');

  if (sortFindings(findings) !== sortFindings(expected)) {
    failures.push(`${id} ${exception.package}: affected version or dependency path changed`);
    continue;
  }

  console.warn(
    `TIME-BOXED EXCEPTION ${id} ${exception.package}; expires ${exception.expiresOn}. ${exception.isolation}`,
  );
}

if (failures.length > 0) {
  console.error('Dependency audit failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

// An execution/transport anomaly must never be interpreted as a valid audit,
// even when the parsed JSON happens to contain no High findings.
if (!Number.isInteger(audit.status) || audit.status < 0 || audit.status > 1 ||
    audit.signal !== null || typeof audit.stderr !== 'string' || audit.stderr.trim() !== '') {
  console.error(`pnpm audit execution failed: status=${audit.status ?? 'unknown'} signal=${audit.signal ?? 'none'}.`);
  if (audit.stderr) console.error(audit.stderr.slice(0, 2000));
  process.exit(1);
}

if (audit.status !== 0 && highAdvisories.length === 0) {
  if (acceptsLowSeverityAuditExit(audit, report)) {
    console.warn('pnpm audit exit=1, but complete advisory and metadata counts prove High=0, Critical=0; lower-severity-only findings are below the declared High threshold.');
  } else {
  // pnpm can return a nonzero status without exposing a High advisory in the
  // expected map. Keep the gate RED and print bounded, non-secret JSON
  // diagnostics so CI can distinguish registry/tooling failures from policy.
  const severityCounts = Object.values(report.advisories).reduce((counts, item) => {
    const severity = String(item.severity ?? 'unknown');
    counts[severity] = (counts[severity] ?? 0) + 1;
    return counts;
  }, {});
  console.error(JSON.stringify({
    exitCode: audit.status,
    signal: audit.signal,
    severityCounts,
    error: report.error ?? null,
    metadata: report.metadata ?? null,
    stderr: audit.stderr?.slice(0, 2000) ?? '',
  }));
  console.error(`pnpm audit failed with exit code ${audit.status ?? 'unknown'}.`);
  process.exit(1);
  }
}

console.log(`Dependency audit passed with ${highAdvisories.length} exact, unexpired high-severity exception(s).`);
