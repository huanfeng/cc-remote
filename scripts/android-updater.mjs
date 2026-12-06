import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const [apk, badgingFile, output] = process.argv.slice(2);
const { VERSION: version, GITHUB_REPOSITORY: repository } = process.env;
if (!/^\d+\.\d+\.\d+$/.test(version || '') || !/^[\w.-]+\/[\w.-]+$/.test(repository || '')) {
  throw new Error('A stable release version and GitHub repository are required');
}
const badging = readFileSync(badgingFile, 'utf8');
const pkg = /^package: name='io\.github\.huanfeng\.ccremote' versionCode='(\d+)' versionName='([^']+)'/m.exec(badging);
const minSdk = Number(badging.match(/^sdkVersion:'(\d+)'/m)?.[1]);
const abi = badging.match(/^native-code: (.+)$/m)?.[1] || '';
if (!pkg || pkg[2] !== version || minSdk !== 29 || !abi.includes("'arm64-v8a'") || !abi.includes("'x86_64'")) {
  throw new Error('APK ID, version, minimum SDK or architectures do not match the release');
}
const hash = createHash('sha256');
for await (const chunk of createReadStream(apk)) hash.update(chunk);
writeFileSync(output, JSON.stringify({
  versionName: version,
  versionCode: Number(pkg[1]),
  minSdk,
  abi: 'universal',
  url: `https://github.com/${repository}/releases/download/v${version}/${basename(apk)}`,
  size: statSync(apk).size,
  sha256: hash.digest('hex'),
}, null, 2) + '\n');
