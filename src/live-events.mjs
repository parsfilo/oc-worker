// Live progress is deliberately a bounded highlight stream, not the final receipt.
// Do not publish raw model text, tool arguments, paths, or arbitrary identifiers.
const browserTools=new Set(['new_page','list_pages','select_page','navigate_page','take_snapshot','click','wait_for','evaluate_script','take_screenshot','close_page']);
const genericTools=new Set(['execute','shell','bash','read','write','edit','patch','glob','grep','skill']);
const states=new Set(['completed','error','running','pending']);
export function liveHighlight(event, sequence){
  if(!event || !Number.isInteger(sequence) || sequence<1 || sequence>2000 ||
    typeof event.at!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(event.at))return null;
  if(event.kind==='step_start'||event.kind==='error')
    return {category:'general',message:'oc-event-v1 '+sequence+' '+event.kind+' '+event.at};
  if(!['tool','tool_use','tool_result'].includes(event.kind))return null;
  const browser=/^chrome[-_]devtools_([a-z_]+)$/.exec(event.tool??'');
  const tool=browser&&browserTools.has(browser[1])?'chrome-devtools_'+browser[1]:genericTools.has(event.tool)?event.tool:null;
  if(!tool||!states.has(event.toolStatus))return null;
  return {category:browser?'browser':'general',message:'oc-event-v1 '+sequence+' '+tool+' '+event.toolStatus+' '+event.at};
}
export function createNoticePublisher({log=console.log}={}){
  let general=0,browser=0;
  return (event,sequence)=>{
    const highlight=liveHighlight(event,sequence);
    if(!highlight)return;
    if(highlight.category==='browser'){if(browser>=6)return;browser++;}
    else {if(general>=3)return;general++;}
    log('::notice title=OC worker telemetry::'+highlight.message);
  };
}
