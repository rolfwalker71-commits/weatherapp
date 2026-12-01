import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FCM_SCOPE, accessToken, buildJwt, fcmConfig, fcmMessage, isDeadFcmToken, sendFcm } from '../src/fcm.js';
import { noticePayload } from '../src/send.js';
import { evaluateNotifications } from '../src/weather.js';
import { prefsAll, sampleWeather, severeAlert } from './fixtures.mjs';

/** Service account file with a throwaway RSA key, like the one Firebase hands out. */
function serviceAccount(extra = {}) {
	const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-sa-'));
	const file = path.join(dir, 'service-account.json');
	fs.writeFileSync(
		file,
		JSON.stringify({
			type: 'service_account',
			project_id: 'multiple-c08d8',
			client_email: 'push@multiple-c08d8.iam.gserviceaccount.com',
			private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
			token_uri: 'https://oauth2.googleapis.com/token',
			...extra
		})
	);
	return { file, publicKey };
}

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** fetch stand-in: answers the token endpoint and then FCM with the queued responses. */
function fakeFetch(responses) {
	const calls = [];
	const impl = async (url, init) => {
		calls.push({ url: String(url), init });
		if (String(url).includes('oauth2')) {
			return new Response(JSON.stringify({ access_token: `at-${calls.length}`, expires_in: 3600 }), { status: 200 });
		}
		const next = responses.shift() ?? { status: 200, body: { name: 'projects/x/messages/1' } };
		if (next instanceof Error) throw next;
		return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
	};
	return { impl, calls };
}

test('fcmConfig is off without FCM_SERVICE_ACCOUNT and rejects incomplete files', () => {
	assert.equal(fcmConfig({}), null);
	assert.throws(() => fcmConfig({ FCM_SERVICE_ACCOUNT: '/nicht/da.json' }), /fehlt/);
	const { file } = serviceAccount({ client_email: '' });
	assert.throws(() => fcmConfig({ FCM_SERVICE_ACCOUNT: file }), /unvollständig/);
	const config = fcmConfig({ FCM_SERVICE_ACCOUNT: serviceAccount().file });
	assert.equal(config.projectId, 'multiple-c08d8');
	assert.equal(config.endpoint, 'https://fcm.googleapis.com');
});

