const axios = require('axios');

const DEFAULT_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, text/html;q=0.9, */*;q=0.8'
};

const IPV4_REGEX = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const ANONYMITY_RANK = {
    unknown: 0,
    transparent: 1,
    anonymous: 2,
    elite: 3
};

const COUNTRY_NAME_TO_ISO = {
    'china': 'CN',
    'prc': 'CN',
    'hong kong': 'HK',
    'taiwan': 'TW',
    'macao': 'MO',
    'macau': 'MO',
    'united states': 'US',
    'usa': 'US',
    'united kingdom': 'GB',
    'uk': 'GB',
    'great britain': 'GB',
    'germany': 'DE',
    'france': 'FR',
    'japan': 'JP',
    'singapore': 'SG',
    'south korea': 'KR',
    'korea': 'KR',
    'republic of korea': 'KR',
    'russia': 'RU',
    'russian federation': 'RU',
    'canada': 'CA',
    'netherlands': 'NL',
    'the netherlands': 'NL',
    'brazil': 'BR',
    'india': 'IN',
    'indonesia': 'ID',
    'vietnam': 'VN',
    'viet nam': 'VN',
    'thailand': 'TH',
    'australia': 'AU',
    'poland': 'PL',
    'italy': 'IT',
    'spain': 'ES',
    'sweden': 'SE',
    'switzerland': 'CH',
    'finland': 'FI',
    'norway': 'NO',
    'turkey': 'TR',
    'turkiye': 'TR',
    'ukraine': 'UA',
    'mexico': 'MX',
    'argentina': 'AR',
    'colombia': 'CO',
    'chile': 'CL',
    'peru': 'PE',
    'malaysia': 'MY',
    'philippines': 'PH',
    'bangladesh': 'BD',
    'pakistan': 'PK',
    'south africa': 'ZA',
    'egypt': 'EG',
    'nigeria': 'NG',
    'israel': 'IL',
    'united arab emirates': 'AE',
    'uae': 'AE',
    'saudi arabia': 'SA',
    'iran': 'IR',
    'czechia': 'CZ',
    'czech republic': 'CZ',
    'romania': 'RO',
    'bulgaria': 'BG',
    'hungary': 'HU',
    'austria': 'AT',
    'belgium': 'BE',
    'ireland': 'IE',
    'portugal': 'PT',
    'greece': 'GR',
    'kazakhstan': 'KZ',
    'ecuador': 'EC',
    'venezuela': 'VE',
    'cambodia': 'KH',
    'myanmar': 'MM',
    'nepal': 'NP'
};

function normalizePort(rawPort) {
    const port = parseInt(String(rawPort || '').trim(), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return port;
}

function normalizeAnonymity(raw) {
    if (!raw) return 'unknown';
    const val = String(raw).trim().toLowerCase();
    if (
        val === 'elite' ||
        val === 'elite proxy' ||
        val === 'high' ||
        val === 'high anonymous' ||
        val === 'high anonymity' ||
        val === 'hia' ||
        val === 'h' ||
        val === '4' ||
        val === '高匿'
    ) {
        return 'elite';
    }
    if (
        val === 'anonymous' ||
        val === 'anm' ||
        val === 'a' ||
        val === '3' ||
        val === '匿名' ||
        val === '普匿'
    ) {
        return 'anonymous';
    }
    if (
        val === 'transparent' ||
        val === 'noa' ||
        val === 'n' ||
        val === '1' ||
        val === '2' ||
        val === '透明'
    ) {
        return 'transparent';
    }
    return 'unknown';
}

function normalizeProtocolToken(token) {
    const t = String(token || '').trim().toLowerCase();
    if (t === 'http') return 'Http';
    if (t === 'https' || t === 'ssl') return 'Https';
    if (t === 'socks4' || t === 'socks4a') return 'Socks4';
    if (t === 'socks5' || t === 'socks5h') return 'Socks5';
    return null;
}

function normalizeProtocols(raw) {
    const list = Array.isArray(raw)
        ? raw
        : String(raw || '').split(/[,/|;\s]+/);

    const seen = new Set();
    for (const item of list) {
        const normalized = normalizeProtocolToken(item);
        if (normalized) seen.add(normalized);
    }
    return seen.size > 0 ? Array.from(seen).join(', ') : 'Http';
}

function normalizeCountry(raw) {
    if (!raw) return 'Unknown';
    const cleaned = String(raw).trim();
    if (!cleaned || cleaned.toLowerCase() === 'unknown' || cleaned === '-' || cleaned === 'ZZ') {
        return 'Unknown';
    }
    if (/^[A-Za-z]{2}$/.test(cleaned)) {
        const upper = cleaned.toUpperCase();
        return upper === 'UK' ? 'GB' : upper;
    }
    // 处理类似 "China - Hangzhou" / "United States, CA"
    const primary = cleaned.split(/\s*[-–—,/(]\s*/)[0].trim().toLowerCase();
    if (COUNTRY_NAME_TO_ISO[primary]) {
        return COUNTRY_NAME_TO_ISO[primary];
    }
    const fullLower = cleaned.toLowerCase();
    if (COUNTRY_NAME_TO_ISO[fullLower]) {
        return COUNTRY_NAME_TO_ISO[fullLower];
    }
    return cleaned.length <= 20 ? cleaned : 'Unknown';
}

