// The block-mapping subset of YAML that yarn.lock (Yarn 2+), pnpm-lock.yaml, .yarnrc.yml and pnpm-workspace.yaml use.

export type YamlValue = string | YamlMap;
/** A Map, so a key such as `__proto__` is only a key. */
export type YamlMap = Map<string, YamlValue>;

export const yamlMap = (v: YamlValue | undefined): YamlMap | undefined => (v instanceof Map ? v : undefined);
export const yamlString = (v: YamlValue | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

function scalar(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('"')) return (/^"((?:[^"\\]|\\.)*)"/.exec(s)?.[1] ?? s).replace(/\\(["\\/])/g, '$1');
  if (s.startsWith("'")) return (/^'((?:[^']|'')*)'/.exec(s)?.[1] ?? s).replace(/''/g, "'");
  const comment = s.search(/\s#/);
  return comment >= 0 ? s.slice(0, comment).trimEnd() : s;
}

/** `{integrity: sha512-…, tarball: https://…}`; nested values are kept as text. */
function flowMap(raw: string): YamlMap {
  const out: YamlMap = new Map();
  for (const m of raw.slice(1).matchAll(/("[^"]*"|'[^']*'|[^\s,:{}"']+)\s*:\s+("[^"]*"|'[^']*'|[^,}]+)/g)) out.set(scalar(m[1]), scalar(m[2]));
  return out;
}

const KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'].*?)\s*:(?:\s+(.*))?$/;

/** Each document of a file that may hold several, separated by `---` lines. */
export const parseYamlDocuments = (text: string): YamlMap[] => text.split(/^---(?:\s.*)?$/m).map(parseYaml);

/** Reads nested mappings by indentation. Lists, block text and anything else are skipped, not reported. */
export function parseYaml(text: string): YamlMap {
  const root: YamlMap = new Map();
  /** Open mappings, outermost first: `indent` is that of the key that opened each. */
  const open: { indent: number; map: YamlMap }[] = [{ indent: -1, map: root }];
  /** Deeper lines than this belong to a value that is skipped. */
  let skipBelow = Infinity;
  let longKey: { indent: number; key: string } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line === '---') continue;
    let indent = raw.length - raw.trimStart().length;
    if (indent > skipBelow) continue;
    skipBelow = Infinity;
    if (line === '-' || line.startsWith('- ')) {
      skipBelow = indent;
      continue;
    }
    while (open[open.length - 1].indent >= indent) open.pop();
    const parent = open[open.length - 1].map;
    // `? key` with `: value` on the next line: how keys over 1,024 characters are written.
    if (line.startsWith('? ')) {
      longKey = { indent, key: scalar(line.slice(2)) };
      continue;
    }
    if (longKey && indent === longKey.indent && (line === ':' || line.startsWith(': '))) {
      const map: YamlMap = new Map();
      parent.set(longKey.key, map);
      open.push({ indent, map });
      longKey = undefined;
      line = line.slice(1).trim();
      if (!line) continue;
      indent += 2;
    }
    longKey = undefined;
    const m = KEY.exec(line);
    if (!m) continue;
    const target = open[open.length - 1].map;
    const key = scalar(m[1]);
    const value = m[2]?.trim() ?? '';
    if (!value || value.startsWith('#')) {
      const map: YamlMap = new Map();
      target.set(key, map);
      open.push({ indent, map });
    } else {
      target.set(key, value.startsWith('{') ? flowMap(value) : scalar(value));
      skipBelow = indent;
    }
  }
  return root;
}
