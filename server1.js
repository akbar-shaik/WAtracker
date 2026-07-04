'use strict';

require('dotenv').config();

const qrcode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');

const CONFIG = Object.freeze({
    sessionId: process.env.WA_SESSION_ID || 'tracker',
    sessionDir: process.env.SESSION_DIR || '.sessions',

    logMessageBody: process.env.LOG_MESSAGE_BODY === 'true',
    logFullMessageData: process.env.LOG_FULL_MESSAGE_DATA === 'true',

    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: process.env.TELEGRAM_CHAT_ID || '',

    reconnectDelayMs: Math.max(Number.parseInt(process.env.RECONNECT_DELAY_MS, 10) || 15000, 5000),
    maxReconnectAttempts: Math.max(Number.parseInt(process.env.MAX_RECONNECT_ATTEMPTS, 10) || 10, 1),

    maxProcessedMessageIds: Math.max(Number.parseInt(process.env.MAX_PROCESSED_MESSAGE_IDS, 10) || 1000, 100),

    telegramQueueIntervalMs: Math.max(Number.parseInt(process.env.TELEGRAM_QUEUE_INTERVAL_MS, 10) || 1250, 500),
    telegramMaxQueueSize: Math.max(Number.parseInt(process.env.TELEGRAM_MAX_QUEUE_SIZE, 10) || 500, 50),
    telegramDuplicateWindowMs: Math.max(Number.parseInt(process.env.TELEGRAM_DUPLICATE_WINDOW_MS, 10) || 60000, 5000),
    telegramPerChatWindowMs: Math.max(Number.parseInt(process.env.TELEGRAM_PER_CHAT_WINDOW_MS, 10) || 10000, 1000),
    telegramPerChatMaxMessages: Math.max(Number.parseInt(process.env.TELEGRAM_PER_CHAT_MAX_MESSAGES, 10) || 5, 1),
    telegramGlobalWindowMs: Math.max(Number.parseInt(process.env.TELEGRAM_GLOBAL_WINDOW_MS, 10) || 60000, 5000),
    telegramGlobalMaxMessages: Math.max(Number.parseInt(process.env.TELEGRAM_GLOBAL_MAX_MESSAGES, 10) || 40, 1),

    telegramMaxPhotoBytes: Math.max(Number.parseInt(process.env.TELEGRAM_MAX_PHOTO_BYTES, 10) || 10 * 1024 * 1024, 1024 * 1024),
    telegramMaxStandardFileBytes: Math.max(Number.parseInt(process.env.TELEGRAM_MAX_STANDARD_FILE_BYTES, 10) || 50 * 1024 * 1024, 1024 * 1024)
});

let appStartTime = Math.floor(Date.now() / 1000);
let client = null;
let isInitializing = false;
let isShuttingDown = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let telegramQueueTimer = null;

const processedMessageIds = new Set();
const telegramQueue = [];
const recentTelegramFingerprints = new Map();
const telegramChatSendTimestamps = new Map();
const telegramGlobalSendTimestamps = [];
const lidToPhoneIdentity = new Map();
const knownContacts = new Map();

const requiredTelegramConfigExists = () => {
    return Boolean(CONFIG.telegramBotToken && CONFIG.telegramChatId);
};

const padDatePart = (value) => String(value).padStart(2, '0');

const formatTimestamp = (unixTimestamp = Math.floor(Date.now() / 1000)) => {
    const date = new Date(Number(unixTimestamp) * 1000);

    return `${padDatePart(date.getHours())}:${padDatePart(date.getMinutes())}:${padDatePart(date.getSeconds())} ${padDatePart(date.getDate())}-${padDatePart(date.getMonth() + 1)}-${date.getFullYear()}`;
};

const normalizeJid = (value) => String(value || '').trim();

const isLidJid = (value) => normalizeJid(value).endsWith('@lid');

const isPhoneJid = (value) => normalizeJid(value).endsWith('@c.us');