function makeProxy({ ip, port, protocol, country = 'Unknown', anonymity = 'unknown', speed = 0, source = 'unknown' }) {
    let cleanIp = String(ip || '').trim();
    let cleanPort = normalizePort(port);

    // 兼容部分上游将 "ip:port" 放在 ip 字段中的情况（如 Sunny9577）
    if (!cleanPort && cleanIp.includes(':')) {
        const parts = cleanIp.split(':');
        if (parts.length === 2) {
            cleanIp = parts[0].trim();
            cleanPort = normalizePort(parts[1]);
        }
    }

    if (!IPV4_REGEX.test(cleanIp) || !cleanPort) return null;

    return {
        ip: cleanIp,
        port: cleanPort,
        protocol: normalizeProtocols(protocol),
        country: normalizeCountry(country),
        anonymity: normalizeAnonymity(anonymity),
        speed: Number.isFinite(Number(speed)) ? Number(speed) : 0,
        source
    };
}

function parseTextProxies(text, protocol, options = {}) {
    if (typeof text !== 'string') return [];
    const {
        anonymity = 'unknown',
        country = 'Unknown',
        source = 'text'
    } = options;

    const results = [];
    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;

        // 兼容 scheme://ip:port 和 ip:port
        const match = line.match(/^(?:(https?|socks4a?|socks5h?):\/\/)?(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})\b/i);
        if (!match) continue;

        const detectedProto = match[1] ? match[1] : protocol;
        const proxy = makeProxy({
            ip: match[2],
            port: match[3],
            protocol: detectedProto,
            country,
            anonymity,
            source
        });
        if (proxy) results.push(proxy);
    }
    return results;
}

function mergeProxyRecords(existing, incoming) {
    // 合并协议（去重）
    const protoSet = new Set([
        ...existing.protocol.split(/,\s*/).filter(Boolean),
        ...incoming.protocol.split(/,\s*/).filter(Boolean)
    ]);

    // 保留更高匿名度标签 (elite > anonymous > transparent > unknown)
    const existingRank = ANONYMITY_RANK[normalizeAnonymity(existing.anonymity)] ?? 0;
    const incomingRank = ANONYMITY_RANK[normalizeAnonymity(incoming.anonymity)] ?? 0;
    const anonymity = incomingRank > existingRank
        ? normalizeAnonymity(incoming.anonymity)
        : normalizeAnonymity(existing.anonymity);

    // 保留已知国家
    const country = existing.country && existing.country !== 'Unknown'
        ? existing.country
        : (incoming.country || 'Unknown');

    // 合并来源列表（最多保留 3 个来源名称）
    const sourceSet = new Set([
        ...String(existing.source || '').split(/,\s*/).filter(Boolean),
        ...String(incoming.source || '').split(/,\s*/).filter(Boolean)
    ]);
    const source = Array.from(sourceSet).slice(0, 3).join(', ');

    return {
        ...existing,
        protocol: Array.from(protoSet).join(', ') || existing.protocol,
        country,
        anonymity,
        source
    };
}

async function httpGet(url, timeout = 15000) {
    const response = await axios.get(url, {
        timeout,
        headers: DEFAULT_HEADERS,
        validateStatus: status => status >= 200 && status < 300
    });
    return response.data;
}

