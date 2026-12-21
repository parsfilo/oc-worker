import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {inspectPnpmLock,parsePnpmPin,workspacePatchPaths} from '../src/locked-pnpm-cache.mjs';
const integrity='sha512-'+Buffer.alloc(64,42).toString('base64');
const sha=b=>createHash('sha256').update(b).digest('hex');
const lock=(extra='')=>Buffer.from(`lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    devDependencies:
      is-odd:
        specifier: 3.0.1
        version: 3.0.1

packages:

  is-odd@3.0.1:
    resolution: {integrity: ${integrity}}
    engines: {node: '>=4'}
${extra}
snapshots:

  is-odd@3.0.1: {}
`);
const accepted=bytes=>inspectPnpmLock(bytes,sha(bytes));
test('registry-integrity lockfile is accepted and counted',()=>{
 assert.deepEqual(accepted(lock()),{packages:1,patches:[]});
 assert.deepEqual(accepted(lock(`\n  other@1.0.0:\n    resolution: {integrity: ${integrity}}\n`)),{packages:2,patches:[]});
});
test('lockfile must match its approved digest and the supported format',()=>{
 const b=lock();
 assert.throws(()=>inspectPnpmLock(b,'0'.repeat(64)));
 assert.throws(()=>inspectPnpmLock(b,'bad'));
 for(const text of [b.toString().replace("'9.0'","'6.0'"),'x'.repeat(10),b.toString().replace('packages:','packages:\0')]){
  const x=Buffer.from(text);assert.throws(()=>accepted(x));
 }
 assert.throws(()=>accepted(Buffer.from(b.toString().replace(/resolution: .*\n/,''))));
});
test('tarball, git, directory, file and URL sources are rejected',()=>{
 for(const resolution of [
  `{tarball: https://evil.example/x.tgz}`,`{integrity: ${integrity}, tarball: https://registry.npmjs.org/x/-/x.tgz}`,
  `{type: git, repo: git+https://github.com/a/b.git, commit: ${'a'.repeat(40)}}`,
  '{directory: ../x, type: directory}',`{integrity: sha1-abc}`,`{integrity: ${integrity.slice(0,-4)}}`])
  assert.throws(()=>accepted(lock(`\n  bad@1.0.0:\n    resolution: ${resolution}\n`)),resolution);
 assert.throws(()=>accepted(lock('\n# https://registry.npmjs.org\n')));
});
const pin='pnpm@11.11.0+sha512.'+'ab'.repeat(64);
const manifest=extra=>{const b=Buffer.from(JSON.stringify({name:'x',packageManager:pin,...extra}));return b;};
test('only an exact pnpm release with its SHA512 is accepted',()=>{
 const b=manifest({});
 assert.deepEqual(parsePnpmPin(b,sha(b)),{version:'11.11.0',sha512:'ab'.repeat(64)});
 assert.throws(()=>parsePnpmPin(b,'1'.repeat(64)));
 for(const packageManager of ['pnpm@11.11.0','pnpm@^11.0.0+sha512.'+'ab'.repeat(64),'npm@10.0.0+sha512.'+'ab'.repeat(64),
  'pnpm@11.11.0+sha512.'+'AB'.repeat(64),'pnpm@11.11.0+sha512.'+'ab'.repeat(63),'pnpm@11.11.0+sha1.'+'ab'.repeat(20),undefined]){
  const x=manifest({packageManager});assert.throws(()=>parsePnpmPin(x,sha(x)),String(packageManager));
 }
 const none=Buffer.from('{"name":"x"}');assert.throws(()=>parsePnpmPin(none,sha(none)));
});

const withPatches=lines=>Buffer.from(lock().toString().replace('\nimporters:','\npatchedDependencies:\n'+lines+'\n\nimporters:'));
test('patched dependencies are read from the lockfile and matched to workspace paths',()=>{
 const h='b3270aa0b60d032217f05c8efba7aadceebe5a3d062f11699b1db386b862b538';
 const r=accepted(withPatches("  chromium-bidi@17.0.2: "+h+"\n  '@scope/pkg@1.2.3': "+h));
 assert.deepEqual(r.patches,['chromium-bidi@17.0.2','@scope/pkg@1.2.3']);
 const ws="packages:\n  - apps/*\n\n# note\npatchedDependencies:\n  chromium-bidi@17.0.2: patches/chromium-bidi@17.0.2.patch\n  '@scope/pkg@1.2.3': 'patches/scope.patch'\n\noverrides:\n  x: 1\n";
 assert.deepEqual(workspacePatchPaths(Buffer.from(ws),r.patches),
  [{key:'chromium-bidi@17.0.2',path:'patches/chromium-bidi@17.0.2.patch'},{key:'@scope/pkg@1.2.3',path:'patches/scope.patch'}]);
 for(const bad of [ws.replace('patches/scope.patch','../evil.patch'),ws.replace('patches/scope.patch','/etc/passwd'),
  ws.replace("  '@scope/pkg@1.2.3': 'patches/scope.patch'\n",''),ws.replace('patchedDependencies:','other:')])
  assert.throws(()=>workspacePatchPaths(Buffer.from(bad),r.patches),bad.slice(0,40));
 assert.throws(()=>workspacePatchPaths(Buffer.from(ws.replace('\n\noverrides','\n  extra@1.0.0: patches/x.patch\n\noverrides')),r.patches));
});
test('malformed patched dependency entries are rejected',()=>{
 for(const lines of ['  Bad Key: '+'a'.repeat(40),'  pkg@1.0.0: nothex','  pkg@latest: '+'a'.repeat(40),
  '  pkg@1.0.0: '+'a'.repeat(40)+'\n  pkg@1.0.0: '+'b'.repeat(40)])
  assert.throws(()=>accepted(withPatches(lines)),lines.slice(0,30));
});
