import { unquotedRequest } from './file-delivery.mjs';

export const noTestCodeInstruction = '禁止生成、编写或修改测试代码，包括临时测试页和测试脚本。';

const chinese = /(?:不要|不用|别|无需|不必|不需要|禁止|不允许|不应|不)(?:再|额外|另外|另行|自行|应)?\s*(?:编写|写入|写|生成|创建|新建|添加|新增|修改|提交|交付|提供|产出|制作)(?:[、/或和]\s*(?:编写|写|生成|创建|新建|添加|新增|修改))*\s*(?:任何|新的?|额外的?|额外新增|一份|一个)?\s*(?:临时的?\s*)?(?:单元\s*|自动化\s*|集成\s*|端到端\s*)?测试(?:代码|脚本|页(?:面)?|文件|套件|用例|程序)/;
const english = /\b(?:(?:do not|don['’]t|never|no need to|must not|without)\s+(?:write|create|generate|add|modify|produce|submit|include)(?:\s+(?:or|and)\s+(?:write|create|generate|add|modify))*\s+|no\s+)(?:(?:any|new|extra|additional|temporary|unit|integration|automated|e2e)\s+)*(?:tests\b|test\s+(?:code|scripts?|pages?|files?|suites?|cases?|harness(?:es)?|fixtures?)\b)/i;

export function forbidsTestCode(prompt) {
  if (typeof prompt !== 'string') return false;
  return unquotedRequest(prompt).split(/[\r\n。！？；;!?]/).some((clause) => {
    // A description of when to apply the rule is not a rule for this task.
    if (/(?:如果|若|当|遇到|明确要求)[^。]*(?:测试代码|测试脚本|测试页)[^。]{0,6}时|^\s*(?:if|when)\b/i.test(clause)) return false;
    return chinese.test(clause) || english.test(clause);
  });
}
