import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listFcmRecipients, openDb, upsertFcmDevice, upsertPreferences } from '../src/db.js';
import { prefsAll } from './fixtures.mjs';

/**
 * Starts the real server against a temp database and a local stand-in for Google (token endpoint and FCM),
 * so registration → test push → delivery bookkeeping → dead-token cleanup runs offline.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'push-fcm-'));
const token = `fcm-${'Ab3_:x-'.repeat(20)}`;
const google = { messages: [], queue: [] };
let googleServer;
let server;
let base;

async function freePort() {
	return new Promise((resolve) => {
		const probe = net.createServer().listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});
}

before(async () => {
	const googlePort = await freePort();
	googleServer = http
		.createServer((req, res) => {
			let body = '';
			req.on('data', (chunk) => (body += chunk));
			req.on('end', () => {
				res.setHeader('content-type', 'application/json');
				if (req.url === '/token') {
					res.end(JSON.stringify({ access_token: 'test-access', expires_in: 3600 }));
					return;
				}
				google.messages.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) });
				const next = google.queue.shift() ?? { status: 200, body: { name: 'projects/multiple-c08d8/messages/1' } };
				res.statusCode = next.status;
				res.end(JSON.stringify(next.body));
			});
		})
		.listen(googlePort, '127.0.0.1');

	const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	const account = path.join(sandbox, 'service-account.json');
	fs.writeFileSync(
		account,
		JSON.stringify({
			project_id: 'multiple-c08d8',
			client_email: 'push@multiple-c08d8.iam.gserviceaccount.com',
			private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
			token_uri: `http://127.0.0.1:${googlePort}/token`
		})
	);

	const port = await freePort();
	base = `http://127.0.0.1:${port}`;
	server = spawn(process.execPath, [path.join(here, '..', 'src', 'index.js')], {
		env: {
			...process.env,
			PORT: String(port),
			HOST: '127.0.0.1',
			SQLITE_PATH: path.join(sandbox, 'push.db'),
			FCM_SERVICE_ACCOUNT: account,
			FCM_ENDPOINT: `http://127.0.0.1:${googlePort}`,
			APNS_KEY_ID: '',
			APNS_TRANSPORT: '',
			PUSH_POLL_MS: '3600000',
			LIVE_ACTIVITY_POLL_MS: '3600000'
		},
		stdio: ['ignore', 'pipe', 'inherit']
	});
	await new Promise((resolve, reject) => {
		server.stdout.on('data', (chunk) => String(chunk).includes('weather push api on') && resolve());
		server.on('exit', (code) => reject(new Error(`server exited ${code}`)));
		setTimeout(() => reject(new Error('server did not start')), 15000);
	});
});

after(() => {
	server?.kill();
	googleServer?.close();
});

const call = async (method, route, body) => {
	const response = await fetch(base + route, {
		method,
		headers: { 'content-type': 'application/json' },
		body: body ? JSON.stringify(body) : undefined
	});
	return { status: response.status, body: await response.json() };
};

test('status reports hasFcm', async () => {
	const { body } = await call('GET', '/v1/status');
	assert.equal(body.hasFcm, true);
	assert.equal(body.hasApns, false);
});

test('registration validates, stores prefs and place, and can be removed', async () => {
	assert.equal((await call('POST', '/v1/fcm-devices', { token: 'kurz', clientId: 'a1' })).status, 400);
	assert.equal((await call('POST', '/v1/fcm-devices', { token })).status, 400);
	const other = `other-${token}`;
	const saved = await call('POST', '/v1/fcm-devices', {
		token: other,
		clientId: 'a2',
		appId: 'ch.rolfwalker.wetter',
		preferences: { rainSoon: true, warnings: true },
		place: { latitude: 47.37, longitude: 8.54, name: 'Zürich', timezone: 'Europe/Zurich' }
	});
	assert.deepEqual(saved.body, { ok: true, hasFcm: true });
	const status = (await call('POST', '/v1/fcm-devices/status', { token: other, clientId: 'a2' })).body;
	assert.equal(status.registered, true);
	assert.equal(status.placeName, 'Zürich');
	assert.equal(status.failures, 0);
	assert.equal(status.lastSuccessAt, null);

	assert.equal((await call('DELETE', '/v1/fcm-devices', { clientId: 'a2' })).status, 400);
	assert.deepEqual((await call('DELETE', '/v1/fcm-devices', { token: other, clientId: 'wrong' })).body, { ok: true });
	assert.equal((await call('POST', '/v1/fcm-devices/status', { token: other, clientId: 'a2' })).body.registered, true, 'other client cannot remove it');
	await call('DELETE', '/v1/fcm-devices', { token: other, clientId: 'a2' });
	assert.deepEqual((await call('POST', '/v1/fcm-devices/status', { token: other, clientId: 'a2' })).body, { registered: false });
});

test('test push goes to FCM as a data message and is recorded', async () => {
	assert.deepEqual((await call('POST', '/v1/fcm-devices/status', { token, clientId: 'a1' })).body, { registered: false });
	assert.equal((await call('POST', '/v1/fcm-devices/test', { token, clientId: 'a1' })).status, 404);
	assert.equal((await call('POST', '/v1/fcm-devices', { token, clientId: 'a1', appId: 'ch.rolfwalker.wetter' })).status, 200);
	assert.equal((await call('POST', '/v1/fcm-devices/test', { token, clientId: 'other' })).status, 404);

	const sent = await call('POST', '/v1/fcm-devices/test', { token, clientId: 'a1' });
	assert.deepEqual(sent.body, { ok: true });
	assert.equal(google.messages.length, 1);
	const { url, authorization, body } = google.messages[0];
	assert.equal(url, '/v1/projects/multiple-c08d8/messages:send');
	assert.equal(authorization, 'Bearer test-access');
	assert.equal(body.message.token, token);
	assert.equal(body.message.notification, undefined);
	assert.deepEqual(body.message.android, { priority: 'NORMAL', ttl: '600s', collapse_key: 'test' });
	const payload = JSON.parse(body.message.data.payload);
	assert.equal(payload.title, '✅ Mitteilungen aktiv');
	assert.equal(payload.url, '/#einstellungen');
	assert.equal(payload.category, 'test');

	const again = await call('POST', '/v1/fcm-devices/test', { token, clientId: 'a1' });
	assert.equal(again.status, 429);

	const status = (await call('POST', '/v1/fcm-devices/status', { token, clientId: 'a1' })).body;
	assert.equal(status.registered, true);
	assert.match(status.lastSuccessAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
	assert.equal(status.lastError, null);
});

test('a temporary FCM error is logged, an unregistered token is deleted', async () => {
	const flaky = `flaky-${token}`;
	await call('POST', '/v1/fcm-devices', { token: flaky, clientId: 'a3' });
	google.queue.push({ status: 503, body: { error: { code: 503, status: 'UNAVAILABLE', message: 'try later', details: [{ errorCode: 'UNAVAILABLE' }] } } });
	const failed = await call('POST', '/v1/fcm-devices/test', { token: flaky, clientId: 'a3' });
	assert.equal(failed.status, 502);
	assert.match(failed.body.error, /UNAVAILABLE/);
	const status = (await call('POST', '/v1/fcm-devices/status', { token: flaky, clientId: 'a3' })).body;
	assert.equal(status.registered, true);
	assert.equal(status.failures, 1);
	assert.equal(status.lastError, '503 UNAVAILABLE');
	assert.match(status.lastErrorAt, /Z$/);

	const gone = `gone-${token}`;
	await call('POST', '/v1/fcm-devices', { token: gone, clientId: 'a4' });
	google.queue.push({ status: 404, body: { error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.', details: [{ errorCode: 'UNREGISTERED' }] } } });
	assert.equal((await call('POST', '/v1/fcm-devices/test', { token: gone, clientId: 'a4' })).status, 502);
	assert.deepEqual((await call('POST', '/v1/fcm-devices/status', { token: gone, clientId: 'a4' })).body, { registered: false });
});

test('worker recipients include Android devices with their preferences', () => {
	const db = openDb(path.join(sandbox, 'worker.db'));
	upsertPreferences(db, { ...prefsAll, pollen: 1 });
	upsertFcmDevice(db, { token: 'android-1', client_id: 'c1', app_id: 'ch.rolfwalker.wetter' });
	upsertFcmDevice(db, { token: 'android-2', client_id: 'no-prefs', app_id: null });
	const rows = listFcmRecipients(db);
	const withPrefs = rows.find((row) => row.token === 'android-1');
	assert.equal(withPrefs.kind, 'fcm');
	assert.equal(withPrefs.rain_soon, 1);
	assert.equal(withPrefs.pollen, 1);
	assert.equal(withPrefs.place_name, 'Zürich');
	const bare = rows.find((row) => row.token === 'android-2');
	assert.equal(bare.rain_soon, 0);
	assert.equal(bare.latitude, null);
	db.close();
});
