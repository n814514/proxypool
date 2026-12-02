const express = require('express');
const cron = require('node-cron');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { Redis } = require('@upstash/redis');
const {
    PROXY_SOURCES,
    ANONYMITY_RANK,
    getEnabledSourceKeys,
    normalizeAnonymity,
    mergeProxyRecords
} = require('./sources');

// ============================================================
// 基础配置与持久化（支持 Upstash Redis 或 Railway Volume DATA_DIR）
// ============================================================
const DATA_DIR = process.env.DATA_DIR || process.cwd();
const DATA_FILE = path.join(DATA_DIR, 'proxy_data.json');
let redis = null;

if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    redis = new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL,
        token: process.env.UPSTASH_REDIS_REST_TOKEN
    });
    console.log('[INFO] 使用 Upstash Redis 存储数据');
} else {
    try {
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }
    } catch (err) {
        console.error(`[WARN] 创建 DATA_DIR 失败 (${DATA_DIR}): ${err.message}`);
    }
    console.log(`[INFO] 未配置 Redis，使用本地文件存储: ${DATA_FILE}`);
}

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// ============================================================
// 运行时状态
// ============================================================
let proxyPool = [];                                // 所有代理
let eliteProxies = [];                             // 存活且快速/良好的高匿/匿名代理
let normalProxies = [];                            // 存活的普通代理
let isUpdating = false;
let isChecking = false;
let updateProgress = { current: 0, total: 0, phase: 'idle' };
let checkProgress = { current: 0, total: 0 };
let lastCheckTime = null;
let lastUpdateTime = null;
let systemLogs = [];
let sourceStats = {};                              // 各渠道抓取状态

function addLog(type, message) {
    const log = `[${new Date().toISOString()}] [${type}] ${message}`;
    console.log(log);
    systemLogs.unshift(log);
    if (systemLogs.length > 200) systemLogs.pop();
}

// ============================================================
// 优质代理筛选配置（均可通过环境变量在 Railway 控制台微调）
// ============================================================
const QUALITY_CONFIG = {
    maxLatency: parseInt(process.env.CHECK_MAX_LATENCY, 10) || 5000,
    fastLatency: parseInt(process.env.CHECK_FAST_LATENCY, 10) || 800,
    goodLatency: parseInt(process.env.CHECK_GOOD_LATENCY, 10) || 1500,
    timeout: parseInt(process.env.CHECK_TIMEOUT, 10) || 2500,
    batchSize: parseInt(process.env.CHECK_BATCH_SIZE, 10) || 200,
    batchDelay: parseInt(process.env.CHECK_BATCH_DELAY, 10) || 20,
    checkEliteOnly: String(process.env.CHECK_ELITE_ONLY || '').toLowerCase() === 'true',
    redisMaxSave: parseInt(process.env.REDIS_MAX_SAVE, 10) || 2500
};

// ============================================================
// 分类与排序辅助函数
// ============================================================
function classifyProxies(list) {
    const aliveList = list.filter(p => p.alive);

    const elite = aliveList
        .filter(p => {
            const anon = normalizeAnonymity(p.anonymity);
            const speedOk = p.speed === 'fast' || p.speed === 'good';
            return speedOk && (anon === 'elite' || anon === 'anonymous');
        })
        .sort((a, b) => {
            const rankDiff = (ANONYMITY_RANK[normalizeAnonymity(b.anonymity)] || 0) -
                             (ANONYMITY_RANK[normalizeAnonymity(a.anonymity)] || 0);
            if (rankDiff !== 0) return rankDiff;
            if (b.quality !== a.quality) return b.quality - a.quality;
            return (a.latency || 99999) - (b.latency || 99999);
        });

    const eliteKeys = new Set(elite.map(p => `${p.ip}:${p.port}`));
    const normal = aliveList.filter(p => !eliteKeys.has(`${p.ip}:${p.port}`));

    return { elite, normal };
}

function compactProxyForRedis(p) {
    return {
        ip: p.ip,
        port: p.port,
        protocol: p.protocol,
        country: p.country,
        anonymity: p.anonymity,
        source: p.source,
        alive: p.alive,
        latency: p.latency,
        quality: p.quality,
        speed: p.speed
    };
}