const jidToNumber = (value) => {
    const raw = normalizeJid(value);

    if (!raw || raw === 'status@broadcast') {
        return '';
    }

    const localPart = raw.includes('@') ? raw.split('@')[0] : raw;
    const primaryPart = localPart.split(':')[0];
    const digits = primaryPart.replace(/\D/g, '');

    if (!digits) {
        return '';
    }

    return `+${digits}`;
};

const getSerializedId = (entity) => {
    if (!entity || !entity.id) {
        return '';
    }

    if (typeof entity.id === 'string') {
        return entity.id;
    }

    if (typeof entity.id._serialized === 'string') {
        return entity.id._serialized;
    }

    return '';
};

const getSerializedRawJid = (value) => {
    if (!value) {
        return '';
    }

    if (typeof value === 'string') {
        return value;
    }

    if (typeof value._serialized === 'string') {
        return value._serialized;
    }

    return '';
};

const firstNonEmptyString = (...values) => {
    for (const value of values) {
        if (typeof value === 'string' && value.trim()) {
            return value.trim();
        }
    }

    return '';
};

const getRawData = (message) => {
    return message && message._data && typeof message._data === 'object' ? message._data : {};
};

const getRawDataJid = (message, key) => {
    return getSerializedRawJid(getRawData(message)[key]);
};

const getRawDataIdRemote = (message) => {
    const rawData = getRawData(message);
    return rawData.id ? getSerializedRawJid(rawData.id.remote) : '';
};

const getContactDisplayName = (contact) => {
    if (!contact) {
        return '';
    }

    return firstNonEmptyString(
        contact.name,
        contact.pushname,
        contact.shortName,
        contact.verifiedName,
        contact.formattedName
    );
};

const getChatDisplayName = (chat) => {
    if (!chat) {
        return '';
    }

    return firstNonEmptyString(chat.name);
};

const getContactPhoneNumber = (contact) => {
    const serializedId = getSerializedId(contact);

    if (isPhoneJid(serializedId)) {
        return jidToNumber(serializedId);
    }

    return '';
};

const getContactLidNumber = (contact) => {
    const serializedId = getSerializedId(contact);

    if (isLidJid(serializedId)) {
        return jidToNumber(serializedId);
    }

    if (contact && contact.number) {
        return jidToNumber(contact.number);
    }

    return '';
};

const getChatNumber = (chat) => {
    return jidToNumber(getSerializedId(chat));
};

const buildIdentity = (number, name, id = '') => {
    return {
        number: number || '',
        name: name || '',
        id: id || ''
    };
};

const rememberKnownContact = (identity) => {
    if (!identity || !identity.number) {
        return;
    }

    const existing = knownContacts.get(identity.number) || {};

    knownContacts.set(identity.number, {
        number: identity.number,
        name: identity.name || existing.name || '',
        id: identity.id || existing.id || ''
    });
};

const rememberLidMapping = (lidJid, identity) => {
    const normalizedLid = normalizeJid(lidJid);

    if (!normalizedLid || !isLidJid(normalizedLid) || !identity || !identity.number) {
        return;
    }

    const existing = lidToPhoneIdentity.get(normalizedLid) || {};

    lidToPhoneIdentity.set(normalizedLid, {
        number: identity.number,
        name: identity.name || existing.name || '',
        id: normalizedLid
    });
};

const getMappedLidIdentity = (lidJid) => {
    const normalizedLid = normalizeJid(lidJid);

    if (!normalizedLid || !isLidJid(normalizedLid)) {
        return null;
    }

    return lidToPhoneIdentity.get(normalizedLid) || null;
};

const formatIdentityLabel = (identity) => {
    if (!identity) {
        return '';
    }

    if (identity.name && identity.number) {
        return `${identity.name} (${identity.number})`;
    }

    if (identity.name && identity.id) {
        return `${identity.name} (${identity.id})`;
    }

    if (identity.name) {
        return identity.name;
    }

    return identity.number || identity.id || '';
};

