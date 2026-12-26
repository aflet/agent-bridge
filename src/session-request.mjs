// Only route standalone commands. A mention, comparison or one-off choice of
// executor for a task must not turn into a persistent conversation change.
export function sessionRequest(prompt) {
  const slash = /^\/bridge-session(?:\s+|$)/i;
  const explicit = slash.test(prompt);
  const text = prompt.replace(slash, '').trim().replace(/[!！。.]$/, '').trim();
  if (explicit && !text) return { viewOnly: true };
  const command = text.replace(/^(?:请|麻烦)?(?:帮我)?(?:把|将|让)?\s*/, '');
  const scope = /^(?:这个|当前|本|这次|该)(?:会话|对话|聊天)\s*(?:的)?\s*/;
  const scoped = scope.test(command);
  const body = command.replace(scope, '').replace(/^(?:先|暂时)\s*/, '');
  const fallback = explicit ? { viewOnly: false } : null;
  if (!explicit && !scoped && !/^(?:试试|试一下)/.test(body)) return null;
  if (/^(?:暂停|停止|关闭)(?:自动)?委托$/.test(body)) return { proposal: { paused: true } };
  if (/^(?:恢复|开启|继续)(?:自动)?委托$/.test(body)) return { proposal: { paused: null } };
  if (/^(?:恢复继承|重置(?:会话)?配置)$/.test(body)) return { proposal: { reset: true } };
  const change = /^(?:(?:执行)?(?:引擎|模型)\s*)?(?:切换?到|换成|切换为|改成|设为|改用|使用|用|(?:试试|试一下)用?)\s*/;
  if (!explicit && !change.test(body)) return fallback;
  const target = body.replace(change, '').replace(/\s*看看效果$/, '').trim();
  if (/^OpenCode$/i.test(target)) return { proposal: { engine: 'opencode' } };
  if (/^(?:DeepSeek\s*)?Harness$/i.test(target)) return { proposal: { engine: 'dsh' } };
  const claude = /^Claude(?:\s*Code)?(?:\s*(opus|sonnet|haiku|claude-[\w.-]+))?$/i.exec(target);
  if (claude) {
    const model = claude[1]?.startsWith('claude-') ? claude[1] : claude[1]?.toLowerCase();
    return { proposal: { engine: 'claude', ...(model && { claudeModel: model }) } };
  }
  return fallback;
}

export function sessionInstruction(intent) {
  if (intent.viewOnly) return '只调用一次 opencode_session_config 查看本会话配置，不带修改建议。手动编辑请前往插件设置中的会话配置。';
  const args = intent.proposal ? '传入 proposedOverrides=' + JSON.stringify(intent.proposal) + '。'
      : '把用户要求的改动填入 proposedOverrides，预设名称填入 proposedPresetName。';
  return '本轮只调用一次 opencode-executor_runner 的 opencode_session_config，' + args +
    '不要交接任务或直接修改配置。由用户在卡片内确认生效。';
}