// ============================================================
// 数据持久化：保存和加载检测结果
// ============================================================
async function saveData() {
    const nowIso = new Date().toISOString();

    if (redis) {
        try {
            // 精简字段并限制条数，避免触发 Upstash 单条 1MB 限制
            const compactData = {
                eliteProxies: eliteProxies.slice(0, QUALITY_CONFIG.redisMaxSave).map(compactProxyForRedis),
                normalProxies: normalProxies.slice(0, QUALITY_CONFIG.redisMaxSave).map(compactProxyForRedis),
                lastCheckTime,
                savedAt: nowIso
            };
            await redis.set('proxy_data', JSON.stringify(compactData));
            addLog('INFO', `数据已保存到 Redis，${compactData.eliteProxies.length} 个高匿代理，${compactData.normalProxies.length} 个普通代理`);
        } catch (err) {
            addLog('ERROR', `保存到 Redis 失败: ${err.message}`);
        }
    } else {
        try {
            const data = {
                proxyPool,
                eliteProxies,
                normalProxies,
                lastCheckTime,
                savedAt: nowIso
            };
            fs.writeFileSync(DATA_FILE, JSON.stringify(data));
            addLog('INFO', `数据已保存到文件，共 ${proxyPool.length} 个代理（高匿 ${eliteProxies.length}）`);
        } catch (err) {
            addLog('ERROR', `保存数据失败: ${err.message}`);
        }
    }
}

async function loadData() {
    if (redis) {
        try {
            const raw = await redis.get('proxy_data');
            if (raw) {
                const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
                eliteProxies = data.eliteProxies || [];
                normalProxies = data.normalProxies || [];
                lastCheckTime = data.lastCheckTime ? new Date(data.lastCheckTime) : null;
                if (proxyPool.length === 0) {
                    proxyPool = [...eliteProxies, ...normalProxies];
                }
                addLog('INFO', `从 Redis 加载数据成功，${eliteProxies.length} 个高匿代理，${normalProxies.length} 个普通代理`);
                return true;
            }
        } catch (err) {
            addLog('ERROR', `从 Redis 加载失败: ${err.message}`);
        }
    }

    try {
        if (fs.existsSync(DATA_FILE)) {
            const raw = fs.readFileSync(DATA_FILE, 'utf-8');
            const data = JSON.parse(raw);
            proxyPool = data.proxyPool || [];
            eliteProxies = data.eliteProxies || [];
            normalProxies = data.normalProxies || [];
            lastCheckTime = data.lastCheckTime ? new Date(data.lastCheckTime) : null;
            addLog('INFO', `从文件加载数据成功，共 ${proxyPool.length} 个代理，${eliteProxies.length} 个高匿代理`);
            return true;
        }
    } catch (err) {
        addLog('ERROR', `加载数据失败: ${err.message}`);
    }
    return false;
}

// ============================================================
// Express 中间件
// ============================================================
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Accept');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }
    next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/', (req, res) => {
    const indexPath = path.join(__dirname, 'public', 'index.html');
    res.sendFile(indexPath, (err) => {
        if (err) {
            console.error('Error sending index.html:', err);
            res.status(500).send('Error loading page.');
        }
    });
});

// Railway 健康检查接口
app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        uptimeSeconds: Math.floor(process.uptime()),
        total: proxyPool.length,
        elite: eliteProxies.length,
        updating: isUpdating,
        checking: isChecking,
        lastUpdateTime,
        lastCheckTime
    });
});

// 安全的调试路由（绝不暴露 process.env 中的密钥/Token）
app.get('/api/debug', (req, res) => {
    const mem = process.memoryUsage();
    res.json({
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.floor(process.uptime()),
        port: PORT,
        redisEnabled: Boolean(redis),
        dataDir: DATA_DIR,
        eliteOnlyMode: String(process.env.ELITE_SOURCES_ONLY || '').toLowerCase() === 'true',
        enabledSources: getEnabledSourceKeys(),
        qualityConfig: QUALITY_CONFIG,
        memoryMB: {
            rss: Math.round(mem.rss / 1024 / 1024),
            heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotal: Math.round(mem.heapTotal / 1024 / 1024)
        }
    });
});

// 查看系统日志
app.get('/api/logs', (req, res) => {
    res.json(systemLogs);
});

