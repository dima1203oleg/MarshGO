import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { assertMaterializedWorktreeClean } from './materialized-worktree.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = join(root, 'RELEASE_MANIFEST.json');
const releaseRoot = join(root, '.release');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--server-only')) {
  throw new Error(`Unknown materialization option: ${args.join(' ')}`);
}
const serverOnly = args[0] === '--server-only';
const sha = (name) => {
  const value = manifest[name];
  if (!/^[a-f0-9]{40}$/.test(value ?? '')) throw new Error(`RELEASE_MANIFEST.json has invalid ${name}`);
  return value;
};

function git(directory, args) {
  const output = execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  // Leading spaces in porcelain status encode unstaged-only changes. Preserve
  // them so the materialized-worktree guard can distinguish ` M` from `M `.
  return args[0] === 'status' ? output.trimEnd() : output.trim();
}

function assertRealDirectory(path, description) {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Refusing non-directory or symbolic link ${description}: ${path}`);
    }
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function checkout(name, repository, revision) {
  const destination = join(releaseRoot, `${name}-${revision}`);
  const remote = `https://github.com/dima1203oleg/${repository}.git`;
  if (!assertRealDirectory(destination, `${name} pinned checkout`)) {
    execFileSync('git', ['clone', '--no-checkout', remote, destination], { stdio: 'inherit' });
    git(destination, ['checkout', '--detach', revision]);
  }
  const actualRemote = git(destination, ['remote', 'get-url', 'origin']);
  if (actualRemote !== remote) throw new Error(`${name} checkout origin mismatch: expected ${remote}, got ${actualRemote}`);
  const actual = git(destination, ['rev-parse', 'HEAD']);
  if (actual !== revision) throw new Error(`${name} checkout SHA mismatch: expected ${revision}, got ${actual}`);
  return destination;
}

