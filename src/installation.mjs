// Only the hosted entry point uses GitHub-provided identity. Never infer a grant from a task.
const login=/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const revision=/^[a-f0-9]{40}$/;
const numeric=/^[1-9][0-9]{0,14}$/;
const primary='parsfilo/oc-worker';
// Numeric identifiers that were reviewed by hand. They harden an installation; they are not an allow list.
const pinned={
  [primary]:{repository:'1498154603',owner:'64752841'},
  'MakerParsDev/oc-worker':{repository:'1500253011',owner:'287206929'}
};
const freeze=(owners,repositories,workers)=>Object.freeze({owners:new Set(owners),repositories:new Set(repositories),workers:new Set(workers)});
// Used where no installation is known (local tools and unit tests): the two reviewed accounts only.
export const defaultScope=freeze(['oaslananka','parsfilo'],['MakerParsDev/oc-worker'],[primary,'MakerParsDev/oc-worker']);
// Target owners an account chose for itself through the OC_TARGET_OWNERS repository variable.
function chosenOwners(text){
  const names=String(text??'').split(/[\s,]+/).filter(Boolean);
  if(names.length>20||names.some(name=>!login.test(name)))throw new Error('Invalid target owner list');
  return [...new Set(names)];
}
export function installationScope(env){
  const repo=env.GITHUB_REPOSITORY??'',owner=repo.split('/')[0];
  const known=pinned[repo];
  if(!login.test(owner)||repo!==owner+'/oc-worker'||!numeric.test(env.GITHUB_REPOSITORY_ID??'')||
    !numeric.test(env.GITHUB_REPOSITORY_OWNER_ID??'')||
    (known&&(env.GITHUB_REPOSITORY_ID!==known.repository||env.GITHUB_REPOSITORY_OWNER_ID!==known.owner))||
    env.GITHUB_EVENT_NAME!=='workflow_dispatch'||env.GITHUB_ACTOR!==owner||
    env.GITHUB_TRIGGERING_ACTOR!==owner||env.GITHUB_ACTOR_ID!==env.GITHUB_REPOSITORY_OWNER_ID)
    throw new Error('Unrecognized worker installation');
  if(repo===primary){
    if(!/^(parsfilo|oaslananka)\//.test(env.OC_TARGET_REPO??''))throw new Error('Unknown primary target');
    return freeze(['parsfilo','oaslananka'],[],[repo]);
  }
  // Every other account runs the same narrow shape: its own pinned revision, or public
  // repositories of owners it listed itself, with the developer profile and no external quality access.
  const owners=chosenOwners(env.OC_TARGET_OWNERS);
  const target=env.OC_TARGET_REPO??'';
  const own=target===repo;
  if(env.GITHUB_REF!=='refs/heads/main'||!revision.test(env.GITHUB_SHA??'')||!revision.test(env.OC_TARGET_SHA??'')||
    !(own||owners.includes(target.split('/')[0]))||(own&&env.OC_TARGET_SHA!==env.GITHUB_SHA)||
    env.OC_PROFILE!=='developer'||env.OC_QUALITY_ENVELOPE||!['bootstrap','smoke','task'].includes(env.OC_MODE))
    throw new Error('Worker requires its own pinned public repository or an owner it listed');
  return freeze(owners,[repo],[repo]);
}
export function authorizeInstallation(env){
  installationScope(env);
  return env.GITHUB_REPOSITORY;
}
