import cors from 'cors';
import express from 'express';
import { fetchMeteoalarm } from './alerts.js';
import { fetchAvalanche } from './avalanche.js';
import {
	deleteApnsDevice,
	deleteFcmDevice,
	deleteLiveActivityToken,
	deleteSubscription,
	getApnsDevice,
	getFcmDevice,
	getPreferences,
	getSubscription,
	listApnsDevices,
	listFcmDevices,
	listSubscriptions,
	openDb,
	replaceLiveActivityStartTokens,
	upsertApnsDevice,
	upsertFcmDevice,
	upsertLiveActivityToken,
	upsertPreferences,
	upsertSubscription
} from './db.js';
import { canTriggerManualSend, getApns, getFcm, noticePayload, sendPush } from './send.js';
import { testNotice } from './weather.js';
import { ensureWebPushConfigured } from './vapid.js';
import { startPushWorker, weatherForClient } from './worker.js';

const PORT = Number(process.env.PORT || 4426);
const HOST = process.env.HOST || '0.0.0.0';
const PUSH_TEST_TOKEN = process.env.PUSH_TEST_TOKEN || '';

const db = openDb();
const vapid = ensureWebPushConfigured(db);
const sendingEnabled = process.env.PUSH_SEND_ENABLED !== 'false' && Boolean(vapid);
const apns = getApns();
const fcm = getFcm();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', false);
app.use(cors());
app.use(express.json({ limit: '32kb' }));

app.get('/health', (_req, res) => {
	res.json({ ok: true });
});

app.get('/v1/status', (_req, res) => {
	res.json({
		ok: true,
		configured: true,
		sendingEnabled,
		hasVapid: Boolean(vapid),
		// iOS app: whether this server can reach iPhones (APNs key or local simulator transport).
		hasApns: Boolean(apns),
		apnsTransport: apns?.transport ?? null,
		// ActivityKit pushes need the real APNs transport (the simulator path cannot deliver them).
		liveActivities: apns?.transport === 'apns',
		// Android app: whether this server has a Firebase service account (FCM).
		hasFcm: Boolean(fcm),
		message: sendingEnabled
			? 'Versand eingeschaltet — der Worker prüft Kategorien periodisch.'
			: 'Versand aus. Subscriptions und Prefs werden gespeichert.'
	});
});

app.get('/v1/vapid-public-key', (_req, res) => {
	res.json({ publicKey: vapid?.publicKey || null });
});

app.post('/v1/subscriptions', (req, res) => {
	const endpoint = String(req.body?.endpoint || '');
	const keys = req.body?.keys || {};
	const clientId = String(req.body?.clientId || '').slice(0, 80);
	if (!endpoint.startsWith('https://') || !keys.p256dh || !keys.auth || !clientId) {
		return res.status(400).json({ error: 'Ungültiges Abonnement' });
	}
	upsertSubscription(db, {
		endpoint,
		p256dh: String(keys.p256dh),
		auth: String(keys.auth),
		client_id: clientId,
		user_agent: String(req.body?.userAgent || '').slice(0, 240)
	});
	if (req.body?.preferences || req.body?.place) {
		const previous = getPreferences(db, clientId);
		savePrefs(
			clientId,
			req.body.preferences || {
				rainSoon: previous?.rain_soon,
				warnings: previous?.warnings,
				frost: previous?.frost,
				uv: previous?.uv,
				air: previous?.air,
				dailyBrief: previous?.daily_brief,
				forecastChange: previous?.forecast_change,
				pollen: previous?.pollen
			},
			req.body.place
		);
	}
	res.json({ ok: true });
});

