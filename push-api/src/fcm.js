import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * Firebase Cloud Messaging (HTTP v1) for the native Android app.
 *
 * Configuration: FCM_SERVICE_ACCOUNT = path to the service account JSON of the Firebase project
 * (Projekteinstellungen → Dienstkonten → «Neuen privaten Schlüssel generieren»). Without it FCM is off.
 * The OAuth2 access token comes from a self-signed JWT (RS256, node:crypto); no Google SDK needed.
 */

export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_ENDPOINT = 'https://fcm.googleapis.com';
/** Renew the access token this long before Google lets it expire. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10_000;

/** Service account settings from the environment; null when FCM_SERVICE_ACCOUNT is not set. Throws on a broken file. */
export function fcmConfig(env = process.env) {
	const file = env.FCM_SERVICE_ACCOUNT;
	if (!file) return null;
	if (!fs.existsSync(file)) throw new Error(`Dienstkonto-Datei fehlt: ${file}`);
	const account = JSON.parse(fs.readFileSync(file, 'utf8'));
	if (!account.project_id || !account.client_email || !account.private_key) {
		throw new Error('Dienstkonto-Datei unvollständig (project_id, client_email, private_key)');
	}
	return {
		transport: 'fcm',
		projectId: account.project_id,
		clientEmail: account.client_email,
		tokenUri: account.token_uri || DEFAULT_TOKEN_URI,
		// Only for tests against a local stand-in; production always talks to Google.
		endpoint: (env.FCM_ENDPOINT || DEFAULT_ENDPOINT).replace(/\/+$/, ''),
		key: crypto.createPrivateKey(String(account.private_key).replace(/\\n/g, '\n'))
	};
}

/** Signed JWT assertion for Google's token endpoint (valid one hour). */
export function buildJwt(config, now = Date.now()) {
	const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
	const iat = Math.floor(now / 1000);
	const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
		iss: config.clientEmail,
		scope: FCM_SCOPE,
		aud: config.tokenUri,
		iat,
		exp: iat + 3600
	})}`;
	const signature = crypto.sign('sha256', Buffer.from(unsigned), config.key).toString('base64url');
	return `${unsigned}.${signature}`;
}

const tokenCache = new WeakMap();

/** Forget the cached access token (after a 401, and in tests). */
export function resetFcmToken(config) {
	tokenCache.delete(config);
}

/** OAuth2 access token, cached per config until shortly before it expires. */
export async function accessToken(config, fetchImpl = fetch, now = Date.now()) {
	const cached = tokenCache.get(config);
	if (cached && now < cached.expiresAt - TOKEN_MARGIN_MS) return cached.value;
	const response = await fetchImpl(config.tokenUri, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
			assertion: buildJwt(config, now)
		}).toString(),
		signal: AbortSignal.timeout(TIMEOUT_MS)
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok || !data.access_token) {
		throw new Error(`Google-Anmeldung fehlgeschlagen: ${response.status} ${data.error_description || data.error || ''}`.trim());
	}
	tokenCache.set(config, {
		value: data.access_token,
		expiresAt: now + Number(data.expires_in || 3600) * 1000
	});
	return data.access_token;
}

/**
 * FCM v1 message: data only (no `notification` block), so the app builds the notification itself.
 * `payload` is the object from send.js noticePayload().
 */
export function fcmMessage(token, payload) {
	const android = {
		// Every message ends in a visible notification. NORMAL waits for a Doze maintenance window, so a brief or
		// pollen notice could expire before the phone ever got it.
		priority: 'HIGH',
		ttl: `${Math.max(0, Math.round(Number.isFinite(payload.ttl) ? payload.ttl : 3600))}s`
	};
	if (payload.category) android.collapse_key = String(payload.category);
	return {
		message: {
			token,
			android,
			data: { payload: JSON.stringify(payload) }
		}
	};
}

/** Google's error body as `{ status, reason, message }`; reason is the FCM error code (UNREGISTERED, …). */
function parseError(status, text) {
	let error = {};
	try {
		error = JSON.parse(text || '{}').error || {};
	} catch {
		/* not JSON */
	}
	const detail = (error.details || []).find((item) => item?.errorCode);
	return {
		reason: detail?.errorCode || error.status || String(status),
		message: String(error.message || text || '').trim().slice(0, 160)
	};
}

/** Sends one data message. Result: `{ ok, status, reason, message }`; never throws. */
export async function sendFcm(config, token, payload, fetchImpl = fetch) {
	const url = `${config.endpoint || DEFAULT_ENDPOINT}/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`;
	const body = JSON.stringify(fcmMessage(token, payload));
	for (let attempt = 0; attempt < 2; attempt += 1) {
		let response;
		try {
			response = await fetchImpl(url, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${await accessToken(config, fetchImpl)}`,
					'content-type': 'application/json'
				},
				body,
				signal: AbortSignal.timeout(TIMEOUT_MS)
			});
		} catch (error) {
			return { ok: false, status: 0, reason: error.message, message: '' };
		}
		if (response.ok) return { ok: true, status: response.status, reason: '', message: '' };
		const text = await response.text().catch(() => '');
		// An access token revoked or expired early: fetch a new one once.
		if (response.status === 401 && attempt === 0) {
			resetFcmToken(config);
			continue;
		}
		return { ok: false, status: response.status, ...parseError(response.status, text) };
	}
	return { ok: false, status: 401, reason: 'UNAUTHENTICATED', message: '' };
}

/** Google says the token will never work again (app removed, token rotated, not an FCM token). */
export function isDeadFcmToken(result) {
	if (result.reason === 'UNREGISTERED') return true;
	if (result.status === 404 && result.reason === 'NOT_FOUND') return true;
	return result.status === 400 && result.reason === 'INVALID_ARGUMENT' && /token/i.test(result.message || '');
}
