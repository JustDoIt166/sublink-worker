const PATH_LENGTH = 7;
const FNV_32_OFFSET_BASIS = 0x811c9dc5;
const FNV_32_PRIME = 0x01000193;

// 自定义的字符串前缀检查函数
export function checkStartsWith(str, prefix) {
	if (str === undefined || str === null || prefix === undefined || prefix === null) {
		return false;
	}
	str = String(str);
	prefix = String(prefix);
	return str.slice(0, prefix.length) === prefix;
}


// Base64 编码函数
export function encodeBase64(input) {
	const encoder = new TextEncoder();
	const utf8Array = encoder.encode(input);
	let binaryString = '';
	for (const byte of utf8Array) {
		binaryString += String.fromCharCode(byte);
	}
	return base64FromBinary(binaryString);
}

// Base64 解码函数
export function decodeBase64(input) {
	const binaryString = base64ToBinary(input);
	const bytes = new Uint8Array(binaryString.length);
	for (let i = 0; i < binaryString.length; i++) {
		bytes[i] = binaryString.charCodeAt(i);
	}
	const decoder = new TextDecoder();
	return decoder.decode(bytes);
}

// 将二进制字符串转换为 Base64（编码）
export function base64FromBinary(binaryString) {
	const base64Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
	let base64String = '';
	let padding = '';

	const remainder = binaryString.length % 3;
	if (remainder > 0) {
		padding = '='.repeat(3 - remainder);
		binaryString += '\0'.repeat(3 - remainder);
	}

	for (let i = 0; i < binaryString.length; i += 3) {
		const bytes = [
			binaryString.charCodeAt(i),
			binaryString.charCodeAt(i + 1),
			binaryString.charCodeAt(i + 2)
		];
		const base64Index1 = bytes[0] >> 2;
		const base64Index2 = ((bytes[0] & 3) << 4) | (bytes[1] >> 4);
		const base64Index3 = ((bytes[1] & 15) << 2) | (bytes[2] >> 6);
		const base64Index4 = bytes[2] & 63;

		base64String += base64Chars[base64Index1] +
			base64Chars[base64Index2] +
			base64Chars[base64Index3] +
			base64Chars[base64Index4];
	}

	return base64String.slice(0, base64String.length - padding.length) + padding;
}

// 将 Base64 转换为二进制字符串（解码）
export function base64ToBinary(base64String) {
	const base64Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
	let binaryString = '';
	base64String = base64String.replace(/=+$/, ''); // 去掉末尾的 '='

	for (let i = 0; i < base64String.length; i += 4) {
		const bytes = [
			base64Chars.indexOf(base64String[i]),
			base64Chars.indexOf(base64String[i + 1]),
			base64Chars.indexOf(base64String[i + 2]),
			base64Chars.indexOf(base64String[i + 3])
		];
		const byte1 = (bytes[0] << 2) | (bytes[1] >> 4);
		const byte2 = ((bytes[1] & 15) << 4) | (bytes[2] >> 2);
		const byte3 = ((bytes[2] & 3) << 6) | bytes[3];

		if (bytes[1] !== -1) binaryString += String.fromCharCode(byte1);
		if (bytes[2] !== -1) binaryString += String.fromCharCode(byte2);
		if (bytes[3] !== -1) binaryString += String.fromCharCode(byte3);
	}

	return binaryString;
}