const sanitizeForJson = (value, seen = new WeakSet()) => {
    if (value === null || value === undefined) {
        return value;
    }

    if (typeof value === 'bigint') {
        return value.toString();
    }

    if (Buffer.isBuffer(value)) {
        return `[Buffer ${value.length} bytes]`;
    }

    if (value instanceof ArrayBuffer) {
        return `[ArrayBuffer ${value.byteLength} bytes]`;
    }

    if (ArrayBuffer.isView(value)) {
        return `[${value.constructor.name} ${value.byteLength} bytes]`;
    }

    if (value instanceof Date) {
        return value.toISOString();
    }

    if (typeof value !== 'object') {
        return value;
    }

    if (seen.has(value)) {
        return '[Circular]';
    }

    seen.add(value);

    if (Array.isArray(value)) {
        const output = value.map((item) => sanitizeForJson(item, seen));
        seen.delete(value);
        return output;
    }

    const output = {};

    Object.keys(value).sort().forEach((key) => {
        const item = value[key];

        if (typeof item === 'function') {
            output[key] = `[Function ${item.name || 'anonymous'}]`;
            return;
        }

        output[key] = sanitizeForJson(item, seen);
    });

    seen.delete(value);

    return output;
};

const getAccountIdentifier = () => {
    if (client && client.info && client.info.wid && client.info.wid._serialized) {
        return client.info.wid._serialized;
    }

    return CONFIG.sessionId;
};

const getAccountLabel = () => {
    const accountId = getAccountIdentifier();
    const pushname = client && client.info && client.info.pushname ? client.info.pushname : '';

    if (pushname && accountId) {
        return `${pushname} (${accountId})`;
    }

    return accountId;
};

const getMessageId = (message) => {
    if (message.id && typeof message.id._serialized === 'string') {
        return message.id._serialized;
    }

    return `${message.timestamp || Date.now()}-${message.from || ''}-${message.to || ''}-${message.author || ''}-${message.body || ''}`;
};

const rememberProcessedMessage = (messageId) => {
    if (!messageId || processedMessageIds.has(messageId)) {
        return false;
    }

    processedMessageIds.add(messageId);

    if (processedMessageIds.size > CONFIG.maxProcessedMessageIds) {
        const oldestMessageId = processedMessageIds.values().next().value;
        processedMessageIds.delete(oldestMessageId);
    }

    return true;
};

const pruneTimestampArray = (timestamps, now, windowMs) => {
    while (timestamps.length && now - timestamps[0] > windowMs) {
        timestamps.shift();
    }
};

const pruneRecentTelegramFingerprints = (now) => {
    for (const [fingerprint, timestamp] of recentTelegramFingerprints.entries()) {
        if (now - timestamp > CONFIG.telegramDuplicateWindowMs) {
            recentTelegramFingerprints.delete(fingerprint);
        }
    }
};

const createTelegramFingerprint = (activity) => {
    return [
        activity.messageId,
        activity.direction,
        activity.number,
        activity.uniqueId,
        activity.body,
        activity.mediaType,
        activity.mediaFilename,
        activity.mediaMimeType
    ].join('|');
};

const canEnqueueTelegramActivity = (activity) => {
    const now = Date.now();
    const fingerprint = createTelegramFingerprint(activity);

    pruneRecentTelegramFingerprints(now);

    if (recentTelegramFingerprints.has(fingerprint)) {
        console.warn('Telegram flood guard skipped duplicate message.');
        return false;
    }

    if (telegramQueue.length >= CONFIG.telegramMaxQueueSize) {
        console.warn('Telegram flood guard dropped message because queue is full.');
        return false;
    }

    recentTelegramFingerprints.set(fingerprint, now);
    return true;
};

const getActivityBucketKey = (activity) => {
    return activity.conversationKey || activity.number || activity.uniqueId || 'unknown';
};