/** Whether the server knows this browser's subscription and how the last delivery went. */
app.post('/v1/subscriptions/status', (req, res) => {
	const endpoint = String(req.body?.endpoint || '');
	const clientId = String(req.body?.clientId || '');
	if (!endpoint) return res.status(400).json({ error: 'endpoint fehlt' });
	const row = getSubscription(db, endpoint);
	if (!row || (clientId && row.client_id !== clientId)) return res.json({ registered: false });
	const prefs = getPreferences(db, row.client_id);
	res.json({
		registered: true,
		lastSuccessAt: row.last_success_at ? `${row.last_success_at.replace(' ', 'T')}Z` : null,
		lastError: row.failures ? row.last_error : null,
		lastErrorAt: row.failures && row.last_error_at ? `${row.last_error_at.replace(' ', 'T')}Z` : null,
		failures: row.failures || 0,
		placeName: prefs?.place_name || null
	});
});

/** Service worker `pushsubscriptionchange`: carry the client over to the new endpoint. */
app.post('/v1/subscriptions/rotate', (req, res) => {
	const oldEndpoint = String(req.body?.oldEndpoint || '');
	const endpoint = String(req.body?.endpoint || '');
	const keys = req.body?.keys || {};
	const previous = oldEndpoint ? getSubscription(db, oldEndpoint) : null;
	if (!previous || !endpoint.startsWith('https://') || !keys.p256dh || !keys.auth) {
		return res.status(400).json({ error: 'Ungültiges Abonnement' });
	}
	upsertSubscription(db, {
		endpoint,
		p256dh: String(keys.p256dh),
		auth: String(keys.auth),
		client_id: previous.client_id,
		user_agent: previous.user_agent
	});
	if (endpoint !== oldEndpoint) deleteSubscription(db, oldEndpoint);
	res.json({ ok: true });
});

const lastTestAt = new Map();

/** «Testmitteilung» from the settings: only to the caller's own subscription, at most every 30 s. */
app.post('/v1/subscriptions/test', async (req, res) => {
	const endpoint = String(req.body?.endpoint || '');
	const clientId = String(req.body?.clientId || '');
	const row = endpoint ? getSubscription(db, endpoint) : null;
	if (!row || row.client_id !== clientId) {
		return res.status(404).json({ error: 'Dieses Gerät ist nicht angemeldet' });
	}
	if (!sendingEnabled) return res.status(403).json({ error: 'Versand ist auf dem Server ausgeschaltet' });
	const last = lastTestAt.get(endpoint) || 0;
	if (Date.now() - last < 30_000) {
		return res.status(429).json({ error: 'Bitte kurz warten', hint: 'Höchstens eine Testmitteilung pro 30 Sekunden.' });
	}
	lastTestAt.set(endpoint, Date.now());

	const prefs = getPreferences(db, clientId);
	let notice = {
		category: 'test',
		title: '✅ Mitteilungen aktiv',
		body: 'Dieses Gerät empfängt Wetter-Meldungen.\nOrt wählen, dann kommen Regen, Warnungen & Co. mit Details.',
		url: '/#einstellungen',
		ttl: 600
	};
	if (Number.isFinite(prefs?.latitude) && Number.isFinite(prefs?.longitude)) {
		try {
			const { weather } = await weatherForClient(prefs);
			notice = testNotice(weather, prefs);
		} catch {
			/* plain sample */
		}
	}
	const result = await sendPush(db, row, noticePayload(notice));
	if (!result.ok) {
		return res.status(502).json({ error: `Push-Dienst lehnt ab: ${result.reason || result.status}` });
	}
	res.json({ ok: true });
});

app.delete('/v1/subscriptions', (req, res) => {
	const endpoint = String(req.body?.endpoint || '');
	const clientId = String(req.body?.clientId || '');
	if (!endpoint) return res.status(400).json({ error: 'endpoint fehlt' });
	deleteSubscription(db, endpoint, clientId || undefined);
	res.json({ ok: true });
});

/** Native iOS app: APNs device token (hex) for a client, optionally with prefs and place. */
app.post('/v1/apns-devices', (req, res) => {
	const token = String(req.body?.token || '').toLowerCase();
	const clientId = String(req.body?.clientId || '').slice(0, 80);
	if (!/^[0-9a-f]{64,200}$/.test(token) || !clientId) {
		return res.status(400).json({ error: 'Ungültiges Geräte-Token' });
	}
	upsertApnsDevice(db, {
		token,
		client_id: clientId,
		environment: 'auto',
		bundle_id: String(req.body?.bundleId || '').slice(0, 120) || null
	});
	if (req.body?.preferences || req.body?.place) {
		savePrefs(clientId, req.body.preferences || {}, req.body.place);
	}
	res.json({ ok: true, hasApns: Boolean(apns) });
});

