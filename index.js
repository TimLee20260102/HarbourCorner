const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const { MongoClient } = require('mongodb');

const app = express();
const publicDir = fs.existsSync(path.join(__dirname, 'index.html'))
    ? __dirname
    : path.resolve(__dirname, '..');

app.get('/', (req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
});
app.use(express.static(publicDir));

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

const activeLights = {};
const residualTimers = new Map();
const visitorSockets = new Map();
const RESIDUAL_GLOW_MS = 4 * 60 * 60 * 1000;
const SOLO_WAIT_MS = 10 * 1000;
const MIN_LIGHT_DISTANCE = 18;
const lightJar = [];
let lightJarCount = 0;
let stateCollection = null;
let mongoClient = null;
let lightJarUpdateQueue = Promise.resolve();
let soloTimer = null;
let soloSince = 0;
let soloUserId = null;
let soloGiftDelivered = false;
let soloGiftInProgress = false;

function emitLights() {
    io.emit('update_lights', Object.values(activeLights));
}

function clearResidualTimer(visitorId) {
    const timer = residualTimers.get(visitorId);
    if (timer) clearTimeout(timer);
    residualTimers.delete(visitorId);
}

function activeUserIds() {
    return Object.values(activeLights)
        .filter((light) => light.status === 'active')
        .map((light) => light.id);
}

function emitLightJarState() {
    io.emit('light-jar-state', { count: lightJarCount });
}

function updateLightJarCount(change) {
    const operation = lightJarUpdateQueue.then(async () => {
        if (stateCollection) {
            const filter = change < 0
                ? { _id: 'starlight-jar', count: { $gt: 0 } }
                : { _id: 'starlight-jar' };
            const state = await stateCollection.findOneAndUpdate(
                filter,
                { $inc: { count: change } },
                { returnDocument: 'after', includeResultMetadata: false }
            );
            if (!state) {
                if (change > 0) throw new Error('MongoDB 中找不到星光儲蓄罐狀態。');
                return false;
            }
            lightJarCount = state.count;
        } else {
            if (lightJarCount + change < 0) return false;
            lightJarCount += change;
        }

        emitLightJarState();
        return true;
    });
    lightJarUpdateQueue = operation.then(() => undefined, () => undefined);
    return operation;
}

function getLightPosition() {
    const existingLights = Object.values(activeLights);
    const distanceToNearestLight = (position) => {
        if (existingLights.length === 0) return Infinity;

        return existingLights.reduce((minimum, light) => Math.min(
            minimum,
            Math.hypot(position.x - light.x, position.y - light.y)
        ), Infinity);
    };

    for (let attempt = 0; attempt < 100; attempt += 1) {
        const position = {
            x: Math.random() * 84 + 8,
            y: Math.random() * 72 + 8
        };
        if (distanceToNearestLight(position) >= MIN_LIGHT_DISTANCE) return position;
    }

    let bestPosition = null;
    let bestDistance = -1;
    for (let y = 8; y <= 80; y += 2) {
        for (let x = 8; x <= 92; x += 2) {
            const position = { x, y };
            const distance = distanceToNearestLight(position);
            if (distance > bestDistance) {
                bestPosition = position;
                bestDistance = distance;
            }
        }
    }

    return bestPosition;
}

io.use((socket, next) => {
    const visitorId = socket.handshake.auth && socket.handshake.auth.visitor_id;
    if (typeof visitorId !== 'string' || !/^hc_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(visitorId)) {
        next(new Error('A valid visitor ID is required.'));
        return;
    }

    socket.data.visitorId = visitorId.toLowerCase();
    next();
});

async function deliverStoredGlow() {
    if (soloGiftDelivered || soloGiftInProgress || !soloUserId || Date.now() - soloSince < SOLO_WAIT_MS) return;
    if (activeUserIds().length !== 1 || activeUserIds()[0] !== soloUserId) return;

    const glowIndex = lightJar.findIndex((glow) => glow.donorId !== soloUserId);
    const hasAnonymousGlow = glowIndex === -1 && lightJarCount > lightJar.length;
    if (glowIndex === -1 && !hasAnonymousGlow) return;

    const targetId = soloUserId;
    const targetSince = soloSince;
    const light = activeLights[targetId];
    if (!light) return;

    soloGiftInProgress = true;
    try {
        const updated = await updateLightJarCount(-1);
        if (!updated) return;
        if (
            soloUserId !== targetId
            || soloSince !== targetSince
            || activeUserIds().length !== 1
            || activeUserIds()[0] !== targetId
            || activeLights[targetId] !== light
        ) {
            await updateLightJarCount(1);
            return;
        }

        if (glowIndex !== -1) lightJar.splice(glowIndex, 1);
        light.brightness = Math.min(2.5, (light.brightness || 1) + 0.8);
        soloGiftDelivered = true;
        emitLights();
        io.emit('solo-light-boost', { targetId });
    } catch (error) {
        console.error('無法更新星光儲蓄罐數量:', error);
    } finally {
        soloGiftInProgress = false;
    }
}

