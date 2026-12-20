// OpenCode v2 server plugin. It only adds a bounded evidence rubric to context.
// No external imports, shell, filesystem, network, tool registration or writes.
export default {
  id:'review-checklist',
  async setup(ctx: {session:{hook:(name:'context', handler:(event:{system:{type:'text';text:string}[]})=>void)=>Promise<unknown>}}){
    await ctx.session.hook('context',event=>{
      event.system.push({type:'text',text:'Report each confirmed review finding with a repository-relative path, the observed behavior, its concrete impact, and the suggested verification. Separate assumptions from confirmed evidence. Do not claim checks were run. Respect the current task permission boundary and never publish.'});
    });
  }
};