app.delete('/v1/apns-devices', (req, res) => {
	const token = String(req.body?.token || '').toLowerCase();
	const clientId = String(req.body?.clientId || '');
	if (!token) return res.status(400).json({ error: 'token fehlt' });
	deleteApnsDevice(db, token, clientId || undefined);
	res.json({ ok: true });
});

/** Whether the server knows this iPhone and how the last delivery went («Gerät prüfen» in the app). */
app.post('/v1/apns-devices/status', (req, res) => {
	const token = String(req.body?.token || '').toLowerCase();
	const clientId = String(req.body?.clientId || '');
	if (!token) return res.status(400).json({ error: 'token fehlt' });
	const row = getApnsDevice(db, token);
	if (!row || (clientId && row.client_id !== clientId)) return res.json({ registered: false });
	const prefs = getPreferences(db, row.client_id);
	res.json({
		registered: true,
		lastSuccessAt: row.last_success_at ? `${row.last_success_at.replace(' ', 'T')}Z` : null,
		lastError: row.failures ? row.last_error : null,
		lastErrorAt: row.failures && row.last_error_at ? `${row.last_error_at.replace(' ', 'T')}Z` : null,
		failures: row.failures || 0,
		placeName: prefs?.place_name || null
	});
});

/** «Testmitteilung» for the iPhone: only to the caller's own device, at most every 30 s. */
app.post('/v1/apns-devices/test', async (req, res) => {
	const token = String(req.body?.token || '').toLowerCase();
	const clientId = String(req.body?.clientId || '');
	const row = token ? getApnsDevice(db, token) : null;
	if (!row || row.client_id !== clientId) {
		return res.status(404).json({ error: 'Dieses Gerät ist nicht angemeldet' });
	}
	if (!sendingEnabled) return res.status(403).json({ error: 'Versand ist auf dem Server ausgeschaltet' });
	const last = lastTestAt.get(token) || 0;
	if (Date.now() - last < 30_000) {
		return res.status(429).json({ error: 'Bitte kurz warten', hint: 'Höchstens eine Testmitteilung pro 30 Sekunden.' });
	}
	lastTestAt.set(token, Date.now());

	const prefs = getPreferences(db, clientId);
	let notice = {
		category: 'test',
		title: '✅ Mitteilungen aktiv',
		body: 'Dieses Gerät empfängt Wetter-Meldungen.\nOrt wählen, dann kommen Regen, Warnungen & Co. mit Details.',
		url: '/#einstellungen',
		ttl: 600
	};
	if (Number.isFinite(prefs?.latitude) && Number.isFinite(prefs?.longitude)) {
		try {
			const { weather } = await weatherForClient(prefs);
			notice = testNotice(weather, prefs);
		} catch {
			/* plain sample */
		}
	}
	const result = await sendPush(db, row, noticePayload(notice));
	if (!result.ok) {
		return res.status(502).json({ error: `Push-Dienst lehnt ab: ${result.reason || result.status}` });
	}
	res.json({ ok: true });
});

/** Native Android app: FCM registration token for a client, optionally with prefs and place. */
const isFcmToken = (token) => /^[A-Za-z0-9_:\-]{20,4096}$/.test(token);

app.post('/v1/fcm-devices', (req, res) => {
	const token = String(req.body?.token || '');
	const clientId = String(req.body?.clientId || '').slice(0, 80);
	if (!isFcmToken(token) || !clientId) {
		return res.status(400).json({ error: 'Ungültiges Geräte-Token' });
	}
	upsertFcmDevice(db, {
		token,
		client_id: clientId,
		app_id: String(req.body?.appId || '').slice(0, 120) || null
	});
	if (req.body?.preferences || req.body?.place) {
		savePrefs(clientId, req.body.preferences || {}, req.body.place);
	}
	res.json({ ok: true, hasFcm: Boolean(fcm) });
});

