export type TermRef = { type: 'node' | 'triple'; id: string };

export function parseTripleInput(body: unknown): [TermRef, TermRef, TermRef] {
	if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid_input');
	const input = body as Record<string, unknown>;
	return ['subject', 'predicate', 'object'].map((position) => {
		const id = input[`${position}_id`];
		const type = input[`${position}_type`] ?? 'node';
		if (typeof id !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(id))
			throw new Error('invalid_term_id');
		if (type !== 'node' && type !== 'triple') throw new Error('invalid_term_type');
		return { type, id: id.toLowerCase() };
	}) as [TermRef, TermRef, TermRef];
}
