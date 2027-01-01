// Fail-closed launch preflight: validates only opaque runner identity and HTTPS control-plane config.
import {identity} from './job.mjs';
import {publicLog,safeErrorCode} from './privacy.mjs';

try{
  identity(process.env);
  publicLog('preflight',{code:'ok'});
}catch(err){
  publicLog('failed',{code:safeErrorCode(err)});
  process.exit(1);
}
