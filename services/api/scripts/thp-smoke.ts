/** Smoke test for the THP Core HTTP contract, running only against a fresh local fixture. */
import assert from 'node:assert/strict';

if (process.env.THP_E1_ALLOW_WRITES !== 'ephemeral-fixture') {
	throw new Error('THP_E1_ALLOW_WRITES=ephemeral-fixture is required; never run against live data');
}

const base = new URL(process.env.THP_E1_URL ?? 'http://127.0.0.1:3000');
if (
	base.protocol !== 'http:' ||
	base.hostname !== '127.0.0.1' ||
	base.username ||
	base.password ||
	base.pathname !== '/' ||
	base.search ||
	base.hash
) throw new Error('A bare loopback fixture URL is required');

const key = (await Bun.stdin.text()).trim();
if (!/^ik_[a-f0-9]{48}$/.test(key)) throw new Error('Missing or malformed fixture API key');
const wrongKey = 'ik_' + '0'.repeat(48);
const suffix = crypto.randomUUID();

type Term = { type: 'node' | 'triple'; id: string };

async function request(path: string, method: string, status: number, body?: unknown, token = key) {
	const res = await fetch(new URL(path, base), {
		method,
		headers: {
			'content-type': 'application/json',
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
		redirect: 'error',
		signal: AbortSignal.timeout(5000),
	});
	assert.equal(res.status, status, `${method} ${path.split('/').slice(0, 3).join('/')} status`);
	return res.json();
}

async function atom(input: Record<string, string>, status = 201): Promise<Term> {
	const reply = await request('/api/atoms', 'POST', status, { input: JSON.stringify(input) });
	assert.match(reply.data.id, /^0x[0-9a-f]{64}$/);
	return { type: 'node', id: reply.data.id };
}

async function triple(subject: Term, predicate: Term, object: Term, status = 201): Promise<Term> {
	const reply = await request('/api/triples', 'POST', status, {
		subject_id: subject.id,
		subject_type: subject.type,
		predicate_id: predicate.id,
		predicate_type: predicate.type,
		object_id: object.id,
		object_type: object.type,
	});
	assert.match(reply.data.id, /^0x[0-9a-f]{64}$/);
	return { type: 'triple', id: reply.data.id };
}

assert.deepEqual(await request('/health', 'GET', 200, undefined, ''), { status: 'ok' });
for (const path of ['/api/atoms', '/api/triples', '/api/capabilities']) {
	await request(path, 'GET', 401, undefined, '');
	await request(path, 'GET', 401, undefined, wrongKey);
}
await request('/api/atoms', 'POST', 401, { input: 'anonymous fixture' }, '');
await request('/api/atoms', 'POST', 401, { input: 'invalid-key fixture' }, wrongKey);
const capabilities = await request('/api/capabilities', 'GET', 200);
assert.deepEqual(capabilities.data, { authMode: 'gated', nestedTriples: true, erasure: true });

const identity = { '@type': 'Person', identifier: suffix };
const person = await atom(identity);
const reviewer = await atom({ '@type': 'Person', identifier: crypto.randomUUID() });
const relation = await atom({ '@type': 'DefinedTerm', name: `thp-e1:relation:${suffix}` });
const moduleConcept = await atom({ '@type': 'Course', name: `thp-e1:module:${suffix}` });
const partial = await triple(person, relation, moduleConcept);
const independent = await triple(reviewer, relation, moduleConcept);

// Replay a partly published fixture and repeat the complete publication.
assert.deepEqual(await atom(identity, 200), person);
assert.deepEqual(await triple(person, relation, moduleConcept, 200), partial);
const nested = await triple(partial, relation, reviewer);
for (let run = 0; run < 2; run += 1) {
	assert.deepEqual(await atom(identity, 200), person);
	assert.deepEqual(await triple(person, relation, moduleConcept, 200), partial);
	assert.deepEqual(await triple(partial, relation, reviewer, 200), nested);
}
const read = await request(`/api/triples/${nested.id}`, 'GET', 200);
assert.equal(read.data.subjectType, 'triple');
assert.equal(read.data.subjectId, partial.id);
const withdrawn = await request(`/api/atoms/${person.id}`, 'DELETE', 200);
assert.equal(withdrawn.data.triples, 2);
await request(`/api/atoms/${person.id}`, 'GET', 404);
await request(`/api/triples/${partial.id}`, 'GET', 404);
await request(`/api/triples/${nested.id}`, 'GET', 404);
await request(`/api/triples/${independent.id}`, 'GET', 200);
await request(`/api/atoms/${reviewer.id}`, 'GET', 200);

console.log('PASS HTTP: santé, refus sans clé et clé invalide, gated, preuve imbriquée, deux reprises idempotentes, effacement et preuve indépendante conservée.');
