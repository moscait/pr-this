import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commitSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { buildCommitSummary } from '../logic/history';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { SessionLogic } from '../logic/session';
import { suggestedLanguages } from '../shared/logic';
import type { ChangeSession, LogicLanguage } from '../shared/types';

// The real modules, downloaded once per machine into the folder the other logic tests share.
const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-sql-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' });
  const write = (f: string, c: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  };
  const commit = (m: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', m);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, write, commit };
}

const source = () => new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-sql-cache-'))));
const ALL = new Set<LogicLanguage>(['tsql', 'postgresql', 'mysql', 'csharp']);

const PG = (limit: number) => `CREATE OR REPLACE FUNCTION billing.credit_ok(p_customer integer, p_amount numeric) RETURNS boolean AS $$
DECLARE
  v_limit numeric;
BEGIN
  SELECT credit_limit INTO v_limit FROM billing.customers WHERE id = p_customer;
  IF p_amount > v_limit * ${limit} THEN
    RAISE EXCEPTION 'over the limit';
  END IF;
  RETURN true;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION billing.place_order(p_customer integer, p_amount numeric) RETURNS void AS $$
BEGIN
  PERFORM billing.credit_ok(p_customer, p_amount);
  INSERT INTO billing.orders(customer_id, amount) VALUES (p_customer, p_amount);
END;
$$ LANGUAGE plpgsql;
`;

const MYSQL = (min: number) => `DELIMITER //
CREATE PROCEDURE shop_check(IN qty INT UNSIGNED)
BEGIN
  IF qty < ${min} THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'too few';
  END IF;
END //
DELIMITER ;
`;

const AUDIT = (tag: string) => `CREATE TABLE IF NOT EXISTS audit (id bigserial PRIMARY KEY, at timestamptz DEFAULT now(), tag text DEFAULT '${tag}');\n`;

const MIGRATION = (n: number) => `ALTER TABLE orders ADD COLUMN note${n} VARCHAR(20);\n`;

async function described(dir: string, sha: string, enabled: ReadonlySet<LogicLanguage>, callers = false): Promise<ChangeSession> {
  const s = await commitSession(dir, sha, []);
  await new SessionLogic(source()).distill(s, { enabled, ...(callers ? { callers: { exclude: [] } } : {}), onChange: () => undefined });
  return s;
}

test('SQL dialects: each script is read in its own dialect; an undecided one takes the change’s majority', async () => {
  const r = repo();
  r.write('db/credit.sql', PG(1));
  r.write('db/shop.sql', MYSQL(1));
  r.write('db/V2__note.sql', MIGRATION(1));
  r.write('db/audit.sql', AUDIT('a'));
  r.commit('one');
  r.write('db/audit.sql', AUDIT('b'));
  r.write('db/credit.sql', PG(2));
  r.write('db/shop.sql', MYSQL(2));
  r.write('db/V2__note.sql', MIGRATION(2));
  const sha = r.commit('two');

  const s = await described(r.dir, sha, ALL, true);
  const file = (p: string) => s.files.find((f) => f.path === p)!;
  assert.deepEqual(
    s.files.map((f) => `${f.path} ${f.logicLanguage} ${f.logicStatus}`),
    ['db/V2__note.sql postgresql ready', 'db/audit.sql postgresql ready', 'db/credit.sql postgresql ready', 'db/shop.sql mysql ready'],
    'the migration shows no dialect, so it takes the majority: two PostgreSQL scripts to one MySQL',
  );
  assert.equal(file('db/credit.sql').logic!.language, 'postgresql');
  const credit = file('db/credit.sql').logic!.rules.find((x) => x.name === 'billing.credit_ok')!;
  assert.equal(credit.change, 'modified');
  assert.match(credit.afterPseudocode ?? '', /p_amount > v_limit \* 2/);
  assert.deepEqual(
    credit.callers?.callers.map((c) => c.name),
    ['billing.place_order'],
    'PostgreSQL callers',
  );
  const shop = file('db/shop.sql').logic!.rules.find((x) => /shop_check/.test(x.name))!;
  assert.equal(shop.change, 'modified');

  // The commit summary names each file's dialect, by the rule agreed with LogicDistillery.
  const summary = await buildCommitSummary(source(), r.dir, sha, { enabled: ALL, exclude: [] });
  assert.deepEqual(
    summary.files.map((f) => `${f.path} ${f.language}`),
    ['db/V2__note.sql postgresql', 'db/audit.sql postgresql', 'db/credit.sql postgresql', 'db/shop.sql mysql'],
  );
});

test('SQL dialects: a script in a dialect that is off is suggested by name', async () => {
  const r = repo();
  r.write('db/credit.sql', PG(1));
  r.commit('one');
  r.write('db/credit.sql', PG(3));
  const s = await described(r.dir, r.commit('two'), new Set(['tsql']));
  assert.deepEqual([s.files[0].logicLanguage, s.files[0].logicStatus], ['postgresql', 'off']);
  assert.deepEqual(suggestedLanguages(s.files, []), ['postgresql']);
});