app.delete('/v1/fcm-devices', (req, res) => {
	const token = String(req.body?.token || '');
	const clientId = String(req.body?.clientId || '');
	if (!token) return res.status(400).json({ error: 'token fehlt' });
	deleteFcmDevice(db, token, clientId || undefined);
	res.json({ ok: true });
});

/** Whether the server knows this Android phone and how the last delivery went («Gerät prüfen» in the app). */
app.post('/v1/fcm-devices/status', (req, res) => {
	const token = String(req.body?.token || '');
	const clientId = String(req.body?.clientId || '');
	if (!token) return res.status(400).json({ error: 'token fehlt' });
	const row = getFcmDevice(db, token);
	if (!row || (clientId && row.client_id !== clientId)) return res.json({ registered: false });
	const prefs = getPreferences(db, row.client_id);
	res.json({
		registered: true,
		lastSuccessAt: row.last_success_at ? `${row.last_success_at.replace(' ', 'T')}Z` : null,
		lastError: row.failures ? row.last_error : null,
		lastErrorAt: row.failures && row.last_error_at ? `${row.last_error_at.replace(' ', 'T')}Z` : null,
		failures: row.failures || 0,
		placeName: prefs?.place_name || null
	});
});

/** «Testmitteilung» for the Android phone: only to the caller's own device, at most every 30 s. */
app.post('/v1/fcm-devices/test', async (req, res) => {
	const token = String(req.body?.token || '');
	const clientId = String(req.body?.clientId || '');
	const row = token ? getFcmDevice(db, token) : null;
	if (!row || row.client_id !== clientId) {
		return res.status(404).json({ error: 'Dieses Gerät ist nicht angemeldet' });
	}
	if (!sendingEnabled) return res.status(403).json({ error: 'Versand ist auf dem Server ausgeschaltet' });
	const last = lastTestAt.get(token) || 0;
	if (Date.now() - last < 30_000) {
		return res.status(429).json({ error: 'Bitte kurz warten', hint: 'Höchstens eine Testmitteilung pro 30 Sekunden.' });
	}
	lastTestAt.set(token, Date.now());

	const prefs = getPreferences(db, clientId);
	let notice = {
		category: 'test',
		title: '✅ Mitteilungen aktiv',
		body: 'Dieses Gerät empfängt Wetter-Meldungen.\nOrt wählen, dann kommen Regen, Warnungen & Co. mit Details.',
		url: '/#einstellungen',
		ttl: 600
	};
	if (Number.isFinite(prefs?.latitude) && Number.isFinite(prefs?.longitude)) {
		try {
			const { weather } = await weatherForClient(prefs);
			notice = testNotice(weather, prefs);
		} catch {
			/* plain sample */
		}
	}
	const result = await sendPush(db, row, noticePayload(notice));
	if (!result.ok) {
		return res.status(502).json({ error: `Push-Dienst lehnt ab: ${result.reason || result.status}` });
	}
	res.json({ ok: true });
});

const LIVE_KINDS = new Set(['rain', 'warning']);

function livePlace(place) {
	if (!Number.isFinite(place?.latitude) || !Number.isFinite(place?.longitude)) return null;
	return {
		latitude: place.latitude,
		longitude: place.longitude,
		name: place.name ? String(place.name).slice(0, 80) : null,
		timezone: place.timezone ? String(place.timezone).slice(0, 64) : null
	};
}

const isActivityToken = (token) => /^[0-9a-f]{32,400}$/.test(token);