// 查看全部代理源状态
app.get('/api/sources', (req, res) => {
    const enabledKeys = new Set(getEnabledSourceKeys());
    const sources = Object.entries(PROXY_SOURCES).map(([key, src]) => ({
        key,
        name: src.name,
        type: src.type,
        eliteOnly: Boolean(src.eliteOnly),
        description: src.description || '',
        enabled: enabledKeys.has(key),
        ...(sourceStats[key] || {
            status: 'pending',
            count: 0,
            eliteCount: 0,
            durationMs: 0,
            lastFetchedAt: null,
            error: null
        })
    }));
    res.json({
        totalSources: sources.length,
        enabledSources: sources.filter(s => s.enabled).length,
        eliteSources: sources.filter(s => s.enabled && s.eliteOnly).length,
        data: sources
    });
});

// 测试单个代理源（兼容全部 13 个源）
app.get('/api/test-source', async (req, res) => {
    const { source } = req.query;
    if (!source || !PROXY_SOURCES[source]) {
        return res.status(400).json({
            error: 'Invalid source key',
            available: Object.keys(PROXY_SOURCES)
        });
    }

    const srcConfig = PROXY_SOURCES[source];
    const started = Date.now();
    const warnings = [];
    try {
        const parsed = await srcConfig.fetch(msg => warnings.push(msg));
        const eliteCount = parsed.filter(p => normalizeAnonymity(p.anonymity) === 'elite').length;
        res.json({
            key: source,
            source: srcConfig.name,
            eliteOnly: Boolean(srcConfig.eliteOnly),
            status: 'success',
            durationMs: Date.now() - started,
            parsedCount: parsed.length,
            eliteCount,
            warnings,
            sample: parsed.slice(0, 5)
        });
    } catch (err) {
        res.status(500).json({
            key: source,
            source: srcConfig.name,
            status: 'error',
            durationMs: Date.now() - started,
            message: err.message
        });
    }
});

// ============================================================
// 从单个源获取代理
// ============================================================
async function fetchFromSource(sourceKey) {
    const source = PROXY_SOURCES[sourceKey];
    const started = Date.now();
    let proxies = [];

    try {
        addLog('INFO', `[${source.name}] 开始获取代理...`);
        proxies = await source.fetch(msg => addLog('WARN', msg));
        const eliteCount = proxies.filter(p => normalizeAnonymity(p.anonymity) === 'elite').length;
        sourceStats[sourceKey] = {
            status: proxies.length > 0 ? 'ok' : 'empty',
            count: proxies.length,
            eliteCount,
            durationMs: Date.now() - started,
            lastFetchedAt: new Date().toISOString(),
            error: null
        };
        addLog('INFO', `[${source.name}] 获取到 ${proxies.length} 个代理（高匿 ${eliteCount} 个，耗时 ${Date.now() - started}ms）`);
    } catch (error) {
        sourceStats[sourceKey] = {
            status: 'error',
            count: 0,
            eliteCount: 0,
            durationMs: Date.now() - started,
            lastFetchedAt: new Date().toISOString(),
            error: error.message
        };
        addLog('ERROR', `[${source.name}] 获取失败: ${error.message}`);
    }

    return proxies;
}

async function fetchProxies() {
    const enabledKeys = getEnabledSourceKeys();
    addLog('INFO', `开始从 ${enabledKeys.length} 个已启用代理源获取数据...`);

    const results = await Promise.all(enabledKeys.map(key => fetchFromSource(key)));
    const allProxies = results.flat();

    addLog('INFO', `总计获取到 ${allProxies.length} 条原始代理记录`);
    return allProxies;
}

// ============================================================
// 检测代理是否存活 (TCP 连通性 + 延迟评分)
// ============================================================
async function checkProxy(proxy) {
    const host = proxy.ip;
    const port = proxy.port;
    const tcpStart = Date.now();

    try {
        await new Promise((resolve, reject) => {
            let settled = false;
            const socket = new net.Socket();
            const finish = (err) => {
                if (settled) return;
                settled = true;
                socket.destroy();
                if (err) reject(err);
                else resolve();
            };

            socket.setTimeout(QUALITY_CONFIG.timeout);
            socket.once('connect', () => finish(null));
            socket.once('error', (err) => finish(err));
            socket.once('timeout', () => finish(new Error('Timeout')));
            socket.connect(port, host);
        });

        const latency = Date.now() - tcpStart;
        if (latency > QUALITY_CONFIG.maxLatency) {
            return { ...proxy, alive: false, latency, error: 'Too slow', last_checked: new Date() };
        }

        let quality = 100;
        if (latency > QUALITY_CONFIG.fastLatency) {
            quality = Math.max(0, 100 - Math.floor((latency - QUALITY_CONFIG.fastLatency) / 25));
        }

        return {
            ...proxy,
            alive: true,
            latency,
            quality,
            speed: latency < QUALITY_CONFIG.fastLatency
                ? 'fast'
                : latency < QUALITY_CONFIG.goodLatency ? 'good' : 'slow',
            last_checked: new Date()
        };
    } catch (e) {
        return { ...proxy, alive: false, latency: 0, quality: 0, speed: 'slow', error: e.message, last_checked: new Date() };
    }
}

