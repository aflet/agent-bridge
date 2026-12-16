import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { readyFile, writesTestCode } from './test-writes.mjs';

export default {
  id: 'antigravity-opencode-executor.no-test-code',
  async setup(ctx) {
    const scratch = process.env.OPENCODE_TASK_TEMP;
    if (!scratch || !path.isAbsolute(scratch)) return;
    // Apply after dynamic providers (including Magpie) without choosing a model or variant.
    const max = Number(process.env.AGENT_BRIDGE_OUTPUT_TOKENS);
    const catalog = ctx.model?.transform ? ctx.model : ctx.catalog;
    if (Number.isSafeInteger(max) && max > 0 && catalog?.transform) {
      await catalog.transform(editor => {
        for (const model of editor.list()) {
          if (!model.limit?.output || model.limit.output > max) {
            editor.update(model.providerID, model.id, entry => {
              entry.limit = { ...entry.limit, output: max };
            });
          }
        }
      });
    }
    if (process.env.AGENT_BRIDGE_NO_TEST_CODE === '0') return;
    await ctx.tool.hook('execute.before', ({ tool, input }) => {
      if (writesTestCode(tool, input, scratch)) {
        throw new Error('This task prohibits writing test code, including temporary test pages and scripts. Check the final artifact directly or use an existing permitted check.');
      }
    });
    writeFileSync(path.join(scratch, readyFile), '');
  },
};
