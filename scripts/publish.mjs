import { cpSync, createReadStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkedSource, checkedTag, checkedTree, command, completeRelease, git, optionalCheckedAsset, readJson, reconcileReleaseAssets, releaseMap, releaseNotes, repository, sha256, sourceAt } from './mirror.mjs';

const repo = repository();
const pending = resolve(process.argv[2] ?? 'pending');
const binaries = resolve(process.argv[3] ?? 'binaries');
const staging = resolve(process.argv[4] ?? 'release-staging');
const main = 'refs/remotes/origin/main';
const { versions, errors } = readJson(join(pending, 'plans.json'));
const releases = await releaseMap(repo);
const runnerScriptEnabled = process.env.GITHUB_REF === 'refs/heads/main' &&
  ['schedule', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME);
if (!runnerScriptEnabled || process.env.GH_TOKEN === undefined) {
  throw new Error('发布仅允许在默认分支的定时或手动任务中执行。');
}

function gh(args) {
  return command('gh', args);
}

function syncMain() {
  git(['fetch', '--no-tags', 'origin', `refs/heads/main:${main}`]);
  git(['reset', '--hard', main]);
}

function syncSource(source, directory) {
  syncMain();
  const destination = join('versions', source.tag);
  const existed = Boolean(sourceAt('HEAD', source.tag));
  mkdirSync('versions', { recursive: true });
  rmSync(destination, { recursive: true, force: true });
  cpSync(directory, destination, { recursive: true });
  git(['add', '-A', '-f', '--', destination]);
  if (git(['diff', '--cached', '--name-only', '--', destination])) {
    git(['commit', '-m', `chore(sync): ${existed ? '更新' : '同步'} ${source.tag} 的原生助手源码`]);
  }
  if (!source.targets.length) {
    git(['push', 'origin', 'HEAD:refs/heads/main']);
    return;
  }
  git(['push', '--atomic', 'origin', 'HEAD:refs/heads/main', `+HEAD:refs/tags/${source.tag}`]);
}

function api(method, path, fields = []) {
  return JSON.parse(gh(['api', '--method', method, `repos/${repo}/${path}`, ...fields]));
}

async function upload(id, asset) {
  const response = await fetch(`https://uploads.github.com/repos/${repo}/releases/${id}/assets?name=${encodeURIComponent(asset.filename)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(asset.size),
      'User-Agent': 'dsh-cua-helper',
    },
    body: createReadStream(asset.path),
    duplex: 'half',
    redirect: 'error',
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) {
    throw new Error(`上传 ${asset.filename} 失败：HTTP ${response.status} ${await response.text()}`);
  }
  const uploaded = await response.json();
  if (uploaded.name !== asset.filename || uploaded.state !== 'uploaded' || uploaded.size !== asset.size || uploaded.digest !== `sha256:${asset.sha256}`) {
    throw new Error(`上传后的 ${asset.filename} 未通过摘要校验。`);
  }
}

function verifyRemoteAssets(id, assets) {
  const remote = api('GET', `releases/${id}/assets?per_page=100`);
  for (const expected of assets) {
    if (!remote.some((item) => item.name === expected.filename && item.state === 'uploaded' && item.size === expected.size &&
      item.digest === `sha256:${expected.sha256}`)) {
      throw new Error(`远程 Release 的 ${expected.filename} 未通过校验。`);
    }
  }
}

async function publish(plan) {
  const directory = join(pending, 'versions', checkedTag(plan.tag));
  checkedTree(directory);
  const source = checkedSource(readJson(join(directory, 'source.json')), plan);
  let release = releases.get(source.tag);
  if (!source.targets.length) {
    syncSource(source, directory);
    console.log(`${source.tag} 没有可构建的原生助手，已记录源码状态，不创建空 Release。`);
    return;
  }
  const requestedTargets = Array.isArray(plan.buildTargets) && plan.buildTargets.length
    ? plan.buildTargets.filter((target) => source.targets.includes(target))
    : source.targets;
  const builtAssets = [];
  const failedTargets = [];
  for (const target of requestedTargets) {
    const asset = await optionalCheckedAsset(join(binaries, `binary-${source.tag}-${target}`), source, target);
    if (asset) {
      builtAssets.push(asset);
    } else {
      failedTargets.push(target);
    }
  }
  if (!builtAssets.length) {
    throw new Error(`所有待构建平台（${requestedTargets.join(', ')}）均构建失败，中止发布。`);
  }
  if (failedTargets.length) {
    console.warn(`::warning title=${source.tag} 部分平台构建失败::以下平台构建失败，将继续发布其余成功平台：${failedTargets.join(', ')}`);
  }
  syncSource(source, directory);
  const previousAssets = release ? api('GET', `releases/${release.id}/assets?per_page=100`) : [];
  const { finalTargets, checksumEntries, retainedAssets, uploadAssets, deleteAssetIds } = reconcileReleaseAssets(source, builtAssets, release, previousAssets);
  const output = join(staging, source.tag);
  mkdirSync(output, { recursive: true });
  const sums = join(output, 'SHA256SUMS');
  const contents = checksumEntries.map((entry) => `${entry.sha256}  ${entry.filename}`).join('\n') + '\n';
  writeFileSync(sums, contents);
  uploadAssets.push({ path: sums, filename: 'SHA256SUMS', size: Buffer.byteLength(contents), sha256: await sha256(sums) });
  const notes = join(output, 'notes.md');
  writeFileSync(notes, releaseNotes(repo, source, finalTargets));
  if (!release) {
    release = api('POST', 'releases', ['-f', `tag_name=${source.tag}`, '-f', `name=${source.tag}`, '-F', `body=@${notes}`,
      '-F', 'draft=true', '-F', `prerelease=${source.prerelease}`]);
  }
  if (!Number.isSafeInteger(release?.id) || release.tag_name !== source.tag) {
    throw new Error('未找到或无法创建对应的 GitHub Release。');
  }
  for (const assetId of deleteAssetIds) {
    gh(['api', '--method', 'DELETE', `repos/${repo}/releases/assets/${assetId}`]);
  }
  for (const asset of uploadAssets) {
    const existing = previousAssets.find((item) => item.name === asset.filename);
    if (existing?.state === 'uploaded' && existing.digest === `sha256:${asset.sha256}` && existing.size === asset.size) {
      continue;
    }
    if (existing) {
      gh(['api', '--method', 'DELETE', `repos/${repo}/releases/assets/${existing.id}`]);
    }
    await upload(release.id, asset);
  }
  verifyRemoteAssets(release.id, [...retainedAssets, ...uploadAssets]);
  const published = api('PATCH', `releases/${release.id}`, ['-f', `tag_name=${source.tag}`, '-f', `name=${source.tag}`,
    '-F', 'draft=false', '-F', `prerelease=${source.prerelease}`, '-F', `body=@${notes}`,
    ...(source.prerelease ? ['-f', 'make_latest=false'] : [])]);
  if (!completeRelease(published, { ...source, targets: finalTargets })) {
    throw new Error('Release 公开后未通过完整性检查。');
  }
  releases.set(source.tag, published);
  console.log(`${source.tag} (${finalTargets.join(', ')}): ${published.html_url}`);
}

for (const plan of versions) {
  try {
    await publish(plan);
  } catch (error) {
    errors.push({ tag: plan.tag, message: error.message });
  }
}
for (const { tag, message } of errors) {
  console.error(`${tag}: ${message}`);
}
if (errors.length) {
  process.exitCode = 1;
}