// ============================================================
// 更新代理池（智能合并元数据 + 保留已有测活结果）
// ============================================================
async function updatePool() {
    if (isUpdating) return;
    isUpdating = true;
    updateProgress = { current: 0, total: 0, phase: 'fetching' };
    addLog('INFO', '开始更新代理池...');

    try {
        // 缓存上一轮已经检测过的状态，避免 15 分钟刷新时清零延迟与存活信息
        const previousByKey = new Map();
        for (const p of proxyPool) {
            previousByKey.set(`${p.ip}:${p.port}`, p);
        }

        const rawProxies = await fetchProxies();

        // 去重并智能合并元数据（高匿/已知国家优先）
        updateProgress.phase = 'deduplicating';
        const uniqueProxies = new Map();
        for (const p of rawProxies) {
            const key = `${p.ip}:${p.port}`;
            if (!uniqueProxies.has(key)) {
                uniqueProxies.set(key, p);
            } else {
                uniqueProxies.set(key, mergeProxyRecords(uniqueProxies.get(key), p));
            }
        }

        const mergedList = [];
        for (const [key, p] of uniqueProxies.entries()) {
            const prev = previousByKey.get(key);
            if (prev && prev.speed && prev.speed !== 'unknown') {
                mergedList.push({
                    ...p,
                    alive: prev.alive,
                    latency: prev.latency,
                    quality: prev.quality,
                    speed: prev.speed,
                    last_checked: prev.last_checked
                });
            } else {
                mergedList.push({
                    ...p,
                    alive: true,
                    latency: 0,
                    quality: p.anonymity === 'elite' ? 75 : 50,
                    speed: 'unknown',
                    last_checked: null
                });
            }
        }

        // 高匿 & 已知存活代理优先排序
        mergedList.sort((a, b) => {
            const anonDiff = (ANONYMITY_RANK[normalizeAnonymity(b.anonymity)] || 0) -
                             (ANONYMITY_RANK[normalizeAnonymity(a.anonymity)] || 0);
            if (anonDiff !== 0) return anonDiff;
            if (a.alive !== b.alive) return b.alive ? 1 : -1;
            return (b.quality || 0) - (a.quality || 0);
        });

        proxyPool = mergedList;
        updateProgress = { current: proxyPool.length, total: proxyPool.length, phase: 'done' };
        lastUpdateTime = new Date();

        // 若已有已测活代理，同步更新分类列表
        const checkedOnly = proxyPool.filter(p => p.speed !== 'unknown');
        if (checkedOnly.length > 0) {
            const classified = classifyProxies(checkedOnly);
            eliteProxies = classified.elite;
            normalProxies = classified.normal;
        }

        const confirmedElite = proxyPool.filter(p => normalizeAnonymity(p.anonymity) === 'elite').length;
        addLog('INFO', `代理池更新完成！共 ${proxyPool.length} 个唯一代理，其中高匿(elite) ${confirmedElite} 个`);
    } catch (err) {
        addLog('ERROR', `更新代理池异常: ${err.message}`);
    } finally {
        isUpdating = false;
    }
}