const isTelegramRateLimited = (activity) => {
    const now = Date.now();

    pruneTimestampArray(telegramGlobalSendTimestamps, now, CONFIG.telegramGlobalWindowMs);

    if (telegramGlobalSendTimestamps.length >= CONFIG.telegramGlobalMaxMessages) {
        return true;
    }

    const bucketKey = getActivityBucketKey(activity);
    const bucket = telegramChatSendTimestamps.get(bucketKey) || [];

    pruneTimestampArray(bucket, now, CONFIG.telegramPerChatWindowMs);
    telegramChatSendTimestamps.set(bucketKey, bucket);

    return bucket.length >= CONFIG.telegramPerChatMaxMessages;
};

const rememberTelegramSend = (activity) => {
    const now = Date.now();
    const bucketKey = getActivityBucketKey(activity);
    const bucket = telegramChatSendTimestamps.get(bucketKey) || [];

    bucket.push(now);
    telegramChatSendTimestamps.set(bucketKey, bucket);
    telegramGlobalSendTimestamps.push(now);
};

const enqueueTelegramActivity = (activity) => {
    if (!requiredTelegramConfigExists()) {
        console.warn('Telegram forwarding disabled: TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required.');
        return false;
    }

    if (!canEnqueueTelegramActivity(activity)) {
        return false;
    }

    telegramQueue.push(activity);
    scheduleTelegramQueue();
    return true;
};

const scheduleTelegramQueue = () => {
    if (telegramQueueTimer || isShuttingDown) {
        return;
    }

    telegramQueueTimer = setTimeout(processTelegramQueue, CONFIG.telegramQueueIntervalMs);
};

const sendTelegramJson = async (method, payload) => {
    const response = await fetch(`https://api.telegram.org/bot${CONFIG.telegramBotToken}/${method}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            chat_id: CONFIG.telegramChatId,
            ...payload
        })
    });

    if (!response.ok) {
        const body = await response.text();
        throw new Error(`Telegram API ${method} responded with ${response.status}: ${body.slice(0, 200)}`);
    }

    return true;
};

const sendTelegramFormData = async (method, fieldName, fileBuffer, filename, mimeType, caption) => {
    const form = new FormData();
    const blob = new Blob([fileBuffer], {
        type: mimeType || 'application/octet-stream'
    });

    form.append('chat_id', CONFIG.telegramChatId);
    form.append(fieldName, blob, filename);

    if (caption) {
        form.append('caption', caption.slice(0, 1024));
    }

    const response = await fetch(`https://api.telegram.org/bot${CONFIG.telegramBotToken}/${method}`, {
        method: 'POST',
        body: form
    });

    if (!response.ok) {
        const body = await response.text();
        throw new Error(`Telegram API ${method} responded with ${response.status}: ${body.slice(0, 200)}`);
    }

    return true;
};

const formatTelegramActivity = (activity) => {
    const contactLabel = activity.direction === 'sent' ? 'To' : 'From';

    const lines = [
        activity.direction === 'sent' ? 'Sent WhatsApp Message' : 'Received WhatsApp Message',
        '',
        `${contactLabel}: ${activity.label}`,
        activity.name ? `Contact: ${activity.name}` : '',
        activity.number ? `Phone: ${activity.number}` : '',
        activity.uniqueId ? `ID: ${activity.uniqueId}` : '',
        activity.chatName ? `Chat: ${activity.chatName}` : '',
        `Time: ${activity.time}`,
        `Account: ${getAccountLabel()}`,
        activity.mediaType ? `Media: ${activity.mediaType}` : '',
        activity.mediaFilename ? `File: ${activity.mediaFilename}` : '',
        activity.mediaMimeType ? `MIME: ${activity.mediaMimeType}` : '',
        activity.forwarded ? 'Forwarded: Yes' : '',
        '',
        'Message:',
        activity.body
    ];

    return lines.filter((line) => line !== '').join('\n');
};