/** Push-to-start token (iOS 17.2+) with the activity kinds the user enabled; an empty list removes it. */
app.post('/v1/live-activity-start-tokens', (req, res) => {
	const clientId = String(req.body?.clientId || '').slice(0, 80);
	const token = String(req.body?.token || '').toLowerCase();
	const kinds = [...new Set((Array.isArray(req.body?.kinds) ? req.body.kinds : []).map(String))].filter((kind) => LIVE_KINDS.has(kind));
	if (!clientId) return res.status(400).json({ error: 'clientId fehlt' });
	if (kinds.length && !isActivityToken(token)) return res.status(400).json({ error: 'Ungültiges Token' });
	replaceLiveActivityStartTokens(db, {
		clientId,
		token,
		kinds,
		bundleId: String(req.body?.bundleId || '').slice(0, 120) || null,
		place: livePlace(req.body?.place)
	});
	res.json({ ok: true, liveActivities: apns?.transport === 'apns' });
});

/** Push token of one running activity (also for activities the server started). */
app.post('/v1/live-activities', (req, res) => {
	const clientId = String(req.body?.clientId || '').slice(0, 80);
	const kind = String(req.body?.kind || '');
	const activityId = String(req.body?.activityId || '').slice(0, 80);
	const token = String(req.body?.pushToken || '').toLowerCase();
	if (!clientId || !activityId || !LIVE_KINDS.has(kind) || !isActivityToken(token)) {
		return res.status(400).json({ error: 'Ungültige Live Activity' });
	}
	upsertLiveActivityToken(db, {
		clientId,
		kind,
		activityId,
		token,
		bundleId: String(req.body?.bundleId || '').slice(0, 120) || null,
		place: livePlace(req.body?.place)
	});
	res.json({ ok: true });
});

app.delete('/v1/live-activities', (req, res) => {
	const clientId = String(req.body?.clientId || '').slice(0, 80);
	const activityId = String(req.body?.activityId || '').slice(0, 80);
	if (!clientId || !activityId) return res.status(400).json({ error: 'clientId/activityId fehlt' });
	deleteLiveActivityToken(db, clientId, activityId);
	res.json({ ok: true });
});

app.put('/v1/preferences', (req, res) => {
	const clientId = String(req.body?.clientId || '').slice(0, 80);
	if (!clientId) return res.status(400).json({ error: 'clientId fehlt' });
	savePrefs(clientId, req.body?.preferences || {}, req.body?.place);
	res.json({ ok: true });
});

app.get('/v1/alerts', async (req, res) => {
	const lat = Number(req.query.lat);
	const lon = Number(req.query.lon);
	if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
		return res.status(400).json({ error: 'lat/lon erforderlich' });
	}
	try {
		const result = await fetchMeteoalarm(lat, lon, {
			country: String(req.query.country || ''),
			name: String(req.query.name || ''),
			admin1: String(req.query.admin1 || '')
		});
		res.json({ alerts: result.alerts, coverage: result.coverage });
	} catch {
		res.json({ alerts: [], coverage: false, error: 'Warnungen nicht erreichbar' });
	}
});

app.get('/v1/avalanche', async (req, res) => {
	const lat = Number(req.query.lat);
	const lon = Number(req.query.lon);
	if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
		return res.status(400).json({ error: 'lat/lon erforderlich' });
	}
	try {
		res.json(await fetchAvalanche(lat, lon));
	} catch {
		res.json({
			available: false,
			level: null,
			label: 'nicht verfügbar',
			validUntil: null,
			source: 'SLF',
			note: 'Abruf fehlgeschlagen — keine Schätzwerte.'
		});
	}
});

function assertSendReady(res) {
	if (!sendingEnabled) {
		res.status(403).json({
			error: 'Versand deaktiviert',
			hint: vapid
				? 'Setze PUSH_SEND_ENABLED nicht auf false.'
				: 'VAPID-Keys fehlen — der Server erzeugt sie beim Start in SQLite.'
		});
		return false;
	}
	if (!vapid) {
		res.status(503).json({ error: 'VAPID-Keys fehlen' });
		return false;
	}
	return true;
}

async function broadcast(rows, payload) {
	const results = [];
	for (const row of rows) {
		results.push(await sendPush(db, row, payload));
	}
	return results;
}