// ============================================================
// 后台检测代理存活性（高匿代理优先检测 + 实时增量更新结果）
// ============================================================
async function checkProxies() {
    if (isChecking) return;
    if (proxyPool.length === 0) return;

    isChecking = true;
    const candidates = QUALITY_CONFIG.checkEliteOnly
        ? proxyPool.filter(p => {
            const a = normalizeAnonymity(p.anonymity);
            return a === 'elite' || a === 'anonymous';
        })
        : [...proxyPool];

    // 将高匿 / 匿名代理排到最前面优先检测，让高速匿名列表最快出结果
    candidates.sort((a, b) =>
        (ANONYMITY_RANK[normalizeAnonymity(b.anonymity)] || 0) -
        (ANONYMITY_RANK[normalizeAnonymity(a.anonymity)] || 0)
    );

    checkProgress = { current: 0, total: candidates.length };
    addLog('INFO', `开始检测 ${candidates.length} 个代理（高匿代理优先，并发批次 ${QUALITY_CONFIG.batchSize}）...`);

    try {
        const { batchSize, batchDelay } = QUALITY_CONFIG;
        const checkedProxies = [];

        for (let i = 0; i < candidates.length; i += batchSize) {
            const batch = candidates.slice(i, i + batchSize);
            const results = await Promise.all(batch.map(p => checkProxy(p)));
            checkedProxies.push(...results);
            checkProgress.current = Math.min(i + batchSize, candidates.length);

            // 每检测 5 批实时更新一次高匿代理列表，前端和 API 可立即使用
            const batchIndex = Math.floor(i / batchSize);
            if (batchIndex % 5 === 0) {
                const partial = classifyProxies(checkedProxies);
                if (partial.elite.length > 0) {
                    eliteProxies = partial.elite;
                    normalProxies = partial.normal;
                }
            }
            if (batchIndex % 10 === 0) {
                const pct = Math.round((checkProgress.current / checkProgress.total) * 100);
                console.log(`检测进度: ${checkProgress.current}/${checkProgress.total} (${pct}%)`);
            }

            if (batchDelay > 0) {
                await new Promise(r => setTimeout(r, batchDelay));
            }
        }

        // 将检测结果回写到完整代理池并按质量排序
        const checkedByKey = new Map(checkedProxies.map(p => [`${p.ip}:${p.port}`, p]));
        proxyPool = proxyPool.map(p => checkedByKey.get(`${p.ip}:${p.port}`) || p);

        proxyPool.sort((a, b) => {
            if (a.alive !== b.alive) return b.alive ? 1 : -1;
            const anonDiff = (ANONYMITY_RANK[normalizeAnonymity(b.anonymity)] || 0) -
                             (ANONYMITY_RANK[normalizeAnonymity(a.anonymity)] || 0);
            if (anonDiff !== 0) return anonDiff;
            if ((b.quality || 0) !== (a.quality || 0)) return (b.quality || 0) - (a.quality || 0);
            return (a.latency || 99999) - (b.latency || 99999);
        });

        const finalClassified = classifyProxies(proxyPool.filter(p => p.speed !== 'unknown'));
        eliteProxies = finalClassified.elite;
        normalProxies = finalClassified.normal;

        const aliveCount = proxyPool.filter(p => p.alive && p.speed !== 'unknown').length;
        lastCheckTime = new Date();
        addLog('INFO', `检测完成！${aliveCount} 个存活，${eliteProxies.length} 个高速匿名，${normalProxies.length} 个普通代理`);

        await saveData();
    } catch (err) {
        addLog('ERROR', `检测代理异常: ${err.message}`);
    } finally {
        isChecking = false;
    }
}

// ============================================================
// 启动初始化 & 定时任务
// ============================================================
async function bootstrap() {
    const hasData = await loadData();
    await updatePool();

    if (hasData && eliteProxies.length > 0) {
        addLog('INFO', '已从缓存加载检测结果，跳过首次立即检测');
    } else if (!isChecking && proxyPool.length > 0) {
        addLog('INFO', '代理源加载完毕，开始首次存活检测（高匿优先）...');
        checkProxies();
    }
}

if (require.main === module) {
    bootstrap();

    const updateCron = process.env.UPDATE_CRON || '*/15 * * * *';
    const checkCron = process.env.CHECK_CRON || '0 * * * *';

    cron.schedule(updateCron, () => {
        updatePool();
    });

    cron.schedule(checkCron, () => {
        if (!isChecking && proxyPool.length > 0) {
            addLog('INFO', '定时自动检测开始...');
            checkProxies();
        }
    });
}

