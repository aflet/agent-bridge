import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { readyFile, writesTestCode } from './test-writes.mjs';

export default {
  id: 'antigravity-opencode-executor.no-test-code',
  async setup(ctx) {
    const scratch = process.env.OPENCODE_TASK_TEMP;
    if (!scratch || !path.isAbsolute(scratch)) return;
    await ctx.tool.hook('execute.before', ({ tool, input }) => {
      if (writesTestCode(tool, input, scratch)) {
        throw new Error('This task prohibits writing test code, including temporary test pages and scripts. Check the final artifact directly or use an existing permitted check.');
      }
    });
    writeFileSync(path.join(scratch, readyFile), '');
  },
};
