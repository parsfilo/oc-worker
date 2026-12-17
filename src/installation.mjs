// Only the hosted entry point uses GitHub-provided identity. Never infer a grant from a task.
export function authorizeInstallation(env){
  const repo=env.GITHUB_REPOSITORY;
  const secondary=repo==='MakerParsDev/oc-worker';
  const owner=secondary?'MakerParsDev':'parsfilo';
  if(repo!==owner+'/oc-worker'||env.GITHUB_REPOSITORY_ID!==(secondary?'1500253011':'1498154603')||
    env.GITHUB_REPOSITORY_OWNER_ID!==(secondary?'287206929':'64752841')||
    env.GITHUB_EVENT_NAME!=='workflow_dispatch'||env.GITHUB_ACTOR!==owner||
    env.GITHUB_TRIGGERING_ACTOR!==owner||env.GITHUB_ACTOR_ID!==env.GITHUB_REPOSITORY_OWNER_ID)
    throw new Error('Unrecognized worker installation');
  if(secondary){
    if(env.GITHUB_REF!=='refs/heads/main'||env.OC_TARGET_REPO!==repo||
      env.OC_TARGET_SHA!==env.GITHUB_SHA||!(/^[a-f0-9]{40}$/).test(env.GITHUB_SHA??'')||
      env.OC_PROFILE!=='developer'||env.OC_QUALITY_ENVELOPE||!['bootstrap','smoke','task'].includes(env.OC_MODE))
      throw new Error('Secondary worker requires its own pinned public repository');
  }else if(!/^(parsfilo|oaslananka)\//.test(env.OC_TARGET_REPO??'')){
    throw new Error('Unknown primary target');
  }
  return repo;
}
