import path from 'node:path';
import { realpathSync } from 'node:fs';

const routePrefix = 'file-delivery-v1-';
export const isDeliveryRequestId = (value) => typeof value === 'string' &&
  value.startsWith(routePrefix) && /^[a-f0-9]{64}$/.test(value.slice(routePrefix.length));
export const deliveryRequestId = (hash) => routePrefix + hash;

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Resolve the nearest existing parent too, so an output directory that has yet
// to be created cannot escape through a junction along its path.
export function inDeliveryWorkspace(workspace, target) {
  if (!workspace || !path.isAbsolute(workspace) || !path.isAbsolute(target) || !isWithin(workspace, target)) return false;
  try {
    const root = realpathSync(workspace);
    let ancestor = target;
    for (;;) {
      try { return isWithin(root, realpathSync(ancestor)); }
      catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return false; }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return false;
      ancestor = parent;
    }
  } catch {
    return false;
  }
}

const fileAction = /(?:生成|输出|交付|导出|打包|另存|保存|写入|制作|创建|新建|转换|转成|给我|提供|做(?:成|个|一份|一个)|\b(?:export|generat(?:e|ing)|creat(?:e|ing)|sav(?:e|ing)|deliver|writ(?:e|ing)|produc(?:e|ing)|output|return|convert|build)\b)/i;
const fileObject = /(?:文件|单文件|独立产物|\b(?:files?|deliverables?|artifacts?)\b|[^\s。；、,:："'<>\\/[()]+[.][a-z][a-z0-9_+-]{0,14}(?=$|[\s。；、,，;:："'()\]\x60]))/i;
const formatOutput = /(?:生成|导出(?:为|成)?|创建|制作|交付|保存(?:为|成)|另存(?:为|成)|(?:转换|改|转|打包)(?:为|成)|(?:export|convert|save)\s+(?:it\s+)?(?:as|to)\s+|(?:generate|create|deliver)\s+(?:an?\s+)?)(?:\s*(?:一个|一份|一张))?\s*[A-Z][A-Z0-9]{1,11}(?![A-Za-z0-9_])/;
const chatOnly = /(?:只在|仅在|直接在|不要写入，?在)[^。！？;\n]{0,14}(?:聊天|会话|对话|消息|回复)[^。！？;\n]{0,18}(?:贴|给|显示|回复|输出|回答)|(?:直接|只|仅)(?:把.{0,18})?贴(?:出|上|给我)?(?:源代码|源码|代码)|(?:不要|不用|无需|不必)(?:生成|创建|写入|保存|落盘)(?:任何|新|本地)?文件|(?:in (?:this |the )?chat only|(?:paste|show|reply with) [^.\n]{0,60}(?:only |directly )?(?:in (?:this |the )?chat|in your (?:reply|response))|do not (?:create|write|save) (?:any |a )?(?:local )?files?)/i;
const pause = /(?:先别|暂不|别急着|暂停|取消)(?:执行|动手|实施|交接|委托|生成|创建|写入|保存|导出|这次任务)|(?:先|只|仅)(?:给|说|讲|看|讨论|列|写)(?:我)?(?:个|一下|一份)?(?:方案|思路|建议|计划)|\b(?:hold off|plan only|just explain|explain only)\b|^\/plan\b/i;
const question = /^\s*(?:[>“"'「]|(?:我想知道|请问|请(?:帮我)?|帮我)?(?:如何|为什么|怎么|有没(?:有)?|可否解释|解释一下|看一下|查看|分析|评估|检查|审查|比较)|(?:how|why|what|explain|review|compare|check|inspect)\b)/i;
const explicitOther = /(?:交给|交由|委托给?|改用|让|使用|用|切换到|use\s+|ask\s+|delegate\s+to\s+)\s*(?:本机的?|本地的?)?\s*(?:codex|antigravity|gemini|cursor|你自己|当前(?:助手|会话)|其他执行器)|(?:本轮|这次)?(?:由你|你来|自己)(?:直接|自行|亲自)?(?:执行|完成|生成|写入)|\/codex-execute\b/i;
const explicitClaude = /(?:交给|交由|委托给?|改用|让|使用|用|切换到|use\s+|ask\s+|delegate\s+to\s+)\s*(?:本机的?|本地的?)?\s*claude\b/i;
const disableEngine = /(?:不要|不用|别|无需|禁止|不(?:要)?交给|不委托|不使用)\s*(?:使用|调用|启动|交给|委托给?)?\s*(?:opencode|deepseek\s*harness|dsh|claude(?:\s*(?:code|cli))?)\b|\b(?:do not|don't|without|never)\s+(?:use\s+|call\s+)?(?:opencode|deepseek\s*harness|dsh|claude(?:\s*(?:code|cli))?)\b/i;
const negative = /^\s*(?:(?:我|本轮|这次|请)?\s*(?:不(?:用|要|必)|别|无需|禁止)|(?:do not|don't|never)\b)/i;
export const bareFileFormat = /^\s*(?:请\s*|帮我\s*)?(?:生成|导出(?:为|成)?|保存为|另存为|转换为)\s*(?:一个|一份|一张)?\s*[a-z][a-z0-9]{1,11}\s*[。.!！]?\s*$/i;

export function unquotedRequest(prompt) {
  let fence;
  return prompt.split(/\r?\n/).filter((line) => {
    const marker = line.match(/^\s*(\x60{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence)) fence = undefined;
      return false;
    }
    return !fence && !/^\s*>/.test(line);
  }).join('\n');
}

// Recognize user-facing delivery wording, independent of file format. Ambiguous
// instructions still go through the ordinary model-based routing and permissions.
export function isFileDelivery(prompt, engine) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 48_000) return false;
  const visible = unquotedRequest(prompt);
  if (question.test(visible) || chatOnly.test(visible) || pause.test(visible) || disableEngine.test(visible) ||
      /(?<!不要|不用|禁止|别)在(?:聊天|会话|对话|回复)中(?:直接)?(?:输出|粘贴|贴出|显示|回复)/.test(visible) ||
      /(?:不要|禁止|无需)(?:落盘|写入磁盘|保存到本机|保存到本地)/.test(visible)) return false;
  if (bareFileFormat.test(visible)) return true;
  const clauses = visible.split(/[\n。！？；，;!?]/);
  if (clauses.some((clause) => !negative.test(clause) && (explicitOther.test(clause) ||
      (engine !== 'claude' && explicitClaude.test(clause))))) return false;
  return clauses.some((clause) => {
    if (negative.test(clause)) return false;
    return formatOutput.test(clause) || (fileAction.test(clause) && fileObject.test(clause));
  });
}
