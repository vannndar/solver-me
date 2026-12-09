
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import katex from 'katex';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import json from 'highlight.js/lib/languages/json';
import sql from 'highlight.js/lib/languages/sql';

for (const [name, language] of Object.entries({ bash, javascript, typescript, python, css, xml, json, sql })) {
  hljs.registerLanguage(name, language);
}

const markup = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const math = {
  name: 'inlineMath',
  level: 'inline',
  start: text => text.indexOf('$'),
  tokenizer(source) {
    const match = /^\$\$([^$]+?)\$\$|^\$([^$\n]+?)\$/.exec(source);
    if (match) return { type: 'inlineMath', raw: match[0], text: match[1] ?? match[2], display: !!match[1] };
  },
  renderer(token) {
    return katex.renderToString(token.text.trim(), { output: 'mathml', displayMode: token.display,
      throwOnError: false, trust: false, maxExpand: 250, maxSize: 10 });
  },
};
const marked = new Marked({ gfm: true });
marked.use({ extensions: [math], renderer: { html: token => markup(token.text ?? token.raw) } });

export function renderMarkdown(element, source) {
  const fragment = DOMPurify.sanitize(marked.parse(source), {
    USE_PROFILES: { html: true, mathMl: true },
    FORBID_TAGS: ['img', 'iframe', 'input', 'form', 'style', 'object', 'video', 'audio'],
    FORBID_ATTR: ['style', 'id', 'name', 'src', 'srcset'],
    RETURN_DOM_FRAGMENT: true,
  });
  for (const link of fragment.querySelectorAll('a')) {
    if (!/^(?:https?:\/\/|mailto:)/i.test(link.getAttribute('href') || '')) link.removeAttribute('href');
    else { link.rel = 'noopener noreferrer'; link.target = '_blank'; }
  }
  for (const code of fragment.querySelectorAll('pre code')) {
    const lang = [...code.classList].find(name => name.startsWith('language-'))?.slice(9);
    if (lang && hljs.getLanguage(lang) && code.textContent.length <= 20_000) {
      code.innerHTML = hljs.highlight(code.textContent, { language: lang, ignoreIllegals: true }).value;
    }
  }
  for (const table of fragment.querySelectorAll('table')) {
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll';
    wrapper.setAttribute('aria-label', 'Tabel');
    wrapper.tabIndex = 0;
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
  element.replaceChildren(fragment);
}

export function previewArtifact(source) {
  const fragment = DOMPurify.sanitize(source, {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    FORBID_TAGS: ['a', 'script', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link', 'image', 'use'],
    FORBID_ATTR: ['href', 'xlink:href', 'action', 'formaction', 'srcset'],
  });
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">' + fragment;
}

export function renderComponent(host, source) {
  let component;
  try { component = JSON.parse(source); } catch { /* The fallback below is visible. */ }
  const items = component?.items;
  if (component?.type !== 'accordion' || !Array.isArray(items) || !items.length || items.length > 20 ||
    !items.every(item => typeof item?.title === 'string' && typeof item?.text === 'string')) {
    host.append('Format komponen tidak didukung.');
    return;
  }
  const group = document.createElement('div');
  group.setAttribute('aria-label', 'Bagian interaktif');
  for (const item of items) {
    const section = document.createElement('details');
    const title = document.createElement('summary'); title.textContent = item.title.slice(0, 160);
    const text = document.createElement('p'); text.textContent = item.text.slice(0, 6000);
    section.append(title, text);
    group.append(section);
  }
  host.append(group);
}