export function tryDecodeSubscriptionLines(input, { decodeUriComponent = false } = {}) {
	if (typeof input !== 'string') {
		return input;
	}

	const trimmed = input.trim();
	if (trimmed === '') {
		return trimmed;
	}

	const splitIfMultiple = (value) => {
		if (typeof value !== 'string') {
			return value;
		}

		const normalized = value.replace(/\r\n/g, '\n');
		const segments = normalized
			.split('\n')
			.map(segment => segment.trim())
			.filter(segment => segment !== '');

		if (segments.length > 1 && segments.some(segment => segment.includes('://'))) {
			return segments;
		}

		return normalized.trim();
	};

	const directResult = splitIfMultiple(trimmed);
	if (Array.isArray(directResult)) {
		return directResult;
	}
	if (typeof directResult === 'string' && directResult.includes('://')) {
		return directResult;
	}

	try {
		let decoded = decodeBase64(trimmed);
		if (decodeUriComponent && decoded.includes('%')) {
			const hasProtocolScheme = decoded.includes('://');
			if (!hasProtocolScheme) {
				try {
					decoded = decodeURIComponent(decoded);
				} catch (_) {
					// ignore URI decode errors and fall back to the decoded string
				}
			}
		}

		const decodedResult = splitIfMultiple(decoded);
		if (Array.isArray(decodedResult)) {
			return decodedResult;
		}
		if (typeof decodedResult === 'string' && decodedResult.includes('://')) {
			return decodedResult;
		}
	} catch (_) {
		// ignore decoding errors and return the original trimmed input
	}

	return trimmed;
}

export function groupProxiesByCountry(proxies, { getName } = {}) {
	const extractor = typeof getName === 'function'
		? getName
		: (proxy) => {
			if (proxy == null) return undefined;
			if (typeof proxy === 'string') {
				return proxy;
			}
			if (typeof proxy === 'object') {
				return proxy.name ?? proxy.tag ?? proxy.id ?? proxy.ps;
			}
			return undefined;
		};

	const normalizeName = (value) => {
		if (typeof value !== 'string') {
			return undefined;
		}
		const trimmed = value.trim();
		if (!trimmed) {
			return undefined;
		}
		const eqIndex = trimmed.indexOf('=');
		if (eqIndex > -1) {
			const beforeEq = trimmed.slice(0, eqIndex).trim();
			if (beforeEq) {
				return beforeEq;
			}
		}
		return trimmed;
	};

	const grouped = {};
	if (!Array.isArray(proxies) || proxies.length === 0) {
		return grouped;
	}

	proxies.forEach(proxy => {
		const rawName = extractor(proxy);
		const proxyName = normalizeName(rawName);
		if (!proxyName) {
			return;
		}
		const countryInfo = parseCountryFromNodeName(proxyName);
		if (!countryInfo) {
			return;
		}
		const { name } = countryInfo;
		if (!grouped[name]) {
			grouped[name] = { ...countryInfo, proxies: [] };
		}
		grouped[name].proxies.push(proxyName);
	});

	return grouped;
}

export function createStableProviderName(url) {
	if (typeof url !== 'string' || url.trim() === '') {
		throw new Error('Provider URL must be a non-empty string');
	}

	const normalizedUrl = url.trim();
	let hash = FNV_32_OFFSET_BASIS;
	for (let i = 0; i < normalizedUrl.length; i++) {
		hash ^= normalizedUrl.charCodeAt(i);
		hash = Math.imul(hash, FNV_32_PRIME);
	}

	return `_auto_provider_${(hash >>> 0).toString(36)}`;
}

export function deepCopy(obj) {
	if (obj === null || typeof obj !== 'object') {
		return obj;
	}
	if (Array.isArray(obj)) {
		return obj.map(item => deepCopy(item));
	}
	const newObj = {};
	for (const key in obj) {
		if (Object.prototype.hasOwnProperty.call(obj, key)) {
			newObj[key] = deepCopy(obj[key]);
		}
	}
	return newObj;
}

export function generateWebPath(length = PATH_LENGTH) {
	const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
	let result = ''
	for (let i = 0; i < length; i++) {
		result += characters.charAt(Math.floor(Math.random() * characters.length))
	}
	return result
}

