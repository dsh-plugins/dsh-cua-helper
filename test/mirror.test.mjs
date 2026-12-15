import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assetName, batch, checkedSource, checkedTag, completeRelease, matchingReleaseAssets, optionalCheckedAsset, planTargets, provenance, reconcileReleaseAssets, releaseNotes, sha256 } from '../scripts/mirror.mjs';
import { eligibleRelease } from '../scripts/source.mjs';
import { applySwiftCompatibility, collectNetFrameworkPackages, isValidAppCastPath, isValidNativeSourcePath, peMachine, resolveWindowsFramework } from '../scripts/build.mjs';

const source = {
  schemaVersion: 1,
  tag: 'dsh-v0.2.3-alpha.2',
  commit: 'a'.repeat(40),
  prerelease: true,
  targets: ['win-x64', 'darwin-arm64'],
  sources: { windows: 'packages/experimental/cua-windows/native', macos: 'packages/experimental/cua-macos/native' },
};

const file = (name) => ({ name, state: 'uploaded', size: 10, digest: `sha256:${'b'.repeat(64)}` });

test('只接受可安全用作路径和 Git 标签的上游版本', () => {
  assert.equal(checkedTag(source.tag), source.tag);
  assert.equal(checkedTag('dsh-v0.3.0'), 'dsh-v0.3.0');
  for (const value of ['dsh-v1.0.0-03', 'dsh-v01.2.3', 'dsh-v1.2.3+build', '../dsh-v1.2.3', 'dsh-v1.2.3\n', '--help']) {
    assert.throws(() => checkedTag(value));
  }
});

test('自动同步包含起始预发布、同核心版本正式版和更晚版本', () => {
  const baseline = { tag_name: source.tag, draft: false, prerelease: true, published_at: '2026-11-22T11:00:39Z' };
  assert.equal(eligibleRelease(baseline), true);
  assert.equal(eligibleRelease({ ...baseline, tag_name: 'dsh-v0.2.3', published_at: '2026-11-23T00:00:00Z' }), true);
  assert.equal(eligibleRelease({ ...baseline, tag_name: 'native-v0.2.3' }), false);
  assert.equal(eligibleRelease({ ...baseline, draft: true }), false);
  assert.equal(eligibleRelease({ ...baseline, published_at: '2026-11-22T11:00:38Z' }), false);
});

test('分批处理会轮到剩余标签', () => {
  const items = Array.from({ length: 19 }, (_, index) => `tag-${index}`);
  assert.deepEqual([...batch(items, 0), ...batch(items, 1), ...batch(items, 2)], items);
  assert.deepEqual(batch(items, 3), items.slice(0, 8));
});

test('拒绝错误来源和重复目标，接受只有一个平台的清单', () => {
  assert.equal(checkedSource(source, source), source);
  assert.throws(() => checkedSource({ ...source, commit: 'b'.repeat(40) }, source));
  assert.throws(() => checkedSource({ ...source, targets: ['win-x64', 'win-x64'] }, source));
  assert.doesNotThrow(() => checkedSource({ ...source, targets: ['win-x64'] }, source));
});

test('只有匹配上游版本且资产齐全的已公开 Release 可以跳过重建', () => {
  const release = { tag_name: source.tag, draft: false, prerelease: true, body: provenance(source), assets: [...source.targets.map((target) => file(assetName(source.tag, target))), file('SHA256SUMS')] };
  assert.equal(completeRelease(release, source), true);
  assert.equal(completeRelease({ ...release, draft: true }, source), false);
  assert.equal(completeRelease({ ...release, assets: release.assets.slice(0, 2) }, source), false);
  assert.equal(completeRelease(release, { ...source, commit: 'b'.repeat(40) }), false);
  const notes = releaseNotes('dsh-plugins/dsh-cua-helper', source);
  for (const item of release.assets) {
    assert.ok(notes.includes(`/releases/download/${source.tag}/${item.name})`));
  }
});

test('PE 架构解析检查边界和机器类型', () => {
  assert.throws(() => peMachine(Buffer.alloc(10)));
  const binary = Buffer.alloc(70);
  binary.writeUInt16LE(0x5a4d);
  binary.writeUInt32LE(64, 60);
  binary.writeUInt32LE(0x4550, 64);
  binary.writeUInt16LE(0xaa64, 68);
  assert.equal(peMachine(binary), 0xaa64);
  binary.writeUInt32LE(200, 60);
  assert.throws(() => peMachine(binary));
});