const getFileExtension = (mimeType) => {
    const normalizedMimeType = String(mimeType || '').toLowerCase();

    if (normalizedMimeType === 'image/jpeg') {
        return 'jpg';
    }

    if (normalizedMimeType === 'image/png') {
        return 'png';
    }

    if (normalizedMimeType === 'image/webp') {
        return 'webp';
    }

    if (normalizedMimeType === 'image/gif') {
        return 'gif';
    }

    if (normalizedMimeType === 'video/mp4') {
        return 'mp4';
    }

    if (normalizedMimeType === 'video/webm') {
        return 'webm';
    }

    if (normalizedMimeType === 'audio/ogg') {
        return 'ogg';
    }

    if (normalizedMimeType === 'audio/mpeg') {
        return 'mp3';
    }

    if (normalizedMimeType === 'audio/mp4') {
        return 'm4a';
    }

    if (normalizedMimeType === 'application/pdf') {
        return 'pdf';
    }

    if (normalizedMimeType === 'application/zip') {
        return 'zip';
    }

    const subtype = normalizedMimeType.split('/')[1];

    if (!subtype) {
        return 'bin';
    }

    return subtype.replace(/[^a-z0-9]/g, '').slice(0, 10) || 'bin';
};

const getSafeFilename = (media, message) => {
    const rawFilename = typeof media.filename === 'string' ? media.filename.trim() : '';

    if (rawFilename) {
        return rawFilename.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
    }

    const messageId = getMessageId(message).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    const extension = getFileExtension(media.mimetype);

    return `whatsapp_${message.type || 'media'}_${messageId}.${extension}`;
};

const getTelegramMediaRoute = (activity) => {
    const normalizedMimeType = String(activity.mediaMimeType || '').toLowerCase();

    if (
        activity.messageType === 'image' &&
        normalizedMimeType.startsWith('image/') &&
        activity.mediaBytes <= CONFIG.telegramMaxPhotoBytes
    ) {
        return {
            method: 'sendPhoto',
            fieldName: 'photo'
        };
    }

    if (activity.messageType === 'video' && normalizedMimeType.startsWith('video/')) {
        return {
            method: 'sendVideo',
            fieldName: 'video'
        };
    }

    if ((activity.messageType === 'audio' || activity.messageType === 'ptt') && normalizedMimeType.startsWith('audio/')) {
        return {
            method: 'sendAudio',
            fieldName: 'audio'
        };
    }

    return {
        method: 'sendDocument',
        fieldName: 'document'
    };
};

const sendTelegramMediaActivity = async (activity) => {
    if (!activity.mediaBuffer || !activity.mediaBytes) {
        await sendTelegramJson('sendMessage', {
            text: formatTelegramActivity(activity)
        });
        return true;
    }

    if (activity.mediaBytes > CONFIG.telegramMaxStandardFileBytes) {
        await sendTelegramJson('sendMessage', {
            text: `${formatTelegramActivity(activity)}\n\nMedia skipped: file is larger than Telegram bot upload limit.`
        });
        return true;
    }

    const route = getTelegramMediaRoute(activity);

    await sendTelegramFormData(
        route.method,
        route.fieldName,
        activity.mediaBuffer,
        activity.mediaFilename || 'whatsapp_media.bin',
        activity.mediaMimeType || 'application/octet-stream',
        formatTelegramActivity(activity)
    );

    return true;
};

const processTelegramQueue = async () => {
    telegramQueueTimer = null;

    if (isShuttingDown || !telegramQueue.length) {
        return;
    }

    const activity = telegramQueue[0];

    if (isTelegramRateLimited(activity)) {
        scheduleTelegramQueue();
        return;
    }

    try {
        await sendTelegramMediaActivity(activity);
        rememberTelegramSend(activity);
        telegramQueue.shift();
    } catch (err) {
        console.error('Telegram forwarding error:', err.message);

        if (String(err.message).includes('429')) {
            scheduleTelegramQueue();
            return;
        }

        telegramQueue.shift();
    }

    if (telegramQueue.length) {
        scheduleTelegramQueue();
    }
};