// ============================================================
// 解析 Free-Proxy-List.net / SSLProxies.org / Socks-Proxy.net HTML 表格
// ============================================================
function parseFreeProxyListHtml(html, sourceName, defaultProtocol) {
    if (typeof html !== 'string') return [];
    const results = [];

    const tbodies = [...html.matchAll(/<tbody>([\s\S]*?)<\/tbody>/gi)];
    for (const tb of tbodies) {
        const rows = [...tb[1].matchAll(/<tr>([\s\S]*?)<\/tr>/gi)];
        if (rows.length <= 10) continue; // 跳过顶部概览小表格

        for (const row of rows) {
            const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
                .map(c => c[1].replace(/<[^>]+>/g, '').trim());
            if (cells.length < 5) continue;

            // 只保留高匿 (Elite)
            const hasElite = cells.some(c => /^elite(\s+proxy)?$/i.test(c));
            if (!hasElite) continue;

            // 解析 IP 和 Port（兼容 "IP:Port" 单列 或 IP/Port 分列）
            let ip = null;
            let port = null;
            const ipPortMatch = cells[0].match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/);
            if (ipPortMatch) {
                ip = ipPortMatch[1];
                port = ipPortMatch[2];
            } else if (IPV4_REGEX.test(cells[0]) && /^\d{1,5}$/.test(cells[1])) {
                ip = cells[0];
                port = cells[1];
            }
            if (!ip || !port) continue;

            // 提取 ISO 2位国家代码
            const countryCell = cells.find((c, idx) => idx > 0 && /^[A-Z]{2}$/.test(c)) || 'Unknown';

            // 识别协议
            const protoCell = cells.find(c => /^(HTTP|HTTPS|SOCKS4|SOCKS5)$/i.test(c));
            let protocol = protoCell || defaultProtocol;
            // 如果是 HTTP 页面且 Https 列为 Yes，同时标注 Https
            const yesIdx = cells.findIndex(c => /^yes$/i.test(c));
            if (protocol.toLowerCase() === 'http' && yesIdx !== -1 && defaultProtocol !== 'Socks5') {
                protocol = 'Http, Https';
            }

            const proxy = makeProxy({
                ip,
                port,
                protocol,
                country: countryCell,
                anonymity: 'elite',
                source: sourceName
            });
            if (proxy) results.push(proxy);
        }
    }

    return results;
}

// ============================================================
// 解析 Spys.me 官方列表 (IP:Port CC-Anonymity(N/A/H)[-S])
// 仅保留 -H (High Anonymity / 高匿)
// ============================================================
function parseSpysMeText(text, isSocks, sourceName) {
    if (typeof text !== 'string') return [];
    const results = [];
    const lines = text.split(/\r?\n/);

    for (const rawLine of lines) {
        const line = rawLine.trim();
        // 例: 45.195.104.6:80 CO-H! +  或  103.165.126.65:8080 ID-H-S -
        const match = line.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})\s+([A-Z]{2})-([NAH])!?(-S)?\b/);
        if (!match) continue;

        const [, ip, port, country, anonCode, sslFlag] = match;
        if (anonCode !== 'H') continue; // 只要高匿 (H = High Anonymity)

        const protocol = isSocks ? 'Socks5' : (sslFlag ? 'Http, Https' : 'Http');
        const proxy = makeProxy({
            ip,
            port,
            protocol,
            country,
            anonymity: 'elite',
            source: sourceName
        });
        if (proxy) results.push(proxy);
    }
    return results;
}

