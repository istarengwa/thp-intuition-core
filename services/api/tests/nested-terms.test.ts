import { expect, test } from 'bun:test';
import { parseTripleInput } from '../src/term-input';

const id = `0x${'ab'.repeat(32)}`;

test('nested triples preserve explicit term types and existing clients default to atoms', () => {
	expect(
		parseTripleInput({ subject_id: id, subject_type: 'triple', predicate_id: id, object_id: id })
	).toEqual([
		{ type: 'triple', id },
		{ type: 'node', id },
		{ type: 'node', id },
	]);
});

test('malformed bodies, term ids and unsupported reference types are rejected', () => {
	for (const body of [
		null,
		[],
		42,
		{ subject_id: 'text' },
		{ subject_id: id, predicate_id: id, object_id: id, object_type: 'account' },
	]) {
		expect(() => parseTripleInput(body)).toThrow();
	}
});
