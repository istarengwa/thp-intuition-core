import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, apiKeys, createKgConnection, triples } from '@0xintuition/database-kg';
import {
	ensureNode,
	ensureTripleWithCreation,
	nodeRef,
	tripleRef,
} from '@0xintuition/database-kg/actions';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app';
import { sha256Hex } from '../src/auth';

const url = process.env.CORE_TEST_DATABASE_URL;
(url ? describe : describe.skip)('private Atlas', () => {
	let service: ReturnType<typeof createApp>;
	let connection: ReturnType<typeof createKgConnection>;
	const key = `ik_test_${crypto.randomUUID()}`;
	const account = `test:${crypto.randomUUID()}`;
	const keyId = crypto.randomUUID();
	const environment = 'test';
	const uid = crypto.randomUUID();
	const member = { uid, projects: ['a'.repeat(64)], cohort: 22, proofs: [] };
	const person = JSON.stringify({ '@type': 'Person', identifier: uid });
	beforeAll(async () => {
		if (!url || !new URL(url).pathname.endsWith('_test')) throw new Error('test database required');
		connection = createKgConnection({ connectionString: url });
		await connection.db.insert(accounts).values({ id: account });
		await connection.db.insert(apiKeys).values({
			id: keyId,
			accountId: account,
			keyHash: await sha256Hex(key),
			name: 'atlas test',
			canWrite: false,
		});
		service = createApp({
			port: 0,
			databaseKgUrl: url,
			allowedOrigins: [],
			authMode: 'gated',
			rateLimitRpm: 0,
			trustProxy: false,
			atomSemanticReadsEnabled: false,
			atlasKeyId: keyId,
			atlasEnvironment: environment,
		});
	});
	afterAll(async () => {
		await service?.close();
		await connection?.close();
	});
	function request(path: string, body: object = {}) {
		return service.app.request(`/api/${path}`, {
			method: 'POST',
			headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
			body: JSON.stringify({ environment, ...body }),
		});
	}
	async function atom(data: string) {
		return nodeRef(
			await ensureNode(connection.db, {
				rawType: 'json',
				classificationType: 'Unknown',
				data,
				createdBy: account,
			})
		);
	}
	test('denies generic access, environment changes and creation of a Person', async () => {
		expect((await request('atoms', { input: person })).status).toBe(403);
		expect((await request('atlas/setup', { environment: 'production' })).status).toBe(403);
		expect((await request('atlas/sync', { member: { ...member, publish: true } })).status).toBe(
			422
		);
	});
	test('stable root, checked nested terms, reversible opt-in without credential loss', async () => {
		const setup = async () => await (await request('atlas/setup')).json();
		expect(await setup()).toEqual(await setup());
		const subject = await atom(person);
		const term = JSON.stringify({ '@type': 'Thing', identifier: 'thp:test' });
		const target = await atom(term);
		const inner = await ensureTripleWithCreation(connection.db, {
			subject,
			predicate: target,
			object: target,
			createdBy: account,
		});
		const outer = await ensureTripleWithCreation(connection.db, {
			subject: tripleRef(inner.tripleId),
			predicate: target,
			object: target,
			createdBy: account,
		});
		const proofs = [{ id: outer.tripleId, tree: [[person, term, term], term, term] }];
		const project = async () =>
			(await (await request('atlas/projection', { members: [{ ...member, proofs }] })).json()).data
				.results[0];
		const sync = async (publish: boolean) =>
			expect((await request('atlas/sync', { member: { ...member, publish } })).status).toBe(200);
		expect((await project()).listed).toBeFalse();
		await sync(true);
		await sync(true);
		expect(await project()).toEqual({ listed: true, proofs: [outer.tripleId] });
		await sync(false);
		expect(await project()).toEqual({ listed: false, proofs: [] });
		await sync(true);
		expect((await project()).proofs).toEqual([outer.tripleId]);
		await connection.db
			.update(triples)
			.set({ visibility: 'unlisted' })
			.where(eq(triples.id, inner.tripleId));
		expect((await project()).proofs).toEqual([]);
	});
});