function refreshSoloPresence() {
    const ids = activeUserIds();
    if (ids.length !== 1) {
        if (soloTimer) clearTimeout(soloTimer);
        soloTimer = null;
        soloSince = 0;
        soloUserId = null;
        soloGiftDelivered = false;
        return;
    }

    if (soloUserId === ids[0]) return;

    if (soloTimer) clearTimeout(soloTimer);
    soloUserId = ids[0];
    soloSince = Date.now();
    soloGiftDelivered = false;
    soloTimer = setTimeout(deliverStoredGlow, SOLO_WAIT_MS);
}

io.on('connection', (socket) => {
    console.log('一位新的同行者連線，ID:', socket.id);
    const visitorId = socket.data.visitorId;

    clearResidualTimer(visitorId);
    let sockets = visitorSockets.get(visitorId);
    if (!sockets) {
        sockets = new Set();
        visitorSockets.set(visitorId, sockets);
    }
    sockets.add(socket.id);

    let visitorLight = activeLights[visitorId];
    if (visitorLight) {
        visitorLight.status = 'active';
        delete visitorLight.expiresAt;
    } else {
        visitorLight = {
            id: visitorId,
            ...getLightPosition(),
            status: 'active',
            brightness: 1
        };
        activeLights[visitorId] = visitorLight;
    }
    emitLights();
    socket.emit('light-jar-state', { count: lightJarCount });
    refreshSoloPresence();

    socket.on('click_light', ({ targetId } = {}) => {
        if (!targetId || targetId === visitorId) return;

        const target = activeLights[targetId];
        if (!target) return;

        if (target.status === 'residual') {
            target.brightness = Math.min(2.5, (target.brightness || 0.45) + 0.25);
            target.encouragementCount = (target.encouragementCount || 0) + 1;
            emitLights();
            return;
        }

        io.emit('light_triggered', { fromId: visitorId, targetId });
    });

    socket.on('deposit-light', () => {
        updateLightJarCount(1)
            .then((updated) => {
                if (!updated) return;
                lightJar.push({ donorId: visitorId, createdAt: Date.now() });
                deliverStoredGlow();
            })
            .catch((error) => {
                console.error('無法存入星光儲蓄罐:', error);
            });
    });

    socket.on('disconnect', () => {
        console.log('同行者斷開連線:', socket.id);

        const visitorConnections = visitorSockets.get(visitorId);
        if (visitorConnections) {
            visitorConnections.delete(socket.id);
            if (visitorConnections.size > 0) return;
            visitorSockets.delete(visitorId);
        }

        const light = activeLights[visitorId];
        if (light) {
            light.status = 'residual';
            light.brightness = 0.45;
            light.encouragementCount = light.encouragementCount || 0;
            light.expiresAt = Date.now() + RESIDUAL_GLOW_MS;
            const timer = setTimeout(() => {
                if (activeLights[visitorId] === light && light.status === 'residual' && !visitorSockets.has(visitorId)) {
                    delete activeLights[visitorId];
                    residualTimers.delete(visitorId);
                    emitLights();
                }
            }, RESIDUAL_GLOW_MS);
            residualTimers.set(visitorId, timer);
        }

        emitLights();
        refreshSoloPresence();
    });
});

const PORT = process.env.PORT || 3000;

async function startServer() {
    if (process.env.MONGODB_URI) {
        mongoClient = new MongoClient(process.env.MONGODB_URI);
        await mongoClient.connect();
        stateCollection = mongoClient.db('harbour_corner').collection('app_state');
        const state = await stateCollection.findOneAndUpdate(
            { _id: 'starlight-jar' },
            { $setOnInsert: { count: 0 } },
            { upsert: true, returnDocument: 'after', includeResultMetadata: false }
        );
        if (!state || typeof state.count !== 'number' || state.count < 0) {
            throw new Error('MongoDB 中的星光儲蓄罐數量無效。');
        }
        lightJarCount = state.count;
        console.log('已從 MongoDB 載入星光儲蓄罐數量。');
    } else {
        console.log('未設定 MONGODB_URI，星光儲蓄罐將使用記憶體儲存。');
    }

    server.listen(PORT, () => {
        console.log(`微光港灣病房地圖服務已在 Port ${PORT} 溫暖啟動...`);
    });
}

startServer().catch(async (error) => {
    if (mongoClient) {
        await mongoClient.close().catch((closeError) => {
            console.error('關閉 MongoDB 連線時發生錯誤:', closeError);
        });
    }
    console.error('無法初始化星光儲蓄罐，伺服器未啟動:', error);
    process.exitCode = 1;
});
