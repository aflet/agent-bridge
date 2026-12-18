import { setText } from './activity-view.mjs';
import { t } from './i18n.mjs';

function advice(engine) {
  switch (engine) {
    case 'opencode': return [
      t('日常开发', 'Everyday development'),
      t('修 Bug、改功能时，可以先选 OpenCode。\n需要对比不同模型时，切换也方便。',
        'Try OpenCode for bug fixes and edits.\nSwitch models to compare results.'),
    ];
    case 'dsh': return [
      t('分工协作', 'Split up the work'),
      t('前后端能分开做时，可开启「智能体团队协作」。\n首次启动可能需要多等一会儿。',
        'Use Agent teams for tasks you can split.\nThe first launch may take longer.'),
    ];
    case 'claude': return [
      t('沿用项目规范', 'Follow project conventions'),
      t('如果团队已把开发约定写进 CLAUDE.md，\n建议继续用 Claude Code 开发。',
        'If your team keeps rules in CLAUDE.md,\ncontinue working with Claude Code.'),
    ];
  }
}

export function renderEngineTip(id, engine) {
  const tip = document.getElementById(id);
  const copy = advice(engine);
  tip.hidden = !copy;
  if (!copy) return;
  setText(document.getElementById(id + '-title'), copy[0]);
  setText(document.getElementById(id + '-body'), copy[1]);
}
