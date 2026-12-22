/** How often to report. News that matters goes out within seconds; the rest is spread so that the budget lasts to the end. */
export function createPace({deadline,frames,quick=3000,steady=20000}){
  let left=frames,last=0;
  return {
    sent(now){left--;last=now},
    due(now,urgent){
      if(left<=0)return false;
      const even=Math.max(0,deadline-now)/left;
      return now-last>=(urgent&&left>20?Math.max(quick,even/4):Math.max(steady,even));
    }
  };
}