export function parseServerInfo(serverInfo) {
	if (!serverInfo || typeof serverInfo !== 'string') {
		return { host: null, port: null };
	}
	let host, port;
	if (serverInfo.startsWith('[')) {
		const closeBracketIndex = serverInfo.indexOf(']');
		host = serverInfo.slice(1, closeBracketIndex);
		port = serverInfo.slice(closeBracketIndex + 2); // +2 to skip ']:'
	} else {
		const lastColonIndex = serverInfo.lastIndexOf(':');
		host = serverInfo.slice(0, lastColonIndex);
		port = serverInfo.slice(lastColonIndex + 1);
	}
	return { host, port: parseInt(port) };
}

export function parseUrlParams(url) {
	const schemeSeparatorIndex = url.indexOf('://');
	const rest = schemeSeparatorIndex >= 0 ? url.slice(schemeSeparatorIndex + 3) : url;
	const fragmentIndex = rest.indexOf('#');
	const beforeFragment = fragmentIndex >= 0 ? rest.slice(0, fragmentIndex) : rest;
	const queryIndex = beforeFragment.indexOf('?');
	const addressPart = queryIndex >= 0 ? beforeFragment.slice(0, queryIndex) : beforeFragment;
	const paramsOnly = queryIndex >= 0 ? beforeFragment.slice(queryIndex + 1) : '';
	const searchParams = new URLSearchParams(paramsOnly);
	const params = Object.fromEntries(searchParams.entries());

	let name = fragmentIndex >= 0 ? rest.slice(fragmentIndex + 1) : '';
	try {
		name = decodeURIComponent(name);
	} catch (error) { };

	return { addressPart, params, name };
}

export function createTlsConfig(params, transportType) {
	let tls = { enabled: false };
	if (params.security && params.security !== 'none') {
		tls = {
			enabled: true,
			server_name: params.sni || params.host,
			insecure: parseInsecureParam(params),
		};
		if (params.alpn) {
			let alpn = parseArray(params.alpn);
			if (transportType === 'ws') {
				alpn = alpn.filter(p => p === 'http/1.1');
				if (alpn.length === 0) alpn = ['http/1.1'];
			}
			tls.alpn = alpn;
		}
		if (params.fp) {
			tls.utls = {
				enabled: true,
				fingerprint: params.fp,
			};
		}
		if (params.security === 'reality') {
			const supportX25519Mlkem768 = parseBool(params['support-x25519mlkem768']);
			tls.reality = {
				enabled: true,
				public_key: params.pbk,
				short_id: params.sid,
				...(supportX25519Mlkem768 !== undefined ? { support_x25519mlkem768: supportX25519Mlkem768 } : {}),
			};
		}
		if (params.ech) {
			const echHost = params.ech.split('+')[0];
			const ech = { enabled: true };
			if (echHost && echHost !== (params.sni || params.host)) {
				ech.query_server_name = echHost;
			}
			tls.ech = ech;
		}
	}
	return tls;
}

// xhttp modes mihomo accepts; anything else falls back to `auto`, which is also
// Xray's own default when the link omits `mode`.
const XHTTP_MODES = new Set(['auto', 'packet-up', 'stream-up', 'stream-one']);

/**
 * Normalize an xhttp transport into the `{ type, path, host, mode }` shape the
 * builders consume.
 * Both parsers (share link and Clash YAML) feed the same downstream code, so the
 * mode whitelist lives here instead of being duplicated per entry point.
 * @param {{path?: string, host?: string, mode?: string, headers?: object}} fields
 * @returns {{type: string, path: string|undefined, host: string|undefined, mode: string, headers?: object}}
 */
export function buildXhttpTransport(fields = {}) {
	const normalizedMode = typeof fields.mode === 'string' ? fields.mode.trim().toLowerCase() : '';
	const transport = {
		type: 'xhttp',
		path: fields.path ?? undefined,
		host: fields.host ?? undefined,
		mode: XHTTP_MODES.has(normalizedMode) ? normalizedMode : 'auto',
	};
	if (fields.headers && Object.keys(fields.headers).length > 0) {
		transport.headers = fields.headers;
	}
	const options = normalizeXhttpOptions(fields.options || fields.extra);
	if (Object.keys(options).length > 0) transport.options = options;
	return transport;
}

