import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, apiKeys, createKgConnection, nodes } from '@0xintuition/database-kg';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app';
import { sha256Hex } from '../src/auth';

const url = process.env.CORE_TEST_DATABASE_URL;

(url ? describe : describe.skip)('private graph on isolated PostgreSQL', () => {
	let service: ReturnType<typeof createApp>;
	let connection: ReturnType<typeof createKgConnection>;
	const keyA = `ik_test_${crypto.randomUUID()}`;
	const keyB = `ik_test_${crypto.randomUUID()}`;

	beforeAll(async () => {
		if (!url || !new URL(url).pathname.endsWith('_test'))
			throw new Error('an isolated _test database is required');
		connection = createKgConnection({ connectionString: url });
		for (const key of [keyA, keyB]) {
			const account = `test:${crypto.randomUUID()}`;
			await connection.db.insert(accounts).values({ id: account });
			await connection.db.insert(apiKeys).values({
				id: crypto.randomUUID(),
				accountId: account,
				keyHash: await sha256Hex(key),
				name: 'integration test',
				canWrite: true,
			});
		}
		service = createApp({
			port: 0,
			databaseKgUrl: url,
			allowedOrigins: [],
			authMode: 'gated',
			rateLimitRpm: 0,
			trustProxy: false,
			atomSemanticReadsEnabled: false,
		});
	});
	afterAll(async () => {
		await service?.close();
		await connection?.close();
	});

	function request(path: string, method = 'GET', body?: unknown, key = keyA) {
		return service.app.request(path, {
			method,
			headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}
	async function atom(label: string) {
		const response = await request('/api/atoms', 'POST', {
			input: `${label}:${crypto.randomUUID()}`,
		});
		expect(response.status).toBe(201);
		return (await response.json()).data.id as string;
	}
	async function triple(
		subject: string,
		predicate: string,
		object: string,
		subjectType = 'node',
		key = keyA
	) {
		const response = await request(
			'/api/triples',
			'POST',
			{
				subject_id: subject,
				subject_type: subjectType,
				predicate_id: predicate,
				object_id: object,
			},
			key
		);
		expect(response.status).toBe(201);
		return (await response.json()).data.id as string;
	}

	test('all graph reads are private and capabilities describe the running service', async () => {
		expect((await service.app.request('/api/atoms')).status).toBe(401);
		const response = await request('/api/capabilities');
		expect((await response.json()).data).toEqual({
			authMode: 'gated',
			nestedTriples: true,
			erasure: true,
		});
	});

	test('nested relationships retain their type and idempotent term id', async () => {
		const subject = await atom('person'),
			predicate = await atom('relation'),
			object = await atom('module');
		const base = await triple(subject, predicate, object);
		const nested = await triple(base, predicate, object, 'triple');
		const read = await request(`/api/triples/${nested}`);
		expect((await read.json()).data.subjectType).toBe('triple');
		const duplicate = await request('/api/triples', 'POST', {
			subject_id: base,
			subject_type: 'triple',
			predicate_id: predicate,
			object_id: object,
		});
		expect(duplicate.status).toBe(200);
		expect((await duplicate.json()).data.id).toBe(nested);
	});

	test('missing terms and malformed request bodies fail without creating relationships', async () => {
		const id = `0x${'ff'.repeat(32)}`;
		expect(
			(await request('/api/triples', 'POST', { subject_id: id, predicate_id: id, object_id: id }))
				.status
		).toBe(422);
		expect((await request('/api/triples', 'POST', null)).status).toBe(400);
		expect((await request('/api/atoms', 'POST', null)).status).toBe(400);
	});

	test('erasing a person removes direct and nested triples while preserving shared concepts', async () => {
		const person = await atom('person'),
			relation = await atom('relation'),
			module = await atom('module');
		const first = await triple(person, relation, module);
		const nested = await triple(first, relation, module, 'triple');
		const response = await request(`/api/atoms/${person}`, 'DELETE');
		expect(response.status).toBe(200);
		expect((await response.json()).data.triples).toBe(2);
		for (const id of [first, nested])
			expect((await request(`/api/triples/${id}`)).status).toBe(404);
		expect((await request(`/api/atoms/${person}`)).status).toBe(404);
		expect((await request(`/api/atoms/${module}`)).status).toBe(200);
	});

	test('foreign ownership blocks the whole recursive erasure without partial deletion', async () => {
		const person = await atom('owner A'),
			relation = await atom('relation'),
			module = await atom('module');
		const foreign = await triple(person, relation, module, 'node', keyB);
		expect((await request(`/api/atoms/${person}`, 'DELETE')).status).toBe(409);
		expect((await request(`/api/atoms/${person}`)).status).toBe(200);
		expect((await request(`/api/triples/${foreign}`)).status).toBe(200);
		expect((await request(`/api/atoms/${person}`, 'DELETE', undefined, keyB)).status).toBe(409);
	});

	test('onchain terms cannot be erased through the offchain mutation API', async () => {
		const id = await atom('indexed');
		await connection.db.update(nodes).set({ isOnchain: true }).where(eq(nodes.id, id));
		expect((await request(`/api/atoms/${id}`, 'DELETE')).status).toBe(409);
	});
});