function installGeneratedFile(source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  try {
    const existing = lstatSync(destination);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error(`Refusing non-regular generated build input: ${destination}`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  copyFileSync(source, destination);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function sha256File(path) {
  return sha256(readFileSync(path));
}

if (existsSync(releaseRoot)) assertRealDirectory(releaseRoot, 'release directory');
mkdirSync(releaseRoot, { recursive: true });
const serverSha = sha('server_sha');
const server = checkout('server', 'MarshGO-Server', serverSha);
if (serverOnly) {
  installGeneratedFile(join(root, 'ops/docker/Dockerfile.server'), join(server, 'Dockerfile.marshgo'));
  installGeneratedFile(join(root, 'ops/docker/server.dockerignore'), join(server, '.dockerignore'));
  assertMaterializedWorktreeClean(
    git(server, ['status', '--porcelain=v1', '--untracked-files=all']),
    ['Dockerfile.marshgo', '.dockerignore'],
    'Server',
  );
  const materialization = {
    schemaVersion: 2,
    mode: 'server-only',
    source: { serverSha, integrationSha: sha('integration_sha') },
    sourceTrees: {
      server: {
        generatedInputs: ['Dockerfile.marshgo', '.dockerignore'],
        dockerfileSha256: sha256File(join(server, 'Dockerfile.marshgo')),
        dockerignoreSha256: sha256File(join(server, '.dockerignore')),
      },
    },
    pinnedSourceTreesClean: true,
  };
  writeFileSync(join(releaseRoot, 'materialized.json'), `${JSON.stringify(materialization, null, 2)}\n`);
  process.stdout.write(`Materialized canonical Server for integration: ${serverSha}\n`);
  process.exit(0);
}
const siteSha = sha('site_sha');
const adminSha = sha('admin_sha');
const partnerSha = sha('partner_sha');
const site = checkout('site', 'MarshGO-Site', siteSha);
const admin = checkout('admin', 'MarshGO-Admin', adminSha);
const partner = checkout('partner', 'MarshGO-Partner', partnerSha);

installGeneratedFile(join(root, 'ops/docker/Dockerfile.server'), join(server, 'Dockerfile.marshgo'));
installGeneratedFile(join(root, 'ops/docker/server.dockerignore'), join(server, '.dockerignore'));
installGeneratedFile(join(root, 'ops/docker/Dockerfile.site'), join(site, 'Dockerfile.marshgo'));
installGeneratedFile(join(root, 'ops/docker/site.dockerignore'), join(site, '.dockerignore'));
for (const directory of [admin, partner]) {
  installGeneratedFile(join(root, 'ops/docker/Dockerfile.portal'), join(directory, 'Dockerfile.marshgo'));
  installGeneratedFile(join(root, 'ops/docker/portal.dockerignore'), join(directory, '.dockerignore'));
  installGeneratedFile(join(root, 'deploy/nginx.conf'), join(directory, 'deploy/nginx.conf'));
}
const siteDeploy = join(site, 'deploy');
try {
  const deployDirectory = lstatSync(siteDeploy);
  if (!deployDirectory.isDirectory() || deployDirectory.isSymbolicLink()) {
    throw new Error(`Refusing non-directory Site deploy path: ${siteDeploy}`);
  }
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
mkdirSync(siteDeploy, { recursive: true });
installGeneratedFile(join(root, 'deploy/nginx.conf'), join(siteDeploy, 'nginx.conf'));

const generatedInputs = {
  server: ['Dockerfile.marshgo', '.dockerignore'],
  site: ['Dockerfile.marshgo', '.dockerignore', 'deploy/nginx.conf'],
  admin: ['Dockerfile.marshgo', '.dockerignore', 'deploy/nginx.conf'],
  partner: ['Dockerfile.marshgo', '.dockerignore', 'deploy/nginx.conf'],
};
for (const [name, directory] of [['Server', server], ['Site', site], ['Admin', admin], ['Partner', partner]]) {
  assertMaterializedWorktreeClean(
    git(directory, ['status', '--porcelain=v1', '--untracked-files=all']),
    generatedInputs[name.toLowerCase()],
    name,
  );
}

let compose = readFileSync(join(root, 'compose.production.yml'), 'utf8');
compose = compose.replaceAll('context: .\n      dockerfile: Dockerfile.api', `context: ${JSON.stringify(server)}\n      dockerfile: Dockerfile.marshgo`);
compose = compose.replace('context: .\n      dockerfile: Dockerfile.web', `context: ${JSON.stringify(site)}\n      dockerfile: Dockerfile.marshgo`);
compose = compose.replace('context: .\n      dockerfile: Dockerfile.admin', `context: ${JSON.stringify(admin)}\n      dockerfile: Dockerfile.marshgo`);
compose = compose.replace('context: .\n      dockerfile: Dockerfile.partner', `context: ${JSON.stringify(partner)}\n      dockerfile: Dockerfile.marshgo`);
compose = compose.replace('./deploy/Caddyfile:/etc/caddy/Caddyfile:ro', `${join(root, 'deploy/Caddyfile')}:/etc/caddy/Caddyfile:ro`);
if (compose.includes('context: .\n      dockerfile: Dockerfile.') || compose.includes('./deploy/Caddyfile')) {
  throw new Error('Could not bind every production build and proxy config to the pinned release source/configuration.');
}
writeFileSync(join(releaseRoot, 'compose.production.yml'), compose);
const materialization = {
  schemaVersion: 2,
  source: { serverSha, siteSha, adminSha, partnerSha, integrationSha: manifest.integration_sha },
  sourceTrees: {
    server: {
      generatedInputs: generatedInputs.server,
      dockerfileSha256: sha256File(join(server, 'Dockerfile.marshgo')),
      dockerignoreSha256: sha256File(join(server, '.dockerignore')),
    },
    site: {
      generatedInputs: generatedInputs.site,
      dockerfileSha256: sha256File(join(site, 'Dockerfile.marshgo')),
      dockerignoreSha256: sha256File(join(site, '.dockerignore')),
      nginxConfigSha256: sha256File(join(siteDeploy, 'nginx.conf')),
    },
    admin: {
      generatedInputs: generatedInputs.admin,
      dockerfileSha256: sha256File(join(admin, 'Dockerfile.marshgo')),
      dockerignoreSha256: sha256File(join(admin, '.dockerignore')),
      nginxConfigSha256: sha256File(join(admin, 'deploy/nginx.conf')),
    },
    partner: {
      generatedInputs: generatedInputs.partner,
      dockerfileSha256: sha256File(join(partner, 'Dockerfile.marshgo')),
      dockerignoreSha256: sha256File(join(partner, '.dockerignore')),
      nginxConfigSha256: sha256File(join(partner, 'deploy/nginx.conf')),
    },
  },
  composeSha256: sha256(compose),
  pinnedSourceTreesClean: true,
};
writeFileSync(join(releaseRoot, 'materialized.json'), `${JSON.stringify(materialization, null, 2)}\n`);
process.stdout.write(`Materialized canonical source: Server ${serverSha}, Site ${siteSha}\n`);