test('JWT is RS256, carries the FCM scope and verifies with the public key', () => {
	const { file, publicKey } = serviceAccount();
	const config = fcmConfig({ FCM_SERVICE_ACCOUNT: file });
	const now = Date.UTC(2026, 11, 1, 8, 0, 0);
	const [header, claims, signature] = buildJwt(config, now).split('.');
	assert.deepEqual(decode(header), { alg: 'RS256', typ: 'JWT' });
	assert.deepEqual(decode(claims), {
		iss: 'push@multiple-c08d8.iam.gserviceaccount.com',
		scope: FCM_SCOPE,
		aud: 'https://oauth2.googleapis.com/token',
		iat: now / 1000,
		exp: now / 1000 + 3600
	});
	assert.ok(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')));
});

test('access token is fetched once and cached until shortly before expiry', async () => {
	const config = fcmConfig({ FCM_SERVICE_ACCOUNT: serviceAccount().file });
	const { impl, calls } = fakeFetch([]);
	const now = Date.now();
	assert.equal(await accessToken(config, impl, now), 'at-1');
	assert.equal(await accessToken(config, impl, now + 50 * 60 * 1000), 'at-1');
	assert.equal(calls.length, 1);
	const body = new URLSearchParams(calls[0].init.body);
	assert.equal(body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
	assert.equal(body.get('assertion').split('.').length, 3);
	// 56 minutes later the token has less than five minutes left: renew.
	assert.equal(await accessToken(config, impl, now + 56 * 60 * 1000), 'at-2');
});

test('message is data only with priority, ttl and collapse key from the notice', () => {
	const notices = evaluateNotifications(sampleWeather({ frost: true }), prefsAll, [severeAlert]);
	const rain = noticePayload(notices.find((notice) => notice.category === 'rainSoon'));
	const brief = noticePayload(notices.find((notice) => notice.category === 'dailyBrief'));

	const message = fcmMessage('tok', rain).message;
	assert.equal(message.token, 'tok');
	assert.equal(message.notification, undefined);
	assert.deepEqual(message.android, { priority: 'HIGH', ttl: '2700s', collapse_key: 'rainSoon' });
	assert.deepEqual(Object.keys(message.data), ['payload']);
	const payload = JSON.parse(message.data.payload);
	assert.deepEqual(payload, JSON.parse(JSON.stringify(rain)));
	assert.equal(payload.ios.wx.noun, 'Regen');

	assert.equal(fcmMessage('tok', brief).message.android.priority, 'NORMAL');
	// FCM data messages are limited to 4 KB.
	for (const notice of notices) {
		assert.ok(Buffer.byteLength(JSON.stringify(fcmMessage('tok', noticePayload(notice)).message.data)) < 4000, notice.category);
	}
	// Manual sends from /v1/send have no category or ttl.
	assert.deepEqual(fcmMessage('tok', { title: 'T', body: 'B', url: '/' }).message.android, { priority: 'NORMAL', ttl: '3600s' });
});

test('sendFcm posts to the project endpoint with the bearer token', async () => {
	const config = fcmConfig({ FCM_SERVICE_ACCOUNT: serviceAccount().file });
	const { impl, calls } = fakeFetch([{ status: 200 }]);
	const result = await sendFcm(config, 'tok', { title: 'T', body: 'B', category: 'test', ttl: 600 }, impl);
	assert.equal(result.ok, true);
	const send = calls[1];
	assert.equal(send.url, 'https://fcm.googleapis.com/v1/projects/multiple-c08d8/messages:send');
	assert.equal(send.init.headers.authorization, 'Bearer at-1');
	assert.equal(JSON.parse(send.init.body).message.token, 'tok');
});

test('sendFcm reports dead tokens, other errors, network failures and renews a rejected access token', async () => {
	const config = fcmConfig({ FCM_SERVICE_ACCOUNT: serviceAccount().file });
	const fcmError = (code, status, message, errorCode) => ({
		status: code,
		body: {
			error: {
				code,
				message,
				status,
				details: errorCode ? [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }] : []
			}
		}
	});
	const { impl, calls } = fakeFetch([
		fcmError(404, 'NOT_FOUND', 'Requested entity was not found.', 'UNREGISTERED'),
		fcmError(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token', 'INVALID_ARGUMENT'),
		fcmError(400, 'INVALID_ARGUMENT', 'Invalid value at message.android.ttl', 'INVALID_ARGUMENT'),
		fcmError(503, 'UNAVAILABLE', 'The service is currently unavailable.', 'UNAVAILABLE'),
		new Error('fetch failed'),
		fcmError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.'),
		{ status: 200 }
	]);
	const send = () => sendFcm(config, 'tok', { title: 'T', body: 'B' }, impl);

	const unregistered = await send();
	assert.deepEqual([unregistered.ok, unregistered.status, unregistered.reason], [false, 404, 'UNREGISTERED']);
	assert.equal(isDeadFcmToken(unregistered), true);

	const invalidToken = await send();
	assert.equal(invalidToken.reason, 'INVALID_ARGUMENT');
	assert.equal(isDeadFcmToken(invalidToken), true);

	const invalidMessage = await send();
	assert.equal(isDeadFcmToken(invalidMessage), false, 'a bad message must not delete the device');

	const unavailable = await send();
	assert.deepEqual([unavailable.status, unavailable.reason, isDeadFcmToken(unavailable)], [503, 'UNAVAILABLE', false]);

	const offline = await send();
	assert.deepEqual([offline.ok, offline.status, offline.reason], [false, 0, 'fetch failed']);

	// 401: one fresh access token, then the retry goes through.
	const renewed = await send();
	assert.equal(renewed.ok, true);
	const tokenCalls = calls.filter((call) => call.url.includes('oauth2'));
	assert.equal(tokenCalls.length, 2);
	assert.equal(calls.at(-1).init.headers.authorization, `Bearer at-${calls.length - 1}`);
});

test('sendFcm fails cleanly when Google refuses the service account', async () => {
	const config = fcmConfig({ FCM_SERVICE_ACCOUNT: serviceAccount().file });
	const impl = async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }), { status: 400 });
	const result = await sendFcm(config, 'tok', { title: 'T', body: 'B' }, impl);
	assert.equal(result.ok, false);
	assert.equal(result.status, 0);
	assert.match(result.reason, /Google-Anmeldung fehlgeschlagen: 400 Invalid JWT Signature/);
	assert.equal(isDeadFcmToken(result), false);
});