const getMediaTypeLabel = (message) => {
    if (!message.hasMedia) {
        return '';
    }

    if (message.type === 'image') {
        return 'Image';
    }

    if (message.type === 'video') {
        return 'Video';
    }

    if (message.type === 'audio' || message.type === 'ptt') {
        return 'Audio';
    }

    if (message.type === 'document') {
        return 'Document';
    }

    if (message.type === 'sticker') {
        return 'Sticker';
    }

    return 'Media';
};

const normalizeMessageBody = (message) => {
    const body = typeof message.body === 'string' ? message.body.trim() : '';

    if (body) {
        return body;
    }

    const mediaTypeLabel = getMediaTypeLabel(message);

    if (mediaTypeLabel) {
        return `[${mediaTypeLabel}]`;
    }

    return '[No text]';
};

const safeGetContact = async (message) => {
    try {
        return await message.getContact();
    } catch (err) {
        console.error('Contact resolution error:', err.message);
        return null;
    }
};

const safeGetChat = async (message) => {
    try {
        return await message.getChat();
    } catch (err) {
        console.error('Chat resolution error:', err.message);
        return null;
    }
};

const downloadMediaForActivity = async (message) => {
    if (!message.hasMedia) {
        return {
            mediaBuffer: null,
            mediaBytes: 0,
            mediaMimeType: '',
            mediaFilename: ''
        };
    }

    try {
        const media = await message.downloadMedia();

        if (!media || !media.data) {
            return {
                mediaBuffer: null,
                mediaBytes: 0,
                mediaMimeType: '',
                mediaFilename: ''
            };
        }

        const mediaBuffer = Buffer.from(media.data, 'base64');

        return {
            mediaBuffer,
            mediaBytes: mediaBuffer.length,
            mediaMimeType: media.mimetype || '',
            mediaFilename: getSafeFilename(media, message)
        };
    } catch (err) {
        console.error('WhatsApp media download error:', err.message);

        return {
            mediaBuffer: null,
            mediaBytes: 0,
            mediaMimeType: '',
            mediaFilename: ''
        };
    }
};

const isForwardedMessage = (message) => {
    const rawData = getRawData(message);

    return Boolean(
        message.isForwarded ||
        rawData.isForwarded ||
        Number(message.forwardingScore) > 0 ||
        Number(rawData.forwardingScore) > 0 ||
        Number(rawData.forwardsCount) > 0
    );
};

const resolveReceivedIdentity = async (message, contact, chat) => {
    const contactPhoneNumber = getContactPhoneNumber(contact);
    const contactLidNumber = getContactLidNumber(contact);
    const fromJid = normalizeJid(message.from);
    const rawFromJid = getRawDataJid(message, 'from');
    const chatJid = getSerializedId(chat);
    const name = firstNonEmptyString(
        getContactDisplayName(contact),
        message.notifyName,
        getRawData(message).notifyName,
        getChatDisplayName(chat)
    );

    const number = firstNonEmptyString(
        contactPhoneNumber,
        jidToNumber(message.author),
        isPhoneJid(fromJid) ? jidToNumber(fromJid) : '',
        isPhoneJid(rawFromJid) ? jidToNumber(rawFromJid) : ''
    );

    const identity = buildIdentity(number, name, getSerializedId(contact) || fromJid || rawFromJid || chatJid);

    rememberKnownContact(identity);
    rememberLidMapping(fromJid, identity);
    rememberLidMapping(rawFromJid, identity);
    rememberLidMapping(chatJid, identity);

    if (!identity.number && contactLidNumber) {
        identity.number = contactLidNumber;
    }

    return identity;
};