test('Swift 兼容修复转换临时源码并拒绝重复标记', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cua-swift-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceDirectory = join(root, 'Sources', 'CuaNative');
  const testDirectory = join(root, 'tests', 'swift');
  mkdirSync(sourceDirectory, { recursive: true });
  mkdirSync(testDirectory, { recursive: true });
  const access = join(sourceDirectory, 'AXAccess.swift');
  const worker = join(sourceDirectory, 'AXWorker.swift');
  const sharedTests = join(testDirectory, 'SharedHelperTests.swift');
  const marker = '    func coordinateWindow(_ identity: ProcessIdentity,';
  const call = 'WindowGeometry.resolve(owner: identity, windowID: enclosing.id) { try ax().bounds(enclosing.element) }';
  const assertion = '    #expect(lstat(try #require(options.failurePath), &info) == 0)';
  const writeOriginal = () => {
    writeFileSync(access, `${marker}\n`);
    writeFileSync(worker, `window = try ${call}\n`);
    writeFileSync(sharedTests, `${assertion}\n`);
  };
  writeOriginal();

  applySwiftCompatibility(root);

  assert.equal(readFileSync(access, 'utf8'), [
    '    func geometryOfEnclosingWindow(_ identity: ProcessIdentity, _ id: UInt32, element: AXUIElement) throws -> WindowInfo {',
    '        try WindowGeometry.resolve(owner: identity, windowID: id) { try self.bounds(element) }',
    '    }',
    marker,
    '',
  ].join('\n'));
  assert.equal(readFileSync(worker, 'utf8'), 'window = try ax().geometryOfEnclosingWindow(identity, enclosing.id, element: enclosing.element)\n');
  assert.equal(readFileSync(sharedTests, 'utf8'), [
    '    let failurePath: String = try #require(options.failurePath)',
    '    let failureStat = lstat(failurePath, &info)',
    '    #expect(failureStat == 0)',
    '',
  ].join('\n'));

  writeOriginal();
  writeFileSync(access, `${marker}\n${marker}\n`);
  assert.throws(() => applySwiftCompatibility(root), /Swift 兼容修复与原始源码不匹配/);

  writeFileSync(access, '// updated upstream without legacy marker\n');
  writeFileSync(worker, '// updated upstream without legacy call\n');
  writeFileSync(sharedTests, '// updated upstream without legacy assertion\n');
  assert.doesNotThrow(() => applySwiftCompatibility(root));
});

test('校验原生与 app-cast 源码路径（兼容 experimental 与 computer-use）', () => {
  assert.equal(isValidNativeSourcePath('packages/experimental/cua-windows/native'), true);
  assert.equal(isValidNativeSourcePath('packages/computer-use/cua-macos/native'), true);
  assert.equal(isValidNativeSourcePath('packages/other/cua-macos/native'), false);
  assert.equal(isValidNativeSourcePath('../packages/computer-use/cua-macos/native'), false);
  assert.equal(isValidAppCastPath('packages/experimental/app-cast'), true);
  assert.equal(isValidAppCastPath('packages/computer-use/app-cast'), true);
  assert.equal(isValidAppCastPath('packages/computer-use/app-cast/native'), false);
});

test('resolveWindowsFramework 与 collectNetFrameworkPackages 区分 net48 与 net10 依赖', () => {
  const net48Assets = {
    targets: {
      '.NETFramework,Version=v4.8/win-x64': {
        'Polyfill/12.0.0': { type: 'package', compile: { 'lib/net48/_._': {} } },
        'Microsoft.NETFramework.ReferenceAssemblies/1.0.3': { type: 'package' },
        'System.Text.Json/11.0.0': { type: 'package', runtime: { 'lib/net462/System.Text.Json.dll': {} } },
        'CuaProtocol/1.0.0': { type: 'project' },
      },
    },
    libraries: {
      'System.Text.Json/11.0.0': { path: 'system.text.json/11.0.0' },
      'Polyfill/12.0.0': { path: 'polyfill/12.0.0' },
    },
  };
  const fw = resolveWindowsFramework(net48Assets, 'win-x64');
  assert.deepEqual(fw, { key: '.NETFramework,Version=v4.8/win-x64', isNetFramework: true });
  assert.deepEqual(collectNetFrameworkPackages(net48Assets, fw.key), [
    { id: 'System.Text.Json/11.0.0', path: 'system.text.json/11.0.0' },
  ]);
  assert.deepEqual(resolveWindowsFramework({ targets: { 'net48/win-x64': {}, 'net48/win-arm64': {} } }, 'win-x64'), {
    key: 'net48/win-x64',
    isNetFramework: true,
  });
  assert.deepEqual(resolveWindowsFramework({ targets: { 'net48/win-arm64': {} } }, 'win-arm64'), {
    key: 'net48/win-arm64',
    isNetFramework: true,
  });

  const net10Assets = {
    targets: {
      '.NETCoreApp,Version=v10.0/win-arm64': {},
    },
  };
  assert.deepEqual(resolveWindowsFramework(net10Assets, 'win-arm64'), {
    key: '.NETCoreApp,Version=v10.0/win-arm64',
    isNetFramework: false,
  });
  assert.deepEqual(resolveWindowsFramework({ targets: { 'net10.0-windows10.0.19041/win-x64': {} } }, 'win-x64'), {
    key: 'net10.0-windows10.0.19041/win-x64',
    isNetFramework: false,
  });
  assert.throws(() => resolveWindowsFramework({ targets: { '.NETStandard,Version=v2.0': {} } }, 'win-x64'), /无法识别目标框架/);
});