// ============================================================
// 全部代理源配置（3 个原有源 + 10 个新增高匿源）
// ============================================================
const PROXY_SOURCES = {
    // ---------- 原有代理源 ----------
    freeproxy: {
        name: 'FreeProxy',
        type: 'json',
        eliteOnly: false,
        description: 'CharlesPikachu/freeproxy 全量 JSON 代理源',
        url: 'https://raw.githubusercontent.com/CharlesPikachu/freeproxy/master/proxies.json',
        async fetch() {
            const data = await httpGet(this.url);
            if (!data || !Array.isArray(data.data)) return [];
            return data.data
                .map(p => makeProxy({
                    ip: p.ip,
                    port: p.port,
                    protocol: p.protocol,
                    country: p.country,
                    anonymity: p.anonymity,
                    speed: p.speed,
                    source: this.name
                }))
                .filter(Boolean);
        }
    },

    openproxylist: {
        name: 'OpenProxyList',
        type: 'text',
        eliteOnly: false,
        description: 'roosterkid/openproxylist HTTPS/SOCKS4/SOCKS5 代理源',
        urls: [
            { url: 'https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt', protocol: 'Https' },
            { url: 'https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS4_RAW.txt', protocol: 'Socks4' },
            { url: 'https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt', protocol: 'Socks5' }
        ],
        async fetch(logError) {
            const out = [];
            for (const item of this.urls) {
                try {
                    const text = await httpGet(item.url);
                    out.push(...parseTextProxies(text, item.protocol, { source: this.name }));
                } catch (err) {
                    logError?.(`[${this.name}] 获取 ${item.protocol} 失败: ${err.message}`);
                }
            }
            return out;
        }
    },

    proxyScraper: {
        name: 'ProxyScraper',
        type: 'text',
        eliteOnly: false,
        description: 'zebbern/Proxy-Scraper HTTP/SOCKS4/SOCKS5 代理源',
        urls: [
            { url: 'https://raw.githubusercontent.com/zebbern/Proxy-Scraper/main/http.txt', protocol: 'Http' },
            { url: 'https://raw.githubusercontent.com/zebbern/Proxy-Scraper/main/socks4.txt', protocol: 'Socks4' },
            { url: 'https://raw.githubusercontent.com/zebbern/Proxy-Scraper/main/socks5.txt', protocol: 'Socks5' }
        ],
        async fetch(logError) {
            const out = [];
            for (const item of this.urls) {
                try {
                    const text = await httpGet(item.url);
                    out.push(...parseTextProxies(text, item.protocol, { source: this.name }));
                } catch (err) {
                    logError?.(`[${this.name}] 获取 ${item.protocol} 失败: ${err.message}`);
                }
            }
            return out;
        }
    },

    // ---------- 新增高匿（Elite）代理渠道 ----------
    proxyscrapeElite: {
        name: 'ProxyScrape-Elite',
        type: 'api',
        eliteOnly: true,
        description: 'ProxyScrape v4 官方高匿代理 API（全球 60+ 国家含中国，实时存活验证）',
        url: 'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&proxy_format=protocolipport&format=json&anonymity=elite',
        async fetch() {
            const data = await httpGet(this.url, 15000);
            const list = Array.isArray(data?.proxies) ? data.proxies : [];
            return list
                .filter(p => p.alive !== false)
                .map(p => {
                    const protocols = [p.protocol || 'http'];
                    if (p.ssl && String(p.protocol).toLowerCase() === 'http') {
                        protocols.push('https');
                    }
                    return makeProxy({
                        ip: p.ip,
                        port: p.port,
                        protocol: protocols,
                        country: p.ip_data?.countryCode || 'Unknown',
                        anonymity: p.anonymity || 'elite',
                        speed: Math.round(p.timeout || p.average_timeout || 0),
                        source: this.name
                    });
                })
                .filter(Boolean);
        }
    },

    geonodeElite: {
        name: 'GeoNode-Elite',
        type: 'api',
        eliteOnly: true,
        description: 'GeoNode 官方高匿代理 API（按最近检测排序取前 3 页 + 中国区高匿专项）',
        urls: [
            'https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc&anonymityLevel=elite',
            'https://proxylist.geonode.com/api/proxy-list?limit=500&page=2&sort_by=lastChecked&sort_type=desc&anonymityLevel=elite',
            'https://proxylist.geonode.com/api/proxy-list?limit=500&page=3&sort_by=lastChecked&sort_type=desc&anonymityLevel=elite',
            'https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc&anonymityLevel=elite&country=CN'
        ],
        async fetch(logError) {
            const out = [];
            const responses = await Promise.allSettled(this.urls.map(u => httpGet(u, 15000)));
            responses.forEach((res, idx) => {
                if (res.status !== 'fulfilled') {
                    logError?.(`[${this.name}] 第 ${idx + 1} 个分页请求失败: ${res.reason?.message}`);
                    return;
                }
                const items = Array.isArray(res.value?.data) ? res.value.data : [];
                for (const p of items) {
                    const proxy = makeProxy({
                        ip: p.ip,
                        port: p.port,
                        protocol: p.protocols || 'http',
                        country: p.country || 'Unknown',
                        anonymity: p.anonymityLevel || 'elite',
                        speed: Math.round(p.latency || p.responseTime || 0),
                        source: this.name
                    });
                    if (proxy) out.push(proxy);
                }
            });
            return out;
        }
    },

    proxiflyElite: {
        name: 'Proxifly-Elite',
        type: 'json',
        eliteOnly: true,
        description: 'proxifly/free-proxy-list 高匿过滤（每 5 分钟自动更新）',
        urls: [
            'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json',
            'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/all/data.json'
        ],
        async fetch() {
            let data = null;
            let lastErr = null;
            for (const url of this.urls) {
                try {
                    data = await httpGet(url, 15000);
                    if (Array.isArray(data)) break;
                } catch (err) {
                    lastErr = err;
                }
            }
            if (!Array.isArray(data)) {
                throw lastErr || new Error('Invalid Proxifly JSON response');
            }
            return data
                .filter(p => normalizeAnonymity(p.anonymity) === 'elite')
                .map(p => {
                    const protocols = [p.protocol || 'http'];
                    if (p.https && String(p.protocol).toLowerCase() === 'http') {
                        protocols.push('https');
                    }
                    return makeProxy({
                        ip: p.ip,
                        port: p.port,
                        protocol: protocols,
                        country: p.geolocation?.country || 'Unknown',
                        anonymity: 'elite',
                        source: this.name
                    });
                })
                .filter(Boolean);
        }
    },

    proxyFreeElite: {
        name: 'ProxyFree-Elite',
        type: 'json',
        eliteOnly: true,
        description: 'proxy-free/free-proxy-list 高匿代理（每 30 分钟更新，HTTP/SOCKS4/SOCKS5）',
        url: 'https://raw.githubusercontent.com/proxy-free/free-proxy-list/main/proxies.json',
        async fetch() {
            const data = await httpGet(this.url, 15000);
            const list = Array.isArray(data?.proxies) ? data.proxies : [];
            return list
                .filter(p => normalizeAnonymity(p.anonymity) === 'elite')
                .map(p => makeProxy({
                    ip: p.ip,
                    port: p.port,
                    protocol: p.protocol || 'http',
                    country: p.country_code || p.country || 'Unknown',
                    anonymity: 'elite',
                    source: this.name
                }))
                .filter(Boolean);
        }
    },

    sunny9577Elite: {
        name: 'Sunny9577-Elite',
        type: 'json',
        eliteOnly: true,
        description: 'Sunny9577 Proxy Scraper 高匿 HTTP/HTTPS 代理（含国内城市高匿节点）',
        url: 'https://sunny9577.github.io/proxy-scraper/proxies.json',
        async fetch() {
            const data = await httpGet(this.url, 15000);
            if (!Array.isArray(data)) return [];
            return data
                .filter(p => normalizeAnonymity(p.anonymity) === 'elite')
                .map(p => makeProxy({
                    ip: p.ip,
                    port: p.port,
                    protocol: p.type || 'Http, Https',
                    country: p.country || 'Unknown',
                    anonymity: 'elite',
                    source: this.name
                }))
                .filter(Boolean);
        }
    },

    vakhovElite: {
        name: 'Vakhov-HighAnon',
        type: 'json',
        eliteOnly: true,
        description: 'vakhov/fresh-proxy-list Level-4 顶级高匿代理（含中国及全球多协议节点）',
        url: 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/proxylist.json',
        async fetch() {
            const data = await httpGet(this.url, 15000);
            if (!Array.isArray(data)) return [];
            return data
                .filter(p => String(p.anon) === '4')
                .map(p => {
                    const protocols = [];
                    if (String(p.http) === '1') protocols.push('http');
                    if (String(p.ssl) === '1') protocols.push('https');
                    if (String(p.socks4) === '1') protocols.push('socks4');
                    if (String(p.socks5) === '1') protocols.push('socks5');
                    return makeProxy({
                        ip: p.ip,
                        port: p.port,
                        protocol: protocols.length > 0 ? protocols : 'http',
                        country: p.country_code || p.country_name || 'Unknown',
                        anonymity: 'elite',
                        speed: Math.round(Number(p.delay) || 0),
                        source: this.name
                    });
                })
                .filter(Boolean);
        }
    },

    clearProxy: {
        name: 'ClearProxy-Checked',
        type: 'json',
        eliteOnly: true,
        description: 'ClearProxy 实测高匿/匿名代理（剔除透明代理，HTTP/SOCKS4/SOCKS5）',
        urls: [
            { url: 'https://raw.githubusercontent.com/ClearProxy/checked-proxy-list/main/http/json/all.json', protocol: 'Http' },
            { url: 'https://raw.githubusercontent.com/ClearProxy/checked-proxy-list/main/socks4/json/all.json', protocol: 'Socks4' },
            { url: 'https://raw.githubusercontent.com/ClearProxy/checked-proxy-list/main/socks5/json/all.json', protocol: 'Socks5' }
        ],
        async fetch(logError) {
            const out = [];
            for (const item of this.urls) {
                try {
                    const data = await httpGet(item.url, 15000);
                    if (!Array.isArray(data)) continue;
                    for (const p of data) {
                        const anon = normalizeAnonymity(p.anonymity);
                        if (anon !== 'elite' && anon !== 'anonymous') continue;
                        const proxy = makeProxy({
                            ip: p.ip,
                            port: p.port,
                            protocol: p.protocol || item.protocol,
                            country: p.country_code || p.country || 'Unknown',
                            anonymity: anon,
                            speed: Math.round(Number(p.speed_ms) || 0),
                            source: this.name
                        });
                        if (proxy) out.push(proxy);
                    }
                } catch (err) {
                    logError?.(`[${this.name}] 获取 ${item.protocol} 失败: ${err.message}`);
                }
            }
            return out;
        }
    },

    spysMeElite: {
        name: 'SpysMe-HighAnon',
        type: 'text',
        eliteOnly: true,
        description: 'Spys.me 官方高匿(-H)实时 Feed（HTTP/HTTPS/SOCKS5，每小时更新）',
        urls: [
            { url: 'https://spys.me/proxy.txt', isSocks: false },
            { url: 'https://spys.me/socks.txt', isSocks: true }
        ],
        async fetch(logError) {
            const out = [];
            for (const item of this.urls) {
                try {
                    const text = await httpGet(item.url, 15000);
                    out.push(...parseSpysMeText(text, item.isSocks, this.name));
                } catch (err) {
                    logError?.(`[${this.name}] 获取 ${item.url} 失败: ${err.message}`);
                }
            }
            return out;
        }
    },

    freeProxyListNet: {
        name: 'FreeProxyList-Elite',
        type: 'html',
        eliteOnly: true,
        description: 'Free-Proxy-List / SSLProxies / Socks-Proxy 秒级更新高匿表格',
        urls: [
            { url: 'https://free-proxy-list.net/', protocol: 'Http' },
            { url: 'https://www.sslproxies.org/', protocol: 'Https' },
            { url: 'https://www.socks-proxy.net/', protocol: 'Socks5' }
        ],
        async fetch(logError) {
            const out = [];
            const results = await Promise.allSettled(this.urls.map(item => httpGet(item.url, 15000)));
            results.forEach((res, idx) => {
                const item = this.urls[idx];
                if (res.status !== 'fulfilled') {
                    logError?.(`[${this.name}] 获取 ${item.url} 失败: ${res.reason?.message}`);
                    return;
                }
                out.push(...parseFreeProxyListHtml(res.value, this.name, item.protocol));
            });
            return out;
        }
    },

    proxyListDownloadElite: {
        name: 'ProxyListDownload-Elite',
        type: 'api',
        eliteOnly: true,
        description: 'Proxy-List.download 官方高匿(anon=elite) API（HTTP/HTTPS/SOCKS4/SOCKS5）',
        urls: [
            { url: 'https://www.proxy-list.download/api/v1/get?type=http&anon=elite', protocol: 'Http' },
            { url: 'https://www.proxy-list.download/api/v1/get?type=https&anon=elite', protocol: 'Https' },
            { url: 'https://www.proxy-list.download/api/v1/get?type=socks4&anon=elite', protocol: 'Socks4' },
            { url: 'https://www.proxy-list.download/api/v1/get?type=socks5&anon=elite', protocol: 'Socks5' }
        ],
        async fetch(logError) {
            const out = [];
            const results = await Promise.allSettled(this.urls.map(item => httpGet(item.url, 15000)));
            results.forEach((res, idx) => {
                const item = this.urls[idx];
                if (res.status !== 'fulfilled') {
                    logError?.(`[${this.name}] 获取 ${item.protocol} 失败: ${res.reason?.message}`);
                    return;
                }
                out.push(...parseTextProxies(String(res.value || ''), item.protocol, {
                    anonymity: 'elite',
                    source: this.name
                }));
            });
            return out;
        }
    }
};

function getEnabledSourceKeys() {
    const disabled = new Set(
        (process.env.DISABLED_SOURCES || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
    );
    const eliteOnlyMode = String(process.env.ELITE_SOURCES_ONLY || '').toLowerCase() === 'true';

    return Object.keys(PROXY_SOURCES).filter(key => {
        if (disabled.has(key)) return false;
        if (eliteOnlyMode && !PROXY_SOURCES[key].eliteOnly) return false;
        return true;
    });
}

module.exports = {
    PROXY_SOURCES,
    ANONYMITY_RANK,
    getEnabledSourceKeys,
    parseTextProxies,
    normalizeAnonymity,
    normalizeCountry,
    normalizeProtocols,
    mergeProxyRecords
};