const resolveSentIdentity = async (message, contact, chat) => {
    const toJid = normalizeJid(message.to);
    const rawToJid = getRawDataJid(message, 'to');
    const remoteJid = message.id && message.id.remote ? normalizeJid(message.id.remote) : '';
    const rawRemoteJid = getRawDataIdRemote(message);
    const chatJid = getSerializedId(chat);

    const mappedIdentity = (
        getMappedLidIdentity(toJid) ||
        getMappedLidIdentity(rawToJid) ||
        getMappedLidIdentity(remoteJid) ||
        getMappedLidIdentity(rawRemoteJid) ||
        getMappedLidIdentity(chatJid)
    );

    if (mappedIdentity && mappedIdentity.number) {
        return buildIdentity(mappedIdentity.number, mappedIdentity.name || getChatDisplayName(chat), mappedIdentity.id || toJid);
    }

    const phoneNumber = firstNonEmptyString(
        isPhoneJid(toJid) ? jidToNumber(toJid) : '',
        isPhoneJid(rawToJid) ? jidToNumber(rawToJid) : '',
        isPhoneJid(remoteJid) ? jidToNumber(remoteJid) : '',
        isPhoneJid(rawRemoteJid) ? jidToNumber(rawRemoteJid) : ''
    );

    if (phoneNumber) {
        return buildIdentity(phoneNumber, getChatDisplayName(chat), toJid || rawToJid || remoteJid || rawRemoteJid);
    }

    return buildIdentity(
        jidToNumber(toJid || rawToJid || remoteJid || rawRemoteJid || chatJid),
        getChatDisplayName(chat),
        toJid || rawToJid || remoteJid || rawRemoteJid || chatJid
    );
};

const buildActivity = async (message) => {
    const timestamp = Number(message.timestamp) || Math.floor(Date.now() / 1000);
    const contact = await safeGetContact(message);
    const chat = await safeGetChat(message);
    const identity = message.fromMe
        ? await resolveSentIdentity(message, contact, chat)
        : await resolveReceivedIdentity(message, contact, chat);
    const label = formatIdentityLabel(identity);

    if (!label) {
        return null;
    }

    if (CONFIG.logFullMessageData) {
        console.log('Complete WhatsApp message details:', JSON.stringify(sanitizeForJson({
            message,
            contact,
            chat,
            identity,
            lidToPhoneIdentity: Array.from(lidToPhoneIdentity.entries()),
            knownContacts: Array.from(knownContacts.entries())
        }), null, 2));
    }

    const mediaData = await downloadMediaForActivity(message);

    return {
        messageId: getMessageId(message),
        direction: message.fromMe ? 'sent' : 'received',
        label,
        name: identity.name,
        number: identity.number,
        uniqueId: identity.id,
        conversationKey: identity.number || identity.id || label,
        chatName: getChatDisplayName(chat),
        time: formatTimestamp(timestamp),
        timestamp,
        body: normalizeMessageBody(message),
        messageType: message.type || '',
        mediaType: getMediaTypeLabel(message),
        mediaBuffer: mediaData.mediaBuffer,
        mediaBytes: mediaData.mediaBytes,
        mediaMimeType: mediaData.mediaMimeType,
        mediaFilename: mediaData.mediaFilename,
        forwarded: isForwardedMessage(message)
    };
};

const handleMessage = async (message) => {
    try {
        const timestamp = Number(message.timestamp) || Math.floor(Date.now() / 1000);

        if (timestamp < appStartTime) {
            return;
        }

        const messageId = getMessageId(message);

        if (!rememberProcessedMessage(messageId)) {
            return;
        }

        if (CONFIG.logMessageBody) {
            console.log(`[BODY] ${message.body || ''}`);
        }

        const activity = await buildActivity(message);

        if (!activity) {
            return;
        }

        console.log(formatTelegramActivity({
            ...activity,
            mediaBuffer: null
        }));
        console.log('');

        enqueueTelegramActivity(activity);
    } catch (err) {
        console.error('Message handling error:', err.message);
    }
};