const XHTTP_OPTION_KEYS = [
	'no-grpc-header', 'x-padding-bytes', 'x-padding-obfs-mode', 'x-padding-key',
	'x-padding-header', 'x-padding-placement', 'x-padding-method', 'uplink-http-method',
	'session-placement', 'session-key', 'session-table', 'session-length', 'seq-placement',
	'seq-key', 'uplink-data-placement', 'uplink-data-key', 'uplink-chunk-size',
	'sc-max-each-post-bytes', 'sc-min-posts-interval-ms'
];

function mapXhttpReuseSettings(value) {
	if (!value || typeof value !== 'object') return undefined;
	const fields = {
		maxConcurrency: 'max-concurrency',
		maxConnections: 'max-connections',
		cMaxReuseTimes: 'c-max-reuse-times',
		hMaxRequestTimes: 'h-max-request-times',
		hMaxReusableSecs: 'h-max-reusable-secs',
		hKeepAlivePeriod: 'h-keep-alive-period'
	};
	const result = {};
	for (const [source, target] of Object.entries(fields)) {
		if (value[source] !== undefined) result[target] = value[source];
		if (value[target] !== undefined) result[target] = value[target];
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function mapXhttpDownloadSettings(value) {
	if (!value || typeof value !== 'object') return undefined;
	const xhttp = value.xhttpSettings || {};
	const tls = value.tlsSettings || {};
	const result = {
		...(value.address !== undefined ? { server: value.address } : {}),
		...(value.port !== undefined ? { port: value.port } : {}),
		...(value.security !== undefined ? { tls: value.security !== 'none' } : {}),
		...(tls.serverName !== undefined ? { servername: tls.serverName } : {}),
		...(tls.fingerprint !== undefined ? { 'client-fingerprint': tls.fingerprint } : {}),
		...(Array.isArray(tls.alpn) ? { alpn: tls.alpn } : {}),
		...(xhttp.path !== undefined ? { path: xhttp.path } : {}),
		...(xhttp.host !== undefined ? { host: xhttp.host } : {}),
		...(xhttp.headers !== undefined ? { headers: xhttp.headers } : {}),
	};
	const reuse = mapXhttpReuseSettings(value.xmux || xhttp.xmux);
	if (reuse) result['reuse-settings'] = reuse;
	return Object.keys(result).length > 0 ? result : undefined;
}

function normalizeXhttpOptions(value = {}) {
	if (!value || typeof value !== 'object') {
		if (typeof value !== 'string') return {};
		try { value = JSON.parse(value); } catch { return {}; }
	}
	const result = {};
	for (const key of XHTTP_OPTION_KEYS) {
		if (value[key] !== undefined) result[key] = value[key];
	}
	if (value.xPaddingBytes !== undefined) result['x-padding-bytes'] = value.xPaddingBytes;
	const reuse = mapXhttpReuseSettings(value.xmux || value['reuse-settings']);
	if (reuse) result['reuse-settings'] = reuse;
	const download = mapXhttpDownloadSettings(value.downloadSettings || value['download-settings']);
	if (download) result['download-settings'] = download;
	return result;
}

// Xray renamed `tcp` to `raw`, and links often omit `type` entirely; all of
// them mean "no transport layer", not a transport with an empty type.
const PLAIN_TCP_TYPES = new Set([undefined, '', 'tcp', 'raw']);

// `splithttp` is the pre-rename spelling of `xhttp`.
const TRANSPORT_ALIASES = { splithttp: 'xhttp' };

export function createTransportConfig(params) {
	const rawType = typeof params.type === 'string' ? params.type.trim().toLowerCase() : params.type;
	if (PLAIN_TCP_TYPES.has(rawType)) return undefined;
	// xhttp (Xray's splithttp) is its own transport, not the legacy HTTP
	// obfuscation. Folding it into `http` dropped path/host/mode and produced a
	// `network: http` node that cannot connect to an xhttp-only server.
	const type = TRANSPORT_ALIASES[rawType] ?? rawType;

	if (type === 'xhttp') {
		return buildXhttpTransport({
			...params,
			extra: params.extra
		});
	}

	const config = {
		type,
		path: params.path ?? undefined,
	};

	if (params.host) {
		if (type === 'http') {
			config.host = [params.host];
		} else if (type === 'httpupgrade') {
			config.host = params.host;
		} else {
			config.headers = { Host: params.host };
		}
	}

	if (type === 'grpc') {
		config.service_name = params.serviceName ?? undefined;
	}

	if (type === 'http') {
		config.method = params.method || 'PUT';
	}

	return config;
}

// Share links spell the flag several ways and send it as a string, so "0" must
// stay false instead of disabling certificate verification.
const INSECURE_PARAM_KEYS = ['insecure', 'allowInsecure', 'allow_insecure', 'skip-cert-verify'];
export function parseInsecureParam(params = {}) {
	return INSECURE_PARAM_KEYS.some(key => parseBool(params[key]) === true);
}

// uTLS fingerprint from a share link's `fp`; undefined leaves the client default.
export function createUtlsConfig(fingerprint) {
	return fingerprint ? { enabled: true, fingerprint } : undefined;
}

// Parse boolean value from various formats
export function parseBool(value, fallback = undefined) {
	if (value === undefined || value === null) return fallback;
	if (typeof value === 'boolean') return value;
	const lowered = String(value).toLowerCase();
	if (lowered === 'true' || lowered === '1') return true;
	if (lowered === 'false' || lowered === '0') return false;
	return fallback;
}

// Parse number value safely
export function parseMaybeNumber(value) {
	if (value === undefined || value === null) return undefined;
	const num = Number(value);
	return Number.isNaN(num) ? undefined : num;
}

// Parse comma-separated string to array
export function parseArray(value) {
	if (!value) return undefined;
	if (Array.isArray(value)) return value;
	return String(value)
		.split(',')
		.map(entry => entry.trim())
		.filter(entry => entry.length > 0);
}

export const COUNTRY_DATA = {
	'HK': { name: 'Hong Kong', emoji: '🇭🇰', aliases: ['香港', 'Hong Kong', 'HK'] },
	'TW': { name: 'Taiwan', emoji: '🇹🇼', aliases: ['台湾', 'Taiwan', 'TW'] },
	'JP': { name: 'Japan', emoji: '🇯🇵', aliases: ['日本', 'Japan', 'JP'] },
	'KR': { name: 'Korea', emoji: '🇰🇷', aliases: ['韩国', 'Korea', 'KR'] },
	'SG': { name: 'Singapore', emoji: '🇸🇬', aliases: ['新加坡', 'Singapore', 'SG'] },
	'US': { name: 'United States', emoji: '🇺🇸', aliases: ['美国', 'United States', 'US'] },
	'GB': { name: 'United Kingdom', emoji: '🇬🇧', aliases: ['英国', 'United Kingdom', 'UK', 'GB'] },
	'DE': { name: 'Germany', emoji: '🇩🇪', aliases: ['德国', 'Germany'] },
	'FR': { name: 'France', emoji: '🇫🇷', aliases: ['法国', 'France'] },
	'RU': { name: 'Russia', emoji: '🇷🇺', aliases: ['俄罗斯', 'Russia'] },
	'CA': { name: 'Canada', emoji: '🇨🇦', aliases: ['加拿大', 'Canada'] },
	'AU': { name: 'Australia', emoji: '🇦🇺', aliases: ['澳大利亚', 'Australia'] },
	'IN': { name: 'India', emoji: '🇮🇳', aliases: ['印度', 'India'] },
	'BR': { name: 'Brazil', emoji: '🇧🇷', aliases: ['巴西', 'Brazil'] },
	'ZA': { name: 'South Africa', emoji: '🇿🇦', aliases: ['南非', 'South Africa'] },
	'AR': { name: 'Argentina', emoji: '🇦🇷', aliases: ['阿根廷', 'Argentina'] },
	'TR': { name: 'Turkey', emoji: '🇹🇷', aliases: ['土耳其', 'Turkey'] },
	'NL': { name: 'Netherlands', emoji: '🇳🇱', aliases: ['荷兰', 'Netherlands'] },
	'CH': { name: 'Switzerland', emoji: '🇨🇭', aliases: ['瑞士', 'Switzerland'] },
	'SE': { name: 'Sweden', emoji: '🇸🇪', aliases: ['瑞典', 'Sweden'] },
	'IT': { name: 'Italy', emoji: '🇮🇹', aliases: ['意大利', 'Italy'] },
	'ES': { name: 'Spain', emoji: '🇪🇸', aliases: ['西班牙', 'Spain'] },
	'IE': { name: 'Ireland', emoji: '🇮🇪', aliases: ['爱尔兰', 'Ireland'] },
	'MY': { name: 'Malaysia', emoji: '🇲🇾', aliases: ['马来西亚', 'Malaysia'] },
	'TH': { name: 'Thailand', emoji: '🇹🇭', aliases: ['泰国', 'Thailand'] },
	'VN': { name: 'Vietnam', emoji: '🇻🇳', aliases: ['越南', 'Vietnam'] },
	'PH': { name: 'Philippines', emoji: '🇵🇭', aliases: ['菲律宾', 'Philippines'] },
	'ID': { name: 'Indonesia', emoji: '🇮🇩', aliases: ['印度尼西亚', 'Indonesia'] },
	'NZ': { name: 'New Zealand', emoji: '🇳🇿', aliases: ['新西兰', 'New Zealand'] },
	'AE': { name: 'United Arab Emirates', emoji: '🇦🇪', aliases: ['阿联酋', 'United Arab Emirates'] },
};

export function parseCountryFromNodeName(nodeName) {
	// Build patterns sorted by length descending so longer aliases match first
	// (e.g. "Indonesia" before "India", "United States" before "US").
	// Short aliases (<=3 chars, all ASCII, e.g. US, UK, HK) get \b word boundaries
	// to prevent false positives like "plus" matching "US".
	const allEntries = Object.values(COUNTRY_DATA).flatMap(c =>
		c.aliases.map(alias => ({ alias, escaped: alias.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') }))
	);
	allEntries.sort((a, b) => b.alias.length - a.alias.length);

	const patterns = allEntries.map(({ alias, escaped }) => {
		if (alias.length <= 3 && /^[A-Za-z]+$/.test(alias)) {
			return `\\b${escaped}\\b`;
		}
		return escaped;
	});

	const regex = new RegExp(patterns.join('|'), 'i');
	const match = nodeName.match(regex);

	if (match) {
		const matchedAlias = match[0];
		for (const code in COUNTRY_DATA) {
			if (COUNTRY_DATA[code].aliases.some(alias => alias.toLowerCase() === matchedAlias.toLowerCase())) {
				return { code, ...COUNTRY_DATA[code] };
			}
		}
	}

	return null;
}

// Build a mihomo proxy-group `filter` regex matching node names of one country.
// Mirrors the classification patterns in parseCountryFromNodeName (same escaping
// and \b rules) so runtime filtering agrees with build-time grouping; the flag
// emoji is added because mihomo filters raw names, which often carry it.
export function buildCountryNameFilter({ emoji, aliases } = {}) {
	const patterns = (aliases || []).map(alias => {
		const escaped = alias.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
		if (alias.length <= 3 && /^[A-Za-z]+$/.test(alias)) {
			return `\\b${escaped}\\b`;
		}
		return escaped;
	});
	if (emoji) {
		patterns.push(emoji);
	}
	if (patterns.length === 0) {
		return null;
	}
	return `(?i)${patterns.join('|')}`;
}
