// SPDX-License-Identifier: Apache-2.0
type Tag = 'section' | 'h2' | 'p' | 'strong' | 'details' | 'summary'
  | 'table' | 'caption' | 'thead' | 'tbody' | 'tr' | 'th' | 'td';
type Child = string | { readonly tag: Tag; readonly children: ReportFragment };
export type ReportFragment = readonly Child[];
type Element = { tag: Tag | 'root'; last: string; children: Child[] };
const MAX_BYTES = 512 * 1024;
const MAX_DEPTH = 32;
const entities = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['#39', "'"],
]);

function accepts({ tag, last }: Element, child: string): child is Tag | 'text' {
  switch (tag) {
    case 'table':
      return (!last && child === 'caption') || ((!last || last === 'caption') && child === 'thead')
        || (last !== 'tbody' && child === 'tbody');
    case 'thead': case 'tbody': return child === 'tr';
    case 'tr': return child === 'th' || child === 'td';
    case 'details':
      if (!last) return child === 'summary';
      break;
    case 'p': case 'h2': case 'caption': case 'strong': case 'summary':
      return child === 'text' || child === 'strong';
  }
  return /^(text|strong|section|h2|p|table|details)$/.test(child);
}

function complete({ tag, last }: Element) {
  if (tag === 'table') return last === 'tbody';
  if (tag === 'details') return !!last && last !== 'summary';
  return !!last || !/^(thead|tbody|tr|section|summary)$/.test(tag);
}

// Consume every character. Only exact, attribute-free tokens can become markup.
export function scanReport(html: string): ReportFragment | null {
  if (typeof html !== 'string' || html.length > MAX_BYTES || new TextEncoder().encode(html).byteLength > MAX_BYTES
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]/u.test(html)) return null;

  const output: Child[] = [];
  const stack: Element[] = [{ tag: 'root', last: '', children: output }];
  let hasText = false;
  for (const [token] of html.matchAll(/[^<]+|<\/?[a-z0-9]+>|</g)) {
    const parent = stack.at(-1)!;
    if (token === '<') return null;
    if (token.startsWith('</')) {
      if (parent.tag === 'root' || token.slice(2, -1) !== parent.tag || !complete(parent)) return null;
      stack.pop();
      stack.at(-1)!.children.push({ tag: parent.tag, children: parent.children });
    } else if (token.startsWith('<')) {
      const tag = token.slice(1, -1);
      if (stack.length > MAX_DEPTH || !accepts(parent, tag) || tag === 'text') return null;
      parent.last = tag;
      stack.push({ tag, last: '', children: [] });
    } else {
      if (!/^[\t\n\r ]+$/.test(token)) {
        if (!accepts(parent, 'text')) return null;
        parent.last = 'text';
        hasText = true;
      } else if (/^(table|thead|tbody|tr)$/.test(parent.tag)) continue;
      if (/&(?!(?:amp|lt|gt|quot|apos|#39);)(?:#|\w+;)/.test(token)) return null;
      const text = token.replace(/&(\w+|#39);/g, (_, name: string) => entities.get(name)!);
      parent.children.push(text);
    }
  }
  return stack.length === 1 && hasText ? output : null;
}
