import { cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { assetName, checkedSource, checkedTree, command, readJson, regularFile, sha256 } from './mirror.mjs';

const NATIVE_SOURCE_PATTERN = /^packages\/(?:experimental|computer-use)\/[a-z-]+\/native$/;
const APP_CAST_SOURCE_PATTERN = /^packages\/(?:experimental|computer-use)\/app-cast$/;
const SEMVER_EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function isValidNativeSourcePath(relative) {
  return NATIVE_SOURCE_PATTERN.test(relative ?? '');
}

export function isValidAppCastPath(relative) {
  return APP_CAST_SOURCE_PATTERN.test(relative ?? '');
}

export function resolveWindowsFramework(resolved, target) {
  const keys = Object.keys(resolved?.targets ?? {});
  const ridKey = keys.find((key) => key.endsWith(`/${target}`));
  const bareKeys = keys.filter((key) => !key.includes('/'));
  const key = ridKey ?? (bareKeys.length === 1 ? bareKeys[0] : undefined);
  if (!key) {
    throw new Error(`未在还原资产中找到目标 ${target} 的依赖图。`);
  }
  if (key.startsWith('.NETFramework,')) {
    return { key, isNetFramework: true };
  }
  if (key.startsWith('.NETCoreApp,')) {
    return { key, isNetFramework: false };
  }
  throw new Error(`无法识别目标框架：${key}`);
}

export function collectNetFrameworkPackages(resolved, frameworkKey) {
  const targetEntries = resolved?.targets?.[frameworkKey] ?? {};
  const libraries = resolved?.libraries ?? {};
  const assetSections = ['runtime', 'runtimeTargets', 'native', 'resource', 'contentFiles'];
  const hasPackagedAsset = (meta) => assetSections.some((section) =>
    Object.keys(meta?.[section] ?? {}).some((name) => name !== '_._' && !name.endsWith('/_._')));
  return Object.entries(targetEntries)
    .filter(([, meta]) => meta?.type === 'package' && hasPackagedAsset(meta))
    .map(([id]) => ({ id, path: libraries[id]?.path ?? id.toLowerCase() }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function run(program, args, cwd) {
  console.log(`${program} ${args.join(' ')}`);
  command(program, args, { cwd, stdio: 'inherit' });
}

export function peMachine(data) {
  if (data.length < 64 || data.readUInt16LE(0) !== 0x5a4d) {
    throw new Error('缺少 PE 文件的 DOS 标头。');
  }
  const offset = data.readUInt32LE(60);
  if (offset < 64 || data.length < offset + 6 || data.readUInt32LE(offset) !== 0x4550) {
    throw new Error('缺少有效的 PE 文件标头。');
  }
  return data.readUInt16LE(offset + 4);
}

function copyWindowsNotices(resolved, target, payload, frameworkInfo) {
  const notices = join(payload, 'licenses');
  mkdirSync(notices);
  const packages = frameworkInfo.isNetFramework
    ? collectNetFrameworkPackages(resolved, frameworkInfo.key)
    : Object.entries(readJson(join(payload, 'dsh-cua-windows.deps.json')).libraries)
      .filter(([, library]) => library.type === 'package')
      .map(([id, library]) => ({ id, path: library.path ?? id.toLowerCase() }));
  if (frameworkInfo.isNetFramework && !packages.length) {
    throw new Error('未找到任何 .NET Framework 随附 NuGet 依赖。');
  }
  const index = [];
  const foundRuntimeNotice = new Set();
  const lookup = (relative) => Object.keys(resolved.packageFolders).map((folder) => join(folder, relative)).find(existsSync);
  for (const { id, path: relative } of packages) {
    const restored = lookup(relative);
    if (!restored) {
      throw new Error(`未找到已还原的依赖 ${id}。`);
    }
    const directory = join(notices, id.replace('/', '-'));
    mkdirSync(directory);
    for (const file of readdirSync(restored, { withFileTypes: true })) {
      if (file.isFile() && /^(?:license|licence|copying|notice|third[-_. ]?party|.*\.nuspec)/i.test(file.name)) {
        copyFileSync(join(restored, file.name), join(directory, file.name));
      }
    }
    index.push(`- ${id}: https://www.nuget.org/packages/${id}`);
  }
  if (!frameworkInfo.isNetFramework) {
    const runtimePacks = new Set([`microsoft.netcore.app.runtime.${target}`, `microsoft.windowsdesktop.app.runtime.${target}`]);
    for (const download of Object.values(resolved.project.frameworks).flatMap((framework) => framework.downloadDependencies ?? [])) {
      const name = download.name.toLowerCase();
      if (!runtimePacks.has(name)) {
        continue;
      }
      const match = /^\[\s*([^,\]\s]+)(?:\s*,\s*\1)?\s*\]$/.exec(download.version);
      const version = match?.[1] ?? (/^[\w.-]+$/.test(download.version) ? download.version : undefined);
      const restored = version && lookup(`${name}/${version}`);
      if (!restored) {
        continue;
      }
      const directory = join(notices, `${download.name}-${version}`);
      const legalFiles = readdirSync(restored).filter((entry) => /^(?:license|third[-_. ]?party|notice)/i.test(entry));
      if (legalFiles.length) {
        mkdirSync(directory);
        for (const entry of legalFiles) {
          copyFileSync(join(restored, entry), join(directory, entry));
        }
        foundRuntimeNotice.add(name);
      }
    }
    for (const dir of Object.keys(resolved.packageFolders)) {
      for (const id of runtimePacks) {
        if (foundRuntimeNotice.has(id) || !existsSync(join(dir, id))) {
          continue;
        }
        for (const version of readdirSync(join(dir, id))) {
          const restored = join(dir, id, version);
          const legalFiles = readdirSync(restored).filter((name) => /^(?:license|third[-_. ]?party|notice)/i.test(name));
          if (legalFiles.length) {
            const directory = join(notices, `${id}-${version}`);
            mkdirSync(directory, { recursive: true });
            for (const name of legalFiles) {
              copyFileSync(join(restored, name), join(directory, name));
            }
            foundRuntimeNotice.add(id);
          }
        }
      }
    }
    if (foundRuntimeNotice.size < 2) {
      throw new Error('缺少 .NET Core 或 Windows Desktop 运行库的许可证及第三方声明。');
    }
  }
  writeFileSync(join(notices, 'NuGet-packages.md'), '# Included NuGet packages\n\n' + index.join('\n') + '\n');
}

function windows(native, target, payload) {
  const entry = join(native, 'entry', 'CuaWindows.csproj');
  const protocolTest = join(native, 'tests', 'Protocol.Tests.csproj');
  const restore = ['restore', '--locked-mode', '-p:EnableWindowsTargeting=true'];
  run('dotnet', [...restore, join(native, 'cua-windows.slnx')], native);
  if (target === 'win-x64') {
    run('dotnet', ['run', '--project', protocolTest, '--configuration', 'Release', '--no-restore'], native);
  }
  run('dotnet', ['publish', entry, '--configuration', 'Release', '--runtime', target, '--self-contained', 'true', '--no-restore', '--output', payload, '-p:EnableWindowsTargeting=true'], native);
  const assetsFile = command('dotnet', ['msbuild', entry, '-nologo', '-getProperty:ProjectAssetsFile', `-p:RuntimeIdentifier=${target}`, '-p:EnableWindowsTargeting=true'], { cwd: native });
  regularFile(assetsFile);
  const resolved = readJson(assetsFile);
  const frameworkInfo = resolveWindowsFramework(resolved, target);
  const requiredFiles = frameworkInfo.isNetFramework
    ? ['dsh-cua-windows.exe', 'CuaProtocol.dll']
    : ['dsh-cua-windows.exe', 'dsh-cua-windows.dll', 'dsh-cua-windows.deps.json', 'dsh-cua-windows.runtimeconfig.json', 'CuaProtocol.dll', 'coreclr.dll', 'hostfxr.dll'];
  for (const name of requiredFiles) {
    regularFile(join(payload, name));
  }
  const executable = join(payload, 'dsh-cua-windows.exe');
  if (peMachine(readFileSync(executable)) !== (target === 'win-x64' ? 0x8664 : 0xaa64)) {
    throw new Error(`打包后的 exe 架构与 ${target} 不匹配。`);
  }
  copyWindowsNotices(resolved, target, payload, frameworkInfo);
}

export function applySwiftCompatibility(native) {
  // 在同步 AX 层读取窗口边界，避免从 actor 闭包捕获可变的 AX 对象。
  const access = join(native, 'Sources', 'CuaNative', 'AXAccess.swift');
  const worker = join(native, 'Sources', 'CuaNative', 'AXWorker.swift');
  const accessSource = readFileSync(access, 'utf8');
  const workerSource = readFileSync(worker, 'utf8');
  const marker = '    func coordinateWindow(_ identity: ProcessIdentity,';
  const call = 'WindowGeometry.resolve(owner: identity, windowID: enclosing.id) { try ax().bounds(enclosing.element) }';
  let patched = false;
  if (workerSource.includes(call)) {
    if (accessSource.split(marker).length !== 2 || workerSource.split(call).length !== 2) {
      throw new Error('Swift 兼容修复与原始源码不匹配。');
    }
    const method = [
      '    func geometryOfEnclosingWindow(_ identity: ProcessIdentity, _ id: UInt32, element: AXUIElement) throws -> WindowInfo {',
      '        try WindowGeometry.resolve(owner: identity, windowID: id) { try self.bounds(element) }',
      '    }', '',
    ].join(accessSource.includes('\r\n') ? '\r\n' : '\n');
    writeFileSync(access, accessSource.replace(marker, method + marker));
    writeFileSync(worker, workerSource.replace(call, 'ax().geometryOfEnclosingWindow(identity, enclosing.id, element: enclosing.element)'));
    patched = true;
  }
  const testFile = join(native, 'tests', 'swift', 'SharedHelperTests.swift');
  if (existsSync(testFile)) {
    const testSource = readFileSync(testFile, 'utf8');
    const assertion = '    #expect(lstat(try #require(options.failurePath), &info) == 0)';
    if (testSource.includes(assertion)) {
      if (testSource.split(assertion).length !== 2) {
        throw new Error('Swift 测试兼容修复与原始源码不匹配。');
      }
      const newline = testSource.includes('\r\n') ? '\r\n' : '\n';
      writeFileSync(testFile, testSource.replace(assertion, ['    let failurePath: String = try #require(options.failurePath)', '    let failureStat = lstat(failurePath, &info)', '    #expect(failureStat == 0)'].join(newline)));
      patched = true;
    }
  }
  if (patched) {
    console.log('已在临时构建副本中应用 Swift 生产代码与测试兼容修复。');
  }
}

function installAppCastSdk(appCastRoot, scratch) {
  const pkg = readJson(join(appCastRoot, 'package.json'));
  const sdkVersion = pkg.devDependencies?.['@deepseek-ai/libreoffice-kit'] ?? pkg.dependencies?.['@deepseek-ai/libreoffice-kit'];
  if (typeof sdkVersion !== 'string' || !SEMVER_EXACT.test(sdkVersion)) {
    throw new Error(`app-cast 缺少精确的 @deepseek-ai/libreoffice-kit 版本：${JSON.stringify(sdkVersion)}`);
  }
  run('npm', ['install', '--no-save', '--no-package-lock', '--ignore-scripts', '--omit=optional', '--prefix', scratch, `@deepseek-ai/libreoffice-kit@${sdkVersion}`], scratch);
}

function macos(native, target, scratch, payload) {
  applySwiftCompatibility(native);
  const arch = target === 'darwin-x64' ? 'x86_64' : 'arm64';
  const out = join(scratch, 'package');
  run('/usr/bin/xcrun', ['python3', join(native, 'build_app.py'), '--arch', arch, '--scratch-path', join(scratch, 'swift'), '--output-directory', out, '--variant', 'dev', '--identity', '-'], native);
  const { bundle } = readJson(join(out, 'current.json'));
  if (typeof bundle !== 'string' || !/^[0-9a-f]{64}$/.test(bundle)) {
    throw new Error('无效的 macOS 应用生成目录。');
  }
  const application = 'DSH Computer Use Dev.app';
  run('/usr/bin/ditto', [join(out, bundle, application), join(payload, application)], native);
  const installed = join(payload, application);
  for (const executable of ['Contents/MacOS/dsh-cua-native', 'Contents/Helpers/dsh-app-cast-helper']) {
    const targetExecutable = join(installed, executable);
    if (executable.endsWith('dsh-cua-native') || existsSync(targetExecutable)) {
      const slices = command('/usr/bin/lipo', ['-archs', targetExecutable]);
      if (slices !== arch) {
        throw new Error(`打包后的 Mach-O (${executable}) 架构 ${slices} 与 ${arch} 不匹配。`);
      }
    }
  }
  run('/usr/bin/codesign', ['--verify', '--strict', '--deep', installed], native);
  if (process.arch === (arch === 'x86_64' ? 'x64' : arch)) {
    const tests = join(native, 'tests', 'test_swift.py');
    if (existsSync(tests)) {
      const args = ['--scratch-path', join(scratch, 'swift-test')];
      if (target === 'darwin-arm64') {
        // 完整套件在托管 ARM64 runner 上会触发挂起；执行无桌面依赖的协议与几何冒烟测试。
        args.push('--filter', 'resolveDetectsMovementDuringTheAXQueryEvenWhenTheFinalFramesMatch|resolveRejectsAProcessReplacedDuringTheAXQuery|rejectsSharedHelloFieldsAndProtocolVersions');
      } else if (target === 'darwin-x64') {
        // Intel 托管 runner 并行执行短超时用例易竞争超时，改为串行执行完整套件。
        args.push('--no-parallel');
      }
      run('/usr/bin/xcrun', ['python3', tests, ...args], native);
    } else {
      const extraArgs = target === 'darwin-x64' ? ['--no-parallel'] : [];
      run('/usr/bin/xcrun', ['swift', 'test', '--package-path', native, '--scratch-path', join(scratch, 'swift-test'), ...extraArgs], native);
    }
  }
}

async function build(args) {
  if (args.length !== 3) {
    throw new Error('用法：node scripts/build.mjs <源码快照> <目标> <输出目录>');
  }
  const [snapshot, target, destination] = args;
  const output = resolve(destination);
  const source = readJson(join(snapshot, 'source.json'));
  checkedSource(source, source);
  const filename = assetName(source.tag, target);
  const onWindows = target.startsWith('win-');
  if (!source.targets.includes(target) || process.platform !== (onWindows ? 'win32' : 'darwin')) {
    throw new Error(`当前快照或主机不支持目标 ${target}。`);
  }
  const platform = onWindows ? 'windows' : 'macos';
  const relative = source.sources[platform];
  if (!isValidNativeSourcePath(relative)) {
    throw new Error(`无效的 ${platform} 源码路径。`);
  }
  if (existsSync(output) && readdirSync(output).length) {
    throw new Error(`输出目录必须为空：${output}`);
  }
  regularFile(join(snapshot, 'LICENSE'));
  const native = join(snapshot, relative);
  checkedTree(native);
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-cua-native-'));
  try {
    const copy = join(scratch, relative);
    const payload = join(scratch, 'payload');
    mkdirSync(dirname(copy), { recursive: true });
    cpSync(native, copy, { recursive: true });
    if (!onWindows && source.sources.appCast) {
      if (!isValidAppCastPath(source.sources.appCast)) {
        throw new Error(`无效的 app-cast 源码路径：${source.sources.appCast}`);
      }
      const appCastSource = join(snapshot, source.sources.appCast);
      checkedTree(appCastSource);
      const appCastCopy = join(scratch, source.sources.appCast);
      mkdirSync(dirname(appCastCopy), { recursive: true });
      cpSync(appCastSource, appCastCopy, { recursive: true });
      installAppCastSdk(appCastCopy, scratch);
    }
    mkdirSync(payload);
    copyFileSync(join(snapshot, 'LICENSE'), join(payload, 'LICENSE'));
    for (const entry of readdirSync(native, { withFileTypes: true })) {
      if (entry.isFile() && /^(?:license|notice|third[-_. ]?party)/i.test(entry.name) && entry.name !== 'LICENSE') {
        copyFileSync(join(native, entry.name), join(payload, entry.name));
      }
    }
    if (onWindows) {
      windows(copy, target, payload);
    } else {
      macos(copy, target, scratch, payload);
    }
    const zip = join(scratch, filename);
    if (onWindows) {
      run('tar.exe', ['-a', '-cf', zip, '-C', payload, '.'], scratch);
      const listing = command('tar.exe', ['-tf', zip]);
      if (!/^\.\/dsh-cua-windows\.exe\r?$/m.test(listing)) {
        throw new Error('ZIP 根目录缺少 Windows 助手。');
      }
    } else {
      run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', payload, zip], scratch);
      const extracted = join(scratch, 'archive-check');
      run('/usr/bin/ditto', ['-x', '-k', zip, extracted], scratch);
      run('/usr/bin/codesign', ['--verify', '--strict', '--deep', join(extracted, 'DSH Computer Use Dev.app')], scratch);
    }
    const sha = await sha256(zip);
    mkdirSync(output, { recursive: true });
    copyFileSync(zip, join(output, filename));
    writeFileSync(join(output, `${basename(filename, '.zip')}.json`), JSON.stringify({ schemaVersion: 1, tag: source.tag, commit: source.commit, target, sha256: sha, file: filename }, null, 2) + '\n');
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (import.meta.main) {
  await build(process.argv.slice(2));
}
