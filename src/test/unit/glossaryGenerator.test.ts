import * as assert from 'assert';

import { filterTerms, STOPWORDS, GlossaryGenerator } from '../../glossaryGenerator';

suite('filterTerms', () => {
	test('drops candidates the glossary would ignore (VERBA-85)', () => {
		const heading = 'A very long markdown heading that goes on well past sixty-four chars';
		assert.deepStrictEqual(filterTerms([heading, 'Bold\nspan', 'Verba'], []), ['Verba']);
	});

	test('removes terms shorter than 3 characters', () => {
		const result = filterTerms(['ab', 'cd', 'TypeScript', 'Go'], []);
		assert.deepStrictEqual(result, ['TypeScript']);
	});

	test('removes stopwords', () => {
		const result = filterTerms(['constructor', 'Verba', 'module', 'Pipeline'], []);
		assert.deepStrictEqual(result, ['Pipeline', 'Verba']);
	});

	test('removes common English stopwords from bold markdown', () => {
		const result = filterTerms(['must', 'should', 'with', 'that', 'Verba', 'returns', 'function'], []);
		assert.deepStrictEqual(result, ['Verba']);
	});

	test('removes already existing glossary terms', () => {
		const result = filterTerms(['Verba', 'Claude', 'Whisper'], ['Claude']);
		assert.deepStrictEqual(result, ['Verba', 'Whisper']);
	});

	test('deduplicates terms', () => {
		const result = filterTerms(['Verba', 'Claude', 'Verba', 'Claude'], []);
		assert.deepStrictEqual(result, ['Claude', 'Verba']);
	});

	test('sorts alphabetically', () => {
		const result = filterTerms(['Zebra', 'Alpha', 'Mango'], []);
		assert.deepStrictEqual(result, ['Alpha', 'Mango', 'Zebra']);
	});

	test('returns empty array for all-filtered input', () => {
		const result = filterTerms(['ab', 'constructor', 'module'], []);
		assert.deepStrictEqual(result, []);
	});

	test('trims whitespace from terms', () => {
		const result = filterTerms(['  Verba  ', '   ', '\tClaude\n'], []);
		assert.deepStrictEqual(result, ['Claude', 'Verba']);
	});
});

suite('GlossaryGenerator.parsePackageJson', () => {
	test('extracts project name and dependency names', () => {
		const pkg = JSON.stringify({
			name: 'verba',
			dependencies: { 'openai': '^4.0.0', 'express': '^4.18.0' },
			devDependencies: { 'mocha': '^10.0.0' },
		});
		const result = GlossaryGenerator.parsePackageJson(pkg);
		assert.ok(result.includes('verba'));
		assert.ok(result.includes('openai'));
		assert.ok(result.includes('express'));
		assert.ok(result.includes('mocha'));
	});

	test('extracts unscoped name from scoped packages', () => {
		const pkg = JSON.stringify({
			name: 'test-app',
			dependencies: { '@anthropic-ai/sdk': '^1.0.0', '@types/sinon': '^10.0.0' },
		});
		const result = GlossaryGenerator.parsePackageJson(pkg);
		assert.ok(result.includes('anthropic-ai/sdk'));
		assert.ok(result.includes('sdk'));
		assert.ok(result.includes('sinon'));
	});

	test('handles package.json with no dependencies', () => {
		const pkg = JSON.stringify({ name: 'my-app' });
		const result = GlossaryGenerator.parsePackageJson(pkg);
		assert.deepStrictEqual(result, ['my-app']);
	});

	test('handles invalid JSON gracefully', () => {
		const result = GlossaryGenerator.parsePackageJson('not valid json{{{');
		assert.deepStrictEqual(result, []);
	});
});

suite('GlossaryGenerator.parsePomXml', () => {
	test('extracts artifactId and groupId values', () => {
		const pom = `
			<project>
				<groupId>com.example</groupId>
				<artifactId>my-service</artifactId>
				<dependencies>
					<dependency>
						<groupId>org.springframework</groupId>
						<artifactId>spring-core</artifactId>
					</dependency>
				</dependencies>
			</project>`;
		const result = GlossaryGenerator.parsePomXml(pom);
		assert.ok(result.includes('com.example'));
		assert.ok(result.includes('my-service'));
		assert.ok(result.includes('org.springframework'));
		assert.ok(result.includes('spring-core'));
	});

	test('handles no matches', () => {
		const result = GlossaryGenerator.parsePomXml('<project></project>');
		assert.deepStrictEqual(result, []);
	});
});