const clearReconnectTimer = () => {
    if (!reconnectTimer) {
        return;
    }

    clearTimeout(reconnectTimer);
    reconnectTimer = null;
};

const clearTelegramQueueTimer = () => {
    if (!telegramQueueTimer) {
        return;
    }

    clearTimeout(telegramQueueTimer);
    telegramQueueTimer = null;
};

const destroyClientSafely = async () => {
    if (!client) {
        return;
    }

    const activeClient = client;
    client = null;
    isInitializing = false;

    try {
        await activeClient.destroy();
    } catch (err) {
        console.error('Client destroy error:', err.message);
    }
};

const scheduleReconnect = () => {
    if (isShuttingDown || reconnectTimer) {
        return;
    }

    if (reconnectAttempts >= CONFIG.maxReconnectAttempts) {
        console.error('Maximum reconnect attempts reached. Restart the process manually if the session is still valid.');
        return;
    }

    reconnectAttempts += 1;
    console.log(`Reconnecting WhatsApp in ${CONFIG.reconnectDelayMs}ms. Attempt ${reconnectAttempts}/${CONFIG.maxReconnectAttempts}.`);

    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        await destroyClientSafely();
        await initializeClient();
    }, CONFIG.reconnectDelayMs);
};

const bindClientEvents = (activeClient) => {
    activeClient.on('qr', async (qr) => {
        try {
            const qrText = await qrcode.toString(qr, {
                type: 'terminal',
                small: true,
                errorCorrectionLevel: 'M'
            });

            console.log('');
            console.log('Scan this QR code with WhatsApp Linked Devices:');
            console.log(qrText);
            console.log('');
        } catch (err) {
            console.error('QR terminal render error:', err.message);
            console.log('Raw WhatsApp QR payload:');
            console.log(qr);
        }
    });

    activeClient.on('authenticated', () => {
        console.log('WhatsApp authenticated.');
    });

    activeClient.on('auth_failure', (message) => {
        console.error('WhatsApp authentication failed:', message);
        scheduleReconnect();
    });

    activeClient.on('ready', () => {
        reconnectAttempts = 0;
        appStartTime = Math.floor(Date.now() / 1000);
        console.log(`WhatsApp connected as ${getAccountLabel()}.`);
    });

    activeClient.on('disconnected', (reason) => {
        console.error('WhatsApp disconnected:', reason);
        scheduleReconnect();
    });

    activeClient.on('loading_screen', (percent, message) => {
        console.log(`WhatsApp loading: ${percent}% ${message || ''}`);
    });

    activeClient.on('message', handleMessage);
    activeClient.on('message_create', handleMessage);
};

async function initializeClient() {
    if (client || isInitializing || isShuttingDown) {
        return;
    }

    isInitializing = true;

    try {
        const activeClient = new Client({
            authStrategy: new LocalAuth({
                clientId: CONFIG.sessionId,
                dataPath: CONFIG.sessionDir
            }),
            takeoverOnConflict: false,
            qrMaxRetries: 5,
            restartOnAuthFail: false,
            puppeteer: {
                headless: true,
                args: [
                    '--disable-dev-shm-usage',
                    '--disable-gpu',
                    '--no-first-run',
                    '--no-default-browser-check',
                    '--disable-extensions'
                ]
            }
        });

        bindClientEvents(activeClient);
        client = activeClient;

        await activeClient.initialize();
    } catch (err) {
        console.error('WhatsApp initialization failed:', err.message);
        await destroyClientSafely();
        scheduleReconnect();
    } finally {
        isInitializing = false;
    }
}

const shutdown = async () => {
    if (isShuttingDown) {
        return;
    }

    isShuttingDown = true;
    clearReconnectTimer();
    clearTelegramQueueTimer();
    await destroyClientSafely();
    process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    console.error('Unhandled rejection:', message);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err.message);
});

if (!requiredTelegramConfigExists()) {
    console.warn('Telegram forwarding disabled: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.');
}

initializeClient();
