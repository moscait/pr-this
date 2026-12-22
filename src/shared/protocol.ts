import type { ChatTurn, WebviewMessage } from './types';
import { isLogicLanguage } from './logic';
import { VULN_ID } from './deps';

const MAX_ASK_TURNS = 20;
const MAX_ASK_CHARS = 20000;
const MAX_PATH_CHARS = 4096;
const MAX_RULE_KEY_CHARS = 1024;
const MAX_RULE_NAME_CHARS = 512;

/** Runtime boundary guard for messages posted from the webview; returns `undefined` if malformed. */
export function parseWebviewMessage(raw: unknown): WebviewMessage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const m = raw as Record<string, unknown>;
  switch (m.type) {
    case 'ready':
    case 'regenerate':
    case 'configureProvider':
    case 'copyMarkdown':
    case 'openLogicSettings':
    case 'deps:enable':
    case 'deps:dismiss':
    case 'deps:turnOff':
    case 'deps:repoOff':
    case 'deps:retry':
    case 'deps:manage':
      return { type: m.type };
    case 'deps:advisory':
      if (typeof m.id !== 'string' || !VULN_ID.test(m.id)) return undefined;
      return { type: 'deps:advisory', id: m.id };
    case 'explainFile':
      if (typeof m.path !== 'string' || !m.path || m.path.length > MAX_PATH_CHARS) return undefined;
      if (m.force !== undefined && typeof m.force !== 'boolean') return undefined;
      return { type: 'explainFile', path: m.path, force: m.force };
    case 'loadImage':
      if (typeof m.path !== 'string' || !m.path || m.path.length > MAX_PATH_CHARS) return undefined;
      return { type: 'loadImage', path: m.path };
    case 'openDiff':
      if (typeof m.path !== 'string' || !m.path || m.path.length > MAX_PATH_CHARS) return undefined;
      return { type: 'openDiff', path: m.path };
    case 'openFile': {
      if (typeof m.path !== 'string' || !m.path || m.path.length > MAX_PATH_CHARS) return undefined;
      if (m.line !== undefined && (typeof m.line !== 'number' || !Number.isFinite(m.line) || m.line < 1)) return undefined;
      if (m.side !== undefined && m.side !== 'old' && m.side !== 'new') return undefined;
      return { type: 'openFile', path: m.path, line: m.line, side: m.side };
    }
    case 'ask': {
      if (typeof m.id !== 'string' || !m.id || m.id.length > 128) return undefined;
      if (typeof m.question !== 'string' || !m.question.trim()) return undefined;
      if (m.path !== undefined && (typeof m.path !== 'string' || m.path.length > MAX_PATH_CHARS)) return undefined;
      if (!Array.isArray(m.history)) return undefined;
      const history: ChatTurn[] = [];
      for (const t of m.history.slice(-MAX_ASK_TURNS)) {
        if (!t || typeof t !== 'object') return undefined;
        const turn = t as Record<string, unknown>;
        if ((turn.role !== 'user' && turn.role !== 'assistant') || typeof turn.content !== 'string') return undefined;
        history.push({ role: turn.role, content: turn.content.slice(0, MAX_ASK_CHARS) });
      }
      return {
        type: 'ask',
        id: m.id,
        history,
        question: m.question.slice(0, MAX_ASK_CHARS),
        path: m.path,
      };
    }
    case 'cancelAsk':
      if (typeof m.id !== 'string' || !m.id || m.id.length > 128) return undefined;
      return { type: 'cancelAsk', id: m.id };
    case 'logic:enable':
    case 'logic:dismiss': {
      if (!Array.isArray(m.languages) || !m.languages.length || m.languages.length > 16) return undefined;
      if (!m.languages.every(isLogicLanguage)) return undefined;
      return { type: m.type, languages: [...new Set(m.languages)] };
    }
    case 'logic:history':
      if (typeof m.path !== 'string' || !m.path || m.path.length > MAX_PATH_CHARS) return undefined;
      if (typeof m.key !== 'string' || !m.key || m.key.length > MAX_RULE_KEY_CHARS) return undefined;
      if (typeof m.name !== 'string') return undefined;
      return { type: 'logic:history', path: m.path, key: m.key, name: m.name.slice(0, MAX_RULE_NAME_CHARS) };
    default:
      return undefined;
  }
}