test('matchingReleaseAssets 只匹配同提交且有效的已上传资产', () => {
  const release = {
    tag_name: source.tag,
    body: provenance(source),
    assets: [
      file(assetName(source.tag, 'win-x64')),
      { name: assetName(source.tag, 'darwin-arm64'), state: 'starter', size: 10, digest: `sha256:${'b'.repeat(64)}` },
      file('SHA256SUMS'),
    ],
  };
  const matched = matchingReleaseAssets(release, source);
  assert.deepEqual([...matched.keys()], ['win-x64']);
  assert.equal(matched.get('win-x64').sha256, 'b'.repeat(64));
  assert.equal(matchingReleaseAssets({ ...release, body: provenance({ ...source, commit: 'c'.repeat(40) }) }, source).size, 0);
  assert.equal(matchingReleaseAssets({ ...release, tag_name: 'dsh-v0.2.3' }, source).size, 0);
});

test('planTargets 支持手动全量重建与定时补齐缺失目标', () => {
  const partialRelease = {
    tag_name: source.tag,
    draft: false,
    prerelease: true,
    body: provenance(source),
    assets: [file(assetName(source.tag, 'win-x64')), file('SHA256SUMS')],
  };
  const fullRelease = {
    ...partialRelease,
    assets: [...source.targets.map((target) => file(assetName(source.tag, target))), file('SHA256SUMS')],
  };
  assert.deepEqual(planTargets(source, fullRelease, { manual: true }), source.targets);
  assert.deepEqual(planTargets(source, partialRelease), ['darwin-arm64']);
  assert.deepEqual(planTargets(source, { ...partialRelease, body: provenance({ ...source, commit: 'c'.repeat(40) }) }), source.targets);
  assert.deepEqual(planTargets(source, undefined), source.targets);
  assert.deepEqual(planTargets({ ...source, targets: [] }, undefined, { manual: true }), []);
});

test('optionalCheckedAsset 缺失产物时返回 undefined，损坏或不完整时抛错', async (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cua-asset-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await optionalCheckedAsset(dir, source, 'win-x64'), undefined);

  const filename = assetName(source.tag, 'win-x64');
  const zipPath = join(dir, filename);
  const jsonPath = join(dir, `${filename.slice(0, -4)}.json`);
  writeFileSync(zipPath, 'zip-content');
  const digest = await sha256(zipPath);
  writeFileSync(jsonPath, JSON.stringify({
    schemaVersion: 1,
    file: filename,
    tag: source.tag,
    commit: source.commit,
    target: 'win-x64',
    sha256: digest,
  }));
  const checked = await optionalCheckedAsset(dir, source, 'win-x64');
  assert.equal(checked.filename, filename);
  assert.equal(checked.sha256, digest);

  writeFileSync(jsonPath, JSON.stringify({
    schemaVersion: 1,
    file: filename,
    tag: source.tag,
    commit: source.commit,
    target: 'win-x64',
    sha256: '0'.repeat(64),
  }));
  await assert.rejects(() => optionalCheckedAsset(dir, source, 'win-x64'), /不匹配/);

  rmSync(jsonPath);
  await assert.rejects(() => optionalCheckedAsset(dir, source, 'win-x64'), /缺少 win-x64 的构建产物/);
});

