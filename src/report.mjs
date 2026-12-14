// Shared by the card and the worker so that an error row cannot turn into a green result.
export const reportPrefix = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(?:\*\*)?\[?(SUCCESS|WARNING|WARN|ERROR|成功|警告|错误)(?:\s+\d+)?(?:\]|\*\*|[:：])+\s*/i;
export const reportLevels = {
  SUCCESS: 'success', WARNING: 'warning', WARN: 'warning', ERROR: 'error',
  成功: 'success', 警告: 'warning', 错误: 'error',
};
