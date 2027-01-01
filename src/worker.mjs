import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const tasks = new Set(['smoke', 'validate']);
export function validateRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected request object');
  if (['version','id','task'].some(k => !Object.hasOwn(input, k))) throw new TypeError('Missing required request field');
  if (Reflect.ownKeys(input).some(k => typeof k !== 'string' || !['version','id','task'].includes(k))) throw new TypeError('Unexpected request field');
  const values = {};
  for (const key of ['version','id','task']) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Invalid accessor request field');
    values[key] = descriptor.value;
  }
  if (values.version !== 1) throw new TypeError('Unsupported version');
  if (typeof values.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(values.id)) throw new TypeError('Invalid request id');
  if (!tasks.has(values.task)) throw new TypeError('Unsupported task');
  return Object.freeze({version: 1, id: values.id, task: values.task});
}
export function execute(input) {
  const request = validateRequest(input);
  return {version: 1, id: request.id, task: request.task, status: 'succeeded', node: process.version, platform: process.platform};
}
export function main(args = process.argv.slice(2)) {
  if (args.length !== 1) throw new TypeError('Expected smoke or request JSON file');
  const request = args[0] === 'smoke' ? {version:1,id:'smoke',task:'smoke'} : JSON.parse(readFileSync(args[0],'utf8'));
  const result = execute(request);
  const directory = resolve('output');
  mkdirSync(directory, {recursive:true});
  writeFileSync(resolve(directory,'result.json'), JSON.stringify(result,null,2)+'\n');
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(main())); } catch (error) { console.error(error.message); process.exitCode=1; }
}
