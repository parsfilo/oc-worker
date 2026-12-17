import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSonarConfig} from '../src/quality-discovery.mjs';
import {validateTargetAuthorization} from '../src/target-candidate.mjs';

test('Sonar settings retain literal delimiters while trimming whitespace',()=>{
 const read=text=>parseSonarConfig(text,'sonar-project.properties','oaslananka/example');
 const settings='sonar.projectKey   :  owner:project  \r\nsonar.organization\t= org\n'+
   'sonar.links.scm: https://github.com/oaslananka/example\n';
 assert.deepEqual(read(settings),{root:'',project:'owner:project',organization:'org'});
 for(const suffix of ['sonar.projectKey:override','sonar.projectBaseDir=../other','sonar.projectBaseDir=$ROOT'])
   assert.equal(read(settings+suffix),null);
 assert.equal(read(settings.replace('org\n',' '.repeat(4096)+'\n')),null);
});
test('nested test and configuration paths are still excluded from source changes',()=>{
 const check=path=>validateTargetAuthorization({version:1,scope:{
   repository:'oaslananka/example',repositoryId:123,account:'oaslananka',number:42,headSha:'b'.repeat(40),
   baseBranch:'main',paths:[path],sonar:null,codacy:true},
   baseSha:'a'.repeat(40),headBranch:'fix/quality',validationPolicy:'npm-ci-test',
   dispatch:{runId:12,workflowSha:'f'.repeat(40),key:'repair-'+'c'.repeat(32)}});
 for(const p of ['src/app.ts','src/contest.ts','src/mysetupfile.js','src/options/configure.ts'])
   assert.doesNotThrow(()=>check(p));
 for(const p of ['src/app.TEST.ts','src/nested/A.spec.ts','src/file_test.go','src/test-one.js','src/TEST_foo.ts',
   'src/util/conftest.py','src/eslint.config.js','src/nested/mySetup.py','src/app.test.helpers/index.ts'])
   assert.throws(()=>check(p));
});