app.post('/v1/send', async (req, res) => {
	if (!assertSendReady(res)) return;
	if (!canTriggerManualSend(req, PUSH_TEST_TOKEN)) {
		return res.status(403).json({
			error: 'Nur localhost oder X-Push-Test-Token',
			hint: 'Der Worker sendet selbst. Manuell: curl von diesem Host oder Token setzen.'
		});
	}
	const title = String(req.body?.title || 'Wetter');
	const body = String(req.body?.body || 'Neue Wetterinfo');
	const url = String(req.body?.url || '/');
	const results = await broadcast([...listSubscriptions(db), ...listApnsDevices(db), ...listFcmDevices(db)], { title, body, url });
	res.json({ sent: results.filter((item) => item.ok).length, results });
});

app.post('/v1/send-test', async (req, res) => {
	if (!assertSendReady(res)) return;
	if (!canTriggerManualSend(req, PUSH_TEST_TOKEN)) {
		return res.status(403).json({
			error: 'Nur localhost oder X-Push-Test-Token',
			hint: 'Lokal: curl -X POST http://127.0.0.1:4425/api/push/v1/send-test. Remote: PUSH_TEST_TOKEN setzen.'
		});
	}
	const clientId = req.body?.clientId ? String(req.body.clientId).slice(0, 80) : '';
	const rows = [...listSubscriptions(db), ...listApnsDevices(db), ...listFcmDevices(db)].filter(
		(row) => !clientId || row.client_id === clientId
	);
	if (!rows.length) {
		return res.status(404).json({ error: 'Kein Abonnement gespeichert' });
	}
	const payload = {
		title: String(req.body?.title || 'Testbenachrichtigung'),
		body: String(req.body?.body || 'Push funktioniert — das ist eine manuelle Probe.'),
		url: String(req.body?.url || '/')
	};
	const results = await broadcast(rows, payload);
	res.json({ sent: results.filter((item) => item.ok).length, results });
});

function savePrefs(clientId, preferences, place) {
	const previous = getPreferences(db, clientId);
	upsertPreferences(db, {
		client_id: clientId,
		rain_soon: preferences.rainSoon ? 1 : 0,
		warnings: preferences.warnings ? 1 : 0,
		frost: preferences.frost ? 1 : 0,
		uv: preferences.uv ? 1 : 0,
		air: preferences.air ? 1 : 0,
		daily_brief: preferences.dailyBrief ? 1 : 0,
		forecast_change: preferences.forecastChange ? 1 : 0,
		pollen: preferences.pollen ? 1 : 0,
		latitude: Number.isFinite(place?.latitude) ? place.latitude : (previous?.latitude ?? null),
		longitude: Number.isFinite(place?.longitude) ? place.longitude : (previous?.longitude ?? null),
		place_name: place?.name ? String(place.name).slice(0, 80) : (previous?.place_name ?? null),
		timezone: place?.timezone ? String(place.timezone).slice(0, 64) : (previous?.timezone ?? null)
	});
}

app.listen(PORT, HOST, () => {
	if (vapid) {
		console.log('Web-Push ist aktiv (VAPID-Schlüssel aus der Datenbank oder Umgebung).');
	} else {
		console.warn('Web-Push nicht bereit — VAPID-Schlüssel fehlen.');
	}
	console.log(`weather push api on ${HOST}:${PORT} (send=${sendingEnabled ? 'on' : 'off'})`);
	console.log(fcm ? `Android-Push aktiv (FCM, Projekt ${fcm.projectId}).` : 'Android-Push aus — FCM_SERVICE_ACCOUNT fehlt oder ist ungültig.');
	console.log(apns ? `iOS-Push aktiv (${apns.transport}, ${apns.bundleId}).` : 'iOS-Push aus — APNS_KEY_ID/APNS_TEAM_ID/APNS_KEY fehlen.');
	startPushWorker(db, {
		enabled: sendingEnabled,
		hasKeys: Boolean(vapid)
	});
});
