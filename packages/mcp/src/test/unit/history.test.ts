import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import * as path from 'node:path';

import { buildHistorySql, foldCase, ftsPhrase, sanitizeQuery, sqlLiteral, SqliteCliHistoryReader, type SqliteExec } from '../../history';
import { PACKAGE_ROOT, REPO_ROOT, tmpDir } from '../helpers';

const SQLITE = '/usr/bin/sqlite3';
const FIXTURE = path.join(PACKAGE_ROOT, 'src', 'test', 'fixtures', 'history-schema-v1.sql');
const HISTORY_RS = path.join(REPO_ROOT, 'apps', 'macos', 'src-tauri', 'src', 'history.rs');

suite('history SQL building', () => {
	test('sanitizeQuery strips control characters (no new CLI line possible)', () => {
		assert.strictEqual(sanitizeQuery('a\nb\r\0c\t.shell'), 'a b  c .shell');
		assert.ok(!/[\u0000-\u001f]/.test(sanitizeQuery('x\n.shell echo pwned\r\n')));
	});

	test('quoting doubles the right characters on both layers', () => {
		assert.strictEqual(sqlLiteral("it's"), "'it''s'");
		assert.strictEqual(ftsPhrase('say "hi"'), '"say ""hi"""');
		const sql = buildHistorySql(`a"b'c`, 20, 0);
		assert.ok(sql.includes(`MATCH '"a""b''c"'`), sql);
	});

	test('limit and offset are clamped integers', () => {
		assert.match(buildHistorySql('', 1e9, -5), /LIMIT 100 OFFSET 0;$/);
		assert.match(buildHistorySql('', 2.7, 3.9), /LIMIT 2 OFFSET 3;$/);
		assert.match(buildHistorySql('', Number.NaN, Number.NaN), /LIMIT 1 OFFSET 0;$/);
	});

	test('queries under 3 characters use the substring scan', () => {
		assert.match(buildHistorySql('AB', 5, 0), /instr\(replace\(.*lower\(h\.raw_transcript\).*, 'ab'\) > 0/);
		assert.match(buildHistorySql('abc', 5, 0), /entries_fts MATCH/);
	});

	test('foldCase lowers A–Z and Latin-1 letters, nothing else', () => {
		assert.strictEqual(foldCase('ÜBER Äpfel ÉCOLE ŒUVRE ß'), 'über äpfel école œuvre ß');
		assert.strictEqual(foldCase('ΑΒΓ × Ж'), 'ΑΒΓ × Ж', 'other scripts and × stay as they are');
	});

	test('the reader always runs sqlite3 read-only, in safe mode, with the SQL as one argument', async () => {
		const dir = await tmpDir();
		const db = path.join(dir, 'h.sqlite');
		await fs.writeFile(db, '');
		const calls: (readonly string[])[] = [];
		const exec: SqliteExec = async (args) => {
			calls.push(args);
			return args[args.length - 1].startsWith('PRAGMA') ? '[{"user_version":1}]' : '';
		};
		await new SqliteCliHistoryReader(db, exec).search('x\n.shell rm -rf /', 5, 0);
		for (const args of calls) {
			assert.deepStrictEqual(args.slice(0, 4), ['-readonly', '-safe', '-bail', '-json']);
			assert.strictEqual(args[args.length - 2], db);
			assert.ok(!args[args.length - 1].includes('\n'));
		}
	});

	test('an FTS5 index the system sqlite3 cannot read falls back to the substring scan', async () => {
		const dir = await tmpDir();
		const db = path.join(dir, 'h.sqlite');
		await fs.writeFile(db, '');
		const sqls: string[] = [];
		const exec: SqliteExec = async (args) => {
			const sql = args[args.length - 1];
			sqls.push(sql);
			if (sql.startsWith('PRAGMA')) {
				return '[{"user_version":1}]';
			}
			if (sql.includes('MATCH')) {
				throw new Error('Error: in prepare, invalid fts5 file format (found 5, expected 4 or 5) - run \'rebuild\'');
			}
			return '[{"id":7,"created_at":1,"raw_transcript":"Glossar pflegen","cleaned_text":"Glossar pflegen.","template_name":null,"target_bundle_id":null,"target_app_name":null,"delivery":"pasted"}]';
		};
		const page = await new SqliteCliHistoryReader(db, exec).search('glossar', 5, 0);
		assert.deepStrictEqual(page.entries.map((e) => e.id), [7]);
		assert.match(page.notice ?? '', /without the full-text index/);
		assert.match(sqls[sqls.length - 1], /lower\(h\.raw_transcript\).*, 'glossar'\) > 0/);
	});

	test('a sqlite3 without -safe (SQLite < 3.37) is retried once without it', async () => {
		const dir = await tmpDir();
		const db = path.join(dir, 'h.sqlite');
		await fs.writeFile(db, '');
		const calls: (readonly string[])[] = [];
		const orig = console.error;
		console.error = () => {};
		try {
			const exec: SqliteExec = async (args) => {
				calls.push(args);
				if (args.includes('-safe')) {
					throw new Error('sqlite3: Error: unknown option: -safe');
				}
				return args[args.length - 1].startsWith('PRAGMA') ? '[{"user_version":1}]' : '[]';
			};
			const page = await new SqliteCliHistoryReader(db, exec).list(5, 0);
			assert.deepStrictEqual(page.entries, []);
		} finally {
			console.error = orig;
		}
		assert.strictEqual(calls.length, 3, 'one failed -safe call, then both statements without it');
		assert.ok(calls.slice(1).every((a) => !a.includes('-safe') && a[0] === '-readonly'));
	});

	test('other search errors are not masked by the fallback', async () => {
		const dir = await tmpDir();
		const db = path.join(dir, 'h.sqlite');
		await fs.writeFile(db, '');
		let calls = 0;
		const exec: SqliteExec = async (args) => {
			calls++;
			if (args[args.length - 1].startsWith('PRAGMA')) {
				return '[{"user_version":1}]';
			}
			throw new Error('Error: database is locked');
		};
		await assert.rejects(new SqliteCliHistoryReader(db, exec).search('glossar', 5, 0), /database is locked/);
		assert.strictEqual(calls, 2, 'no retry for a non-FTS error');
	});

	test('buildHistorySql with scan forces the substring scan', () => {
		assert.doesNotMatch(buildHistorySql('glossar', 5, 0, true), /MATCH/);
		assert.match(buildHistorySql('glossar', 5, 0, true), /instr\(/);
	});
});

suite('history fixture', () => {
	test('the fixture matches the migration in history.rs (no schema drift)', () => {
		const rs = readFileSync(HISTORY_RS, 'utf-8');
		const fixture = readFileSync(FIXTURE, 'utf-8');
		const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
		const migration = /const MIGRATION_V1: &str = "([\s\S]*?)";/.exec(rs)?.[1];
		assert.ok(migration, 'MIGRATION_V1 found in history.rs');
		assert.ok(norm(fixture).includes(norm(migration)), 'fixture contains the current MIGRATION_V1');
	});
});

const haveSqlite = process.platform === 'darwin' && existsSync(SQLITE);

(haveSqlite ? suite : suite.skip)('SqliteCliHistoryReader against a real database', () => {
	let dir: string;
	let db: string;

	const sql = (statements: string): void => {
		execFileSync(SQLITE, [db], { input: statements });
	};
	const insert = (id: number, at: number, raw: string, cleaned: string): string =>
		`INSERT INTO entries (id, created_at, raw_transcript, cleaned_text, template_name, cleanup_status, delivery, intent, target_bundle_id, target_app_name)
		 VALUES (${id}, ${at}, ${sqlLiteral(raw)}, ${sqlLiteral(cleaned)}, 'Default Cleanup', 'cleaned', 'pasted', 'insert', 'com.apple.Terminal', 'Terminal');`;

	suiteSetup(async () => {
		dir = await tmpDir();
		db = path.join(dir, 'history.sqlite');
		sql(`PRAGMA journal_mode=WAL;\n${readFileSync(FIXTURE, 'utf-8')}`);
		sql([
			insert(1, 1000, 'erster Eintrag Glossar', 'Erster Eintrag: Glossar.'),
			insert(2, 3000, 'Dampfschifffahrtsgesellschaft', 'Dampfschifffahrtsgesellschaft'),
			insert(3, 2000, `quote ' and "double" NEAR AND * x`, 'operators'),
			insert(4, 4000, 'kurz ab', 'Kurz ab.'),
		].join('\n'));
	});

	test('list returns newest first with all history_v1 fields', async () => {
		const page = await new SqliteCliHistoryReader(db).list(10, 0);
		assert.deepStrictEqual(page.entries.map((e) => e.id), [4, 2, 3, 1]);
		assert.deepStrictEqual(page.entries[0], {
			id: 4,
			createdAt: 4000,
			rawTranscript: 'kurz ab',
			cleanedText: 'Kurz ab.',
			templateName: 'Default Cleanup',
			targetBundleId: 'com.apple.Terminal',
			targetAppName: 'Terminal',
			delivery: 'pasted',
		});
	});

	test('limit and offset page through the list', async () => {
		const page = await new SqliteCliHistoryReader(db).list(2, 1);
		assert.deepStrictEqual(page.entries.map((e) => e.id), [2, 3]);
	});

	test('trigram search finds a substring inside a compound word, case-insensitively', async () => {
		const page = await new SqliteCliHistoryReader(db).search('SCHIFFFAHRT', 10, 0);
		assert.deepStrictEqual(page.entries.map((e) => e.id), [2]);
	});

	test('search covers raw and cleaned text', async () => {
		assert.deepStrictEqual((await new SqliteCliHistoryReader(db).search('glossar', 10, 0)).entries.map((e) => e.id), [1]);
		assert.deepStrictEqual((await new SqliteCliHistoryReader(db).search('operators', 10, 0)).entries.map((e) => e.id), [3]);
	});

	test('a query under 3 characters falls back to the substring scan', async () => {
		const page = await new SqliteCliHistoryReader(db).search('ab', 10, 0);
		assert.deepStrictEqual(page.entries.map((e) => e.id), [4]);
	});

	test('the substring scan folds umlauts like the trigram index does', async () => {
		const udb = path.join(dir, 'umlaut.sqlite');
		execFileSync(SQLITE, [udb], { input: readFileSync(FIXTURE, 'utf-8') });
		execFileSync(SQLITE, [udb], {
			input: `INSERT INTO entries (id, created_at, raw_transcript, cleaned_text, template_name, cleanup_status, delivery, intent, target_bundle_id, target_app_name)
				VALUES (1, 1, 'Überweisung an ÉCOLE', 'Überweisung.', NULL, 'cleaned', 'pasted', 'insert', NULL, NULL);`,
		});
		const scan = (q: string): string => execFileSync(SQLITE, ['-readonly', '-json', udb, buildHistorySql(q, 10, 0, true)], { encoding: 'utf-8' });
		for (const q of ['über', 'ÜBER', 'école', 'üb']) {
			assert.match(scan(q), /"id":1/, q);
		}
		assert.deepStrictEqual((await new SqliteCliHistoryReader(udb).search('über', 10, 0)).entries.map((e) => e.id), [1]);
	});

	test('quoting attacks are taken literally: no execution, no error', async () => {
		const reader = new SqliteCliHistoryReader(db);
		const marker = path.join(dir, 'pwned');
		const attacks = [
			"'", '"', `' OR 1=1 --`, `"; DROP TABLE entries; --`, '--',
			`x\n.shell touch ${marker}`, `x\r.system touch ${marker}`, 'x\0y',
			`'); ATTACH DATABASE '${marker}' AS p; --`, 'NEAR(a b)', 'a AND b', 'abc*', 'raw_transcript: x', '.shell id',
		];
		for (const q of attacks) {
			const page = await reader.search(q, 10, 0);
			assert.ok(Array.isArray(page.entries), q);
		}
		assert.strictEqual(existsSync(marker), false, 'no shell command or ATTACH ran');
		assert.strictEqual((await reader.list(10, 0)).entries.length, 4, 'the table still exists');
		assert.deepStrictEqual((await reader.search(`' and "double" NEAR AND *`, 10, 0)).entries.map((e) => e.id), [3]);
	});

	test('a missing database is an empty list with a notice', async () => {
		const page = await new SqliteCliHistoryReader(path.join(dir, 'nope.sqlite')).list(10, 0);
		assert.deepStrictEqual(page.entries, []);
		assert.match(page.notice ?? '', /No dictation history/);
	});

	test('an uninitialised database (user_version 0) is an empty list with a notice', async () => {
		const empty = path.join(dir, 'empty.sqlite');
		execFileSync(SQLITE, [empty, 'CREATE TABLE t(x);']);
		const page = await new SqliteCliHistoryReader(empty).list(10, 0);
		assert.deepStrictEqual(page.entries, []);
		assert.match(page.notice ?? '', /not initialised/);
	});

	test('a newer schema without history_v1 reports the version mismatch', async () => {
		const newer = path.join(dir, 'newer.sqlite');
		execFileSync(SQLITE, [newer, 'CREATE TABLE t(x); PRAGMA user_version = 2;']);
		await assert.rejects(new SqliteCliHistoryReader(newer).list(10, 0), /newer than verba-mcp supports/);
	});

	test('the reader never writes: the database file is unchanged', async () => {
		const before = await fs.readFile(db);
		await new SqliteCliHistoryReader(db).search('Glossar', 10, 0);
		assert.ok(before.equals(await fs.readFile(db)));
	});
});