test('reconcileReleaseAssets 协调新发布、同提交补齐、覆盖重建与跨提交清理', () => {
  const fourTargetsSource = { ...source, targets: ['win-x64', 'win-arm64', 'darwin-arm64', 'darwin-x64'] };
  const builtWinX64 = { path: '/tmp/win-x64.zip', filename: assetName(source.tag, 'win-x64'), sha256: '1'.repeat(64), size: 100, target: 'win-x64' };
  const builtDarwinArm64 = { path: '/tmp/darwin-arm64.zip', filename: assetName(source.tag, 'darwin-arm64'), sha256: '2'.repeat(64), size: 200, target: 'darwin-arm64' };

  const newReleasePlan = reconcileReleaseAssets(fourTargetsSource, [builtWinX64], undefined, []);
  assert.deepEqual(newReleasePlan.finalTargets, ['win-x64']);
  assert.deepEqual(newReleasePlan.uploadAssets.map((item) => item.target), ['win-x64']);
  assert.deepEqual(newReleasePlan.retainedAssets, []);
  assert.deepEqual(newReleasePlan.deleteAssetIds, []);

  const sameCommitRelease = { tag_name: source.tag, body: provenance(fourTargetsSource) };
  const previousSameCommitAssets = [
    { id: 10, name: assetName(source.tag, 'win-x64'), state: 'uploaded', size: 90, digest: `sha256:${'a'.repeat(64)}` },
    { id: 11, name: assetName(source.tag, 'win-arm64'), state: 'uploaded', size: 110, digest: `sha256:${'b'.repeat(64)}` },
    { id: 12, name: 'obsolete.zip', state: 'uploaded', size: 50, digest: `sha256:${'c'.repeat(64)}` },
    { id: 13, name: 'SHA256SUMS', state: 'uploaded', size: 50, digest: `sha256:${'d'.repeat(64)}` },
  ];
  const sameCommitPlan = reconcileReleaseAssets(fourTargetsSource, [builtWinX64, builtDarwinArm64], sameCommitRelease, previousSameCommitAssets);
  assert.deepEqual(sameCommitPlan.finalTargets, ['win-x64', 'win-arm64', 'darwin-arm64']);
  assert.deepEqual(sameCommitPlan.checksumEntries.map((item) => item.filename), [
    assetName(source.tag, 'win-x64'),
    assetName(source.tag, 'win-arm64'),
    assetName(source.tag, 'darwin-arm64'),
  ]);
  assert.equal(sameCommitPlan.checksumEntries[0].sha256, '1'.repeat(64));
  assert.deepEqual(sameCommitPlan.retainedAssets.map((item) => item.target), ['win-arm64']);
  assert.deepEqual(sameCommitPlan.uploadAssets.map((item) => item.target), ['win-x64', 'darwin-arm64']);
  assert.deepEqual(sameCommitPlan.deleteAssetIds, [12]);

  const differentCommitRelease = { tag_name: source.tag, body: provenance({ ...fourTargetsSource, commit: 'f'.repeat(40) }) };
  const differentCommitPlan = reconcileReleaseAssets(fourTargetsSource, [builtDarwinArm64], differentCommitRelease, previousSameCommitAssets);
  assert.deepEqual(differentCommitPlan.finalTargets, ['darwin-arm64']);
  assert.deepEqual(differentCommitPlan.retainedAssets, []);
  assert.deepEqual(differentCommitPlan.deleteAssetIds, [10, 11, 12]);
});

test('releaseNotes 支持仅输出可用平台并标注暂不可用的目标', () => {
  const fourTargetsSource = { ...source, targets: ['win-x64', 'win-arm64', 'darwin-arm64', 'darwin-x64'] };
  const notes = releaseNotes('dsh-plugins/dsh-cua-helper', fourTargetsSource, ['win-x64']);
  assert.ok(notes.includes(assetName(source.tag, 'win-x64')));
  assert.ok(!notes.includes(assetName(source.tag, 'darwin-arm64')));
  assert.ok(notes.includes('Unavailable targets in this release: `win-arm64`, `darwin-arm64`, `darwin-x64`.'));
  assert.ok(notes.includes('本次发布暂不可用的目标：`win-arm64`、`darwin-arm64`、`darwin-x64`。'));
  assert.ok(!notes.includes('runs native protocol and window geometry smoke tests'));

  const macosArmNotes = releaseNotes('dsh-plugins/dsh-cua-helper', { ...fourTargetsSource, tag: 'dsh-v0.3.0-rc.2' }, ['darwin-arm64']);
  assert.ok(macosArmNotes.includes('runs native protocol and window geometry smoke tests.'));
  assert.ok(macosArmNotes.includes('并执行原生协议和窗口几何冒烟测试。'));

  const macosX64Notes = releaseNotes('dsh-plugins/dsh-cua-helper', { ...fourTargetsSource, tag: 'dsh-v0.3.0-rc.2' }, ['darwin-x64']);
  assert.ok(macosX64Notes.includes('runs native protocol and window geometry smoke tests.'));
});