// ============================================================
// 通用过滤助手
// ============================================================
function applyQueryFilters(list, query) {
    const { country, protocol, anonymity, source, speed, alive, strict } = query;
    let filtered = list;

    if (country) {
        const c = String(country).trim().toUpperCase();
        filtered = filtered.filter(p => String(p.country || '').toUpperCase() === c);
    }
    if (protocol) {
        const proto = String(protocol).trim().toLowerCase();
        filtered = filtered.filter(p =>
            String(p.protocol || '')
                .toLowerCase()
                .split(/,\s*/)
                .some(tok => tok === proto || tok.includes(proto))
        );
    }
    if (anonymity) {
        const target = normalizeAnonymity(anonymity);
        filtered = filtered.filter(p => normalizeAnonymity(p.anonymity) === target);
    }
    if (strict === 'true' || strict === '1') {
        filtered = filtered.filter(p => normalizeAnonymity(p.anonymity) === 'elite');
    }
    if (source) {
        const src = String(source).trim().toLowerCase();
        filtered = filtered.filter(p => String(p.source || '').toLowerCase().includes(src));
    }
    if (speed) {
        const spd = String(speed).trim().toLowerCase();
        filtered = filtered.filter(p => String(p.speed || '').toLowerCase() === spd);
    }
    if (alive === 'true' || alive === '1') {
        filtered = filtered.filter(p => p.alive === true);
    } else if (alive === 'false' || alive === '0') {
        filtered = filtered.filter(p => p.alive === false);
    }

    return filtered;
}

// ============================================================
// RESTful API 接口
// ============================================================
app.get('/api/proxies', (req, res) => {
    let filtered = applyQueryFilters(proxyPool, req.query);
    if (req.query.limit && req.query.limit !== 'all') {
        const maxLimit = parseInt(req.query.limit, 10);
        if (maxLimit > 0) filtered = filtered.slice(0, maxLimit);
    }

    res.json({
        total: filtered.length,
        updating: isUpdating,
        data: filtered
    });
});

app.post('/api/refresh', (req, res) => {
    if (isUpdating) {
        return res.status(409).json({ message: 'Update already in progress' });
    }
    updatePool();
    res.json({ message: 'Update started' });
});

app.post('/api/check', async (req, res) => {
    if (isChecking) {
        return res.status(409).json({ message: 'Check already in progress' });
    }
    if (proxyPool.length === 0) {
        return res.status(400).json({ message: 'No proxies to check' });
    }
    checkProxies();
    res.json({ message: 'Check started', total: proxyPool.length });
});

app.get('/api/check-progress', (req, res) => {
    res.json({
        checking: isChecking,
        current: checkProgress.current,
        total: checkProgress.total
    });
});

app.get('/api/stats', (req, res) => {
    const countries = [...new Set(proxyPool.map(p => p.country).filter(Boolean))];
    const protocols = [...new Set(proxyPool.flatMap(p => String(p.protocol || '').split(/,\s*/).filter(Boolean)))];
    const sources = [...new Set(proxyPool.flatMap(p => String(p.source || '').split(/,\s*/).filter(Boolean)))];

    let aliveCount = 0;
    let fastCount = 0;
    let goodCount = 0;
    let slowCount = 0;
    const anonymityStats = { elite: 0, anonymous: 0, transparent: 0, unknown: 0 };

    for (const p of proxyPool) {
        if (p.alive) aliveCount++;
        if (p.speed === 'fast') fastCount++;
        else if (p.speed === 'good') goodCount++;
        else if (p.speed === 'slow') slowCount++;
        const a = normalizeAnonymity(p.anonymity);
        anonymityStats[a] = (anonymityStats[a] || 0) + 1;
    }

    const enabledKeys = getEnabledSourceKeys();
    const healthySources = enabledKeys.filter(k => sourceStats[k]?.status === 'ok').length;

    res.json({
        total: proxyPool.length,
        alive: aliveCount,
        elite: eliteProxies.length,
        eliteTotal: anonymityStats.elite,
        normal: normalProxies.length,
        countries,
        protocols,
        sources,
        sourcesCount: enabledKeys.length,
        sourcesHealthy: healthySources,
        anonymityStats,
        updating: isUpdating,
        checking: isChecking,
        updateProgress,
        checkProgress,
        lastUpdateTime,
        lastCheckTime,
        quality: { fast: fastCount, good: goodCount, slow: slowCount }
    });
});