suite('GlossaryGenerator.parsePyprojectToml', () => {
	test('extracts project name and dependency names', () => {
		const toml = `
[project]
name = "my-package"
dependencies = [
    "requests>=2.28.0",
    "click",
    "pydantic~=1.10",
]`;
		const result = GlossaryGenerator.parsePyprojectToml(toml);
		assert.ok(result.includes('my-package'));
		assert.ok(result.includes('requests'));
		assert.ok(result.includes('click'));
		assert.ok(result.includes('pydantic'));
	});

	test('handles no matches', () => {
		const result = GlossaryGenerator.parsePyprojectToml('[tool.ruff]\nline-length = 88');
		assert.deepStrictEqual(result, []);
	});
});

suite('GlossaryGenerator.parseSymbols', () => {
	test('extracts TypeScript classes, interfaces, enums, types, functions', () => {
		const ts = `
export class Pipeline {}
interface StageContext {}
enum Status { Active, Inactive }
export type TemplateConfig = { name: string };
function processAudio() {}
export function filterTerms() {}
`;
		const result = GlossaryGenerator.parseSymbols(ts, 'ts');
		assert.ok(result.includes('Pipeline'));
		assert.ok(result.includes('StageContext'));
		assert.ok(result.includes('Status'));
		assert.ok(result.includes('TemplateConfig'));
		assert.ok(result.includes('processAudio'));
		assert.ok(result.includes('filterTerms'));
	});

	test('extracts Java classes, interfaces, enums', () => {
		const java = `
public class UserService {}
private class InternalHelper {}
protected interface Repository {}
public enum Role { ADMIN, USER }
class DefaultService {}
`;
		const result = GlossaryGenerator.parseSymbols(java, 'java');
		assert.ok(result.includes('UserService'));
		assert.ok(result.includes('InternalHelper'));
		assert.ok(result.includes('Repository'));
		assert.ok(result.includes('Role'));
		assert.ok(result.includes('DefaultService'));
	});

	test('extracts Python classes and functions, skips underscore-prefixed names', () => {
		const py = `
class GlossaryGenerator:
    pass

def generate_terms():
    pass

def _private_helper():
    pass

def __init__():
    pass
`;
		const result = GlossaryGenerator.parseSymbols(py, 'py');
		assert.ok(result.includes('GlossaryGenerator'));
		assert.ok(result.includes('generate_terms'));
		assert.ok(!result.includes('_private_helper'));
		assert.ok(!result.includes('__init__'));
	});

	test('does not match class/interface/enum as substrings in Java', () => {
		const java = `
// This is a subclass reference
String reclassify = "test";
`;
		const result = GlossaryGenerator.parseSymbols(java, 'java');
		assert.deepStrictEqual(result, []);
	});

	test('returns empty array for unknown language', () => {
		const result = GlossaryGenerator.parseSymbols('some content', 'ruby');
		assert.deepStrictEqual(result, []);
	});
});

suite('GlossaryGenerator.parseDocs', () => {
	test('extracts markdown headings h1-h3', () => {
		const md = `# Project Overview
## Architecture
### Components
Some text here.
`;
		const result = GlossaryGenerator.parseDocs(md);
		assert.ok(result.includes('Project Overview'));
		assert.ok(result.includes('Architecture'));
		assert.ok(result.includes('Components'));
	});

	test('extracts bold terms', () => {
		const md = `This is about **Verba** and **Whisper API** integration.`;
		const result = GlossaryGenerator.parseDocs(md);
		assert.ok(result.includes('Verba'));
		assert.ok(result.includes('Whisper API'));
	});

	test('ignores deep headings h4+', () => {
		const md = `# Top Level
#### Deep Heading
##### Even Deeper
`;
		const result = GlossaryGenerator.parseDocs(md);
		assert.ok(result.includes('Top Level'));
		assert.ok(!result.includes('Deep Heading'));
		assert.ok(!result.includes('Even Deeper'));
	});

	test('strips trailing colons from headings', () => {
		const md = `## API Keys:\n## Architecture\n### Setup:\n`;
		const result = GlossaryGenerator.parseDocs(md);
		assert.ok(result.includes('API Keys'));
		assert.ok(result.includes('Architecture'));
		assert.ok(result.includes('Setup'));
		assert.ok(!result.some(t => t.endsWith(':')));
	});

	test('strips trailing colons from bold terms', () => {
		const md = `This is about **Language:** and **Verba** integration.`;
		const result = GlossaryGenerator.parseDocs(md);
		assert.ok(result.includes('Language'));
		assert.ok(result.includes('Verba'));
		assert.ok(!result.some(t => t.endsWith(':')));
	});

	test('returns empty for content without headings or bold', () => {
		const result = GlossaryGenerator.parseDocs('Just plain text without any special formatting.');
		assert.deepStrictEqual(result, []);
	});
});
