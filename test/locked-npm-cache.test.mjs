import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {inspectPublicLock} from '../src/locked-npm-cache.mjs';
const integrity='sha512-'+Buffer.alloc(64,42).toString('base64');
const pack=(name,extra={})=>({
 version:'1.0.0',resolved:'https://registry.npmjs.org/'+name+'/-/'+name+'-1.0.0.tgz',
 integrity,...extra
});
function fixture(extra={}){
 const lock={name:'fixture',lockfileVersion:3,packages:{
  '':{name:'fixture',version:'1.0.0'},
  'node_modules/public-package':pack('public-package'),
  'node_modules/windows-optional':pack('windows-optional',{optional:true,os:['win32']}),
  'node_modules/native-linux':pack('native-linux',{optional:true,os:['linux'],cpu:['x64'],libc:['glibc']}),
  ...extra
 }};
 const bytes=Buffer.from(JSON.stringify(lock));
 return {bytes,sha:createHash('sha256').update(bytes).digest('hex')};
}
test('accepts public locked registry tarballs and skips incompatible optional packages',()=>{
 const f=fixture();
 const results=inspectPublicLock(f.bytes,f.sha);
 assert.deepEqual(results.map(x=>x.path),['node_modules/public-package','node_modules/native-linux']);
 assert.ok(results.every(x=>x.url.startsWith('https://registry.npmjs.org/')));
});
test('rejects unpinned, nonpublic or malicious lock entries',()=>{
 const f=fixture(),badHash='f'.repeat(64);
 assert.throws(()=>inspectPublicLock(f.bytes,badHash));
 const changes=[
  pack('evil',{resolved:'https://example.org/package.tgz'}),
  pack('evil',{resolved:'http://registry.npmjs.org/evil/-/evil.tgz'}),
  pack('evil',{integrity:'sha1-'+Buffer.alloc(20,1).toString('base64')}),
  pack('evil',{optional:false,os:['win32']}),
  pack('evil',{resolved:'https://registry.npmjs.org/evil/-/evil.tgz?token=none'})];
 for(const change of changes){
  const x=fixture({'node_modules/evil':change});
  assert.throws(()=>inspectPublicLock(x.bytes,x.sha));
 }
});
