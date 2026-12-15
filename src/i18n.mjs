let current = 'zh-CN';

export const locale = () => current;
export const isEnglish = () => current === 'en';
export const t = (zh, en) => isEnglish() ? en : zh;

export function setLanguage(language) {
  current = language === 'en' ? 'en' : 'zh-CN';
}
