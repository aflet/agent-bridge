import { unquotedRequest } from './file-delivery.mjs';

// Only intercept clear requests to inspect or explain the project. Judge the
// user's turn, never the agent's expanded plan or the size of the workspace.
const inspect = /^(?:(?:请|麻烦|能否|可以|帮我|给我|你|先|再|只|仅|想|我想|顺便)\s*)*(?:只读|请问|看一下|看下|看看|查看|查询|查一下|查下|查找|找一下|搜一下|搜索|检索|阅读|读取|找出|分析|排查|定位|解释|说明|梳理|列出|汇总|统计|检查|核对|对比|比较|评估|审查|审阅|总结|为什么|哪里|哪些)/;
const question = /(?:有没有|是什么|在哪里|有什么区别|是否有|怎么回事|什么原因|怎么用|哪些(?:模块|文件|引脚)|谁在用)/;
const inspectEn = /^(?:(?:please|just|only|can you|could you)\s+)*(?:read[- ]only|read|inspect|explain|review|analy[sz]e|compare|trace|summari[sz]e|list|find|search|check|look (?:at|up)|show me|why|where|which)\b/i;

const delegate = /(?:交给|交由|委托|派给|转给|后台(?:执行|运行|分析|处理|查|搜|看|帮)|(?:用|让|由|通过|指定|调用|启动|请|给|转)\s*(?:本地|当前|所选|后台)?\s*(?:执行器|执行引擎|opencode|harness|deepseek|dsh|claude)|\/opencode-execute\b|\b(?:delegate|in the background|(?:ask|use|via|using)\s+(?:the )?(?:engine|executor|opencode|deepseek|harness|dsh|claude))\b)/i;
const change = /修复|修好|修正|改|调整|替换|删除|移除|重构|优化|实现|新增|增加|加个|加一|加上|补上|添加|更新|升级|补充|配置好|安装|部署|发布|提交|推送|应用补丁|落地/;
const run = /执行|运行|跑一下|跑一遍|跑下|构建|编译|测试|烧录/;
const deliver = /生成|交付|导出|输出(?:到|为|成)|打包|保存|另存|写入|创建|新建|转成|做成|制作|落盘|写个|写一|做个|做一|写到|写进|(?:输出|给我|提供|整理成)(?:一份|一个)?(?:文件|文档)|(?:输出|给我|提供|整理成).{0,32}(?:\.\w{1,10}\b|excel|csv|pdf|xlsx?|html)/i;
const actionEn = /\b(?:fix|apply|implement|edit|modify|change|replace|remove|delete|refactor|update|upgrade|add|install|deploy|commit|push|publish|run|execute|build|compile|test|generate|deliver|export|save|write|create|produce|convert|package)\b/i;

export function isReadOnlyRequest(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 48_000) return false;
  const text = unquotedRequest(prompt).replace(/\x60[^\x60\n]*\x60/g, ' ').trim();
  if (!inspect.test(text) && !question.test(text) && !inspectEn.test(text)) return false;

  // Negative constraints and topics like "build logs" do not request work.
  // Leave mixed and uncertain requests to the ordinary handoff rules.
  const intent = text
    .replace(/(?:不要|不用|无需|不必|禁止|别|暂不|先不|不需要|不)\s*(?:再|实际|直接|自动)?(?:交给|委托|调用|使用|启动|修改|改动|更改|改|写入|生成|保存|创建|运行|执行|构建|编译|测试)/g, '')
    .replace(/\b(?:do not|don't|without|never|no)\s+(?:change|edit|modify|run|write|build|test|delegate|use)\b/gi, '');
  if (delegate.test(intent) || deliver.test(intent)) return false;
  const work = intent
    .replace(/(?:怎么|如何|怎样)(?:修改|修复|优化|重构|改|实现)|(?:修改|修复|优化|重构|改进)(?:方案|建议|思路)|实现(?:原理|逻辑|方式|细节)|这次修改|改了什么|改动点/g, '')
    .replace(/(?:编译|构建|运行|测试)(?:失败|日志|结果|报告|错误|报错|情况|记录)|执行(?:器|引擎|结果|日志)|运行时/g, '')
    .replace(/\b(?:build|test|run)\s+(?:logs?|results?|failures?|errors?|reports?|cases?)\b/gi, '');
  return !change.test(work) && !run.test(work) && !actionEn.test(work);
}
