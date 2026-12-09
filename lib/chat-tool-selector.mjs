export const webModes = ['auto', 'always', 'disabled'];

const explicitSearch = /\b(?:cari(?:kan)?|telusuri|verifikasi|search|look up|browse|verify)\b/i;
const fresh = /\b(?:hari ini|kemarin|terbaru|terkini|saat ini|sekarang|minggu ini|updated|latest|today|yesterday|current|right now|this week)\b/i;
const dateQuestion = /^(?:(?:sekarang|hari ini)\s+)?(?:tanggal berapa|hari apa|jam berapa|what (?:day|date|time) is it)\b/i;
const githubReview = /\b(?:review|baca|ulas|periksa|rangkum|audit|analyse|analyze|summarize|read|inspect)\b/i;

export function selectTools({ mode = 'auto', tool, github, messages }) {
  const prompt = messages.at(-1)?.content || '';
  const recentQuestions = messages.filter(message => message.role === 'user').slice(-3).map(message => message.content);
  const inheritedSearch = prompt.length < 160 && recentQuestions.slice(0, -1).some(question =>
    fresh.test(question) && !dateQuestion.test(question) || explicitSearch.test(question));
  const reference = github || (githubReview.test(prompt) && githubReference(prompt)) || '';
  let webSearch;
  if (mode !== 'disabled') {
    if (mode === 'always' || tool || (!dateQuestion.test(prompt) && !reference &&
      (fresh.test(prompt) || explicitSearch.test(prompt) || inheritedSearch))) webSearch = 'required';
    else if (!dateQuestion.test(prompt) && !reference) webSearch = 'auto';
  }
  return { webSearch, github: reference };
}

function githubReference(prompt) {
  const url = URL.parse(prompt.match(/https:\/\/github\.com\/[^\s<>)\]]+/i)?.[0] || '');
  if (url?.origin !== 'https://github.com' || url.username || url.password) return '';
  const [, owner, repo, type, ref, ...file] = url.pathname.replace(/\/$/, '').split('/');
  if (!/^[\w-]+$/.test(owner || '') || !/^[\w.-]+$/.test(repo || '')) return '';
  if (!type) return owner + '/' + repo + ':README.md';
  if (type === 'blob' && ref && file.length) {
    try { return owner + '/' + repo + ':' + decodeURIComponent(file.join('/')) + '@' + decodeURIComponent(ref); }
    catch { return ''; }
  }
  return '';
}