// 获取高速匿名代理 API（默认返回 JSON，支持 ?format=txt 导出）
app.get('/api/elite', (req, res) => {
    const { limit, format } = req.query;
    let filtered = applyQueryFilters(eliteProxies, req.query);

    if (limit !== 'all') {
        const maxLimit = parseInt(limit, 10) || 100;
        filtered = filtered.slice(0, maxLimit);
    }

    if (format === 'txt') {
        const txtContent = filtered.map(p => `${p.ip}:${p.port}`).join('\n');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="elite_proxies_${filtered.length}.txt"`);
        return res.send(txtContent);
    }

    res.json({
        count: filtered.length,
        data: filtered
    });
});

// 获取普通代理 API
app.get('/api/normal', (req, res) => {
    const { limit, format } = req.query;
    let filtered = applyQueryFilters(normalProxies, req.query);

    if (limit !== 'all') {
        const maxLimit = parseInt(limit, 10) || 100;
        filtered = filtered.slice(0, maxLimit);
    }

    if (format === 'txt') {
        const txtContent = filtered.map(p => `${p.ip}:${p.port}`).join('\n');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="normal_proxies_${filtered.length}.txt"`);
        return res.send(txtContent);
    }

    res.json({
        count: filtered.length,
        data: filtered
    });
});

// TXT / JSON 导出 API
app.get('/api/export', (req, res) => {
    const { protocol, anonymity, speed, country, limit, format } = req.query;
    let filtered = applyQueryFilters(proxyPool, req.query);

    if (limit !== 'all') {
        const maxLimit = parseInt(limit, 10) || 100;
        filtered = filtered.slice(0, maxLimit);
    }

    const outputFormat = format || 'txt';
    if (outputFormat === 'json') {
        res.json({
            count: filtered.length,
            data: filtered.map(p => ({
                ip: p.ip,
                port: p.port,
                protocol: p.protocol,
                country: p.country,
                anonymity: p.anonymity,
                source: p.source,
                latency: p.latency,
                quality: p.quality
            }))
        });
    } else {
        const txtContent = filtered.map(p => `${p.ip}:${p.port}`).join('\n');
        let filename = 'proxies';
        if (country) filename += `_${country}`;
        if (anonymity) filename += `_${anonymity}`;
        if (protocol) filename += `_${protocol}`;
        if (speed) filename += `_${speed}`;
        filename += `_${filtered.length}.txt`;

        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(txtContent);
    }
});

// 获取随机代理 API（支持按高匿/国家/协议/速度筛选）
app.get('/api/random', (req, res) => {
    const { count } = req.query;
    const filtered = applyQueryFilters(proxyPool, req.query);

    const num = Math.min(Math.max(parseInt(count, 10) || 1, 1), 50);
    const poolCopy = [...filtered];
    // Fisher-Yates 洗牌，比 sort(random) 更均匀
    for (let i = poolCopy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [poolCopy[i], poolCopy[j]] = [poolCopy[j], poolCopy[i]];
    }
    const selected = poolCopy.slice(0, num);

    if (num === 1 && selected.length > 0) {
        res.json(selected[0]);
    } else {
        res.json({ count: selected.length, data: selected });
    }
});

module.exports = app;

if (require.main === module) {
    const server = app.listen(PORT, HOST, () => {
        console.log(`Server running on http://${HOST}:${PORT}`);
        console.log('============================================================');
        console.log(`已启用代理源 (${getEnabledSourceKeys().length} 个): ${getEnabledSourceKeys().join(', ')}`);
        console.log('API 接口说明:');
        console.log('  GET /health          - Railway 健康检查');
        console.log('  GET /api/sources     - 查看全部代理渠道状态');
        console.log('  GET /api/proxies     - 获取代理列表 (支持 country/protocol/anonymity/source)');
        console.log('  GET /api/elite       - 获取高速高匿代理 (支持 strict=true&format=txt)');
        console.log('  GET /api/stats       - 获取统计信息');
        console.log('  GET /api/export      - 导出代理 (支持 TXT/JSON)');
        console.log('  GET /api/random      - 获取随机代理');
        console.log('  POST /api/refresh    - 手动刷新代理池');
        console.log('  POST /api/check      - 手动触发存活检测');
        console.log('============================================================');
    });

    // Railway 重新部署时优雅关闭
    const gracefulShutdown = (signal) => {
        addLog('INFO', `收到 ${signal}，正在优雅关闭服务...`);
        server.close(() => {
            process.exit(0);
        });
        setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}
