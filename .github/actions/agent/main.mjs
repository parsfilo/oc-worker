// Direct ephemeral worker action entrypoint.
import {quietCrashes} from '../../../src/agent/privacy.mjs';
import {executeWorkerRun} from '../../../src/agent/worker-runtime.mjs';

quietCrashes();
const outcome=await executeWorkerRun();
process.exit(outcome.ok?0:1);
