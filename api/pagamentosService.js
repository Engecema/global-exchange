const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Carrega variáveis de ambiente caso ainda não carregadas
try {
  require('dotenv').config();
  require('dotenv').config({ path: path.resolve(process.cwd(), '.env') });
  require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
} catch {}

// Reutiliza mTLS, locks atômicos e OAuth2 Pix v2 (App 306867 · Contrato 99069) em ./pixService
const pixService = require('./pixService');
const {
  createBBAgent,
  getMtlsDiagnostics,
  getBBConfig,
  requestBBOAuthTokenDetailed,
  resolvePixBaseUrl,
  normalizeBBEnvironment,
  sanitizeGwAppKey,
  withGxDataLock,
} = pixService;

const BB_PAG_APPLICATION_ID = '306867';
const BB_PAG_APPLICATION_NAME = 'GX PIX28 I99069';
const GX_OPERATOR_NAME = 'Global Exchange';
const BB_PIX_LINKED_API_NAME = 'Pix (V2) · App I99069';

const ALLOWED_BB_PIX_HOSTS = new Set([
  'api-pix.bb.com.br',
  'api.bb.com.br',
  'api.hm.bb.com.br',
  'api-pix.hm.bb.com.br',
]);

function cleanEnvString(val) {
  if (val === undefined || val === null) return '';
  return String(val)
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/[\r\n\t]/g, '');
}

function cleanEnvCredential(val) {
  if (val === undefined || val === null) return '';
  return String(val)
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/[\r\n\t\s]/g, '');
}

function maskGwAppKeyInUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(String(rawUrl));
    if (parsed.searchParams.has('gw-dev-app-key')) {
      parsed.searchParams.set('gw-dev-app-key', '***');
    }
    return parsed.toString();
  } catch {
    return String(rawUrl).replace(/(gw-dev-app-key=)[^&]+/gi, '$1***');
  }
}

function resolveGxWithdrawEndpoint() {
  const explicitWithdrawUrl = cleanEnvString(process.env.GX_PIX_WITHDRAW_URL || '');
  const baseUrl = cleanEnvString(process.env.GX_API_URL || '');
  const withdrawPath = cleanEnvString(process.env.GX_PIX_WITHDRAW_PATH || '/pix/withdraw') || '/pix/withdraw';

  const rawCandidate =
    explicitWithdrawUrl ||
    (baseUrl
      ? `${baseUrl.replace(/\/+$/, '')}${withdrawPath.startsWith('/') ? withdrawPath : `/${withdrawPath}`}`
      : '');

  if (!rawCandidate) {
    return {
      configured: false,
      endpoint: '',
      error: 'Variáveis GX_API_URL / GX_PIX_WITHDRAW_URL não configuradas no servidor (endpoint HTTPS real obrigatório).',
    };
  }

  try {
    const parsed = new URL(rawCandidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        configured: false,
        endpoint: '',
        error: `Protocolo inválido em GX_PIX_WITHDRAW_URL/GX_API_URL (${parsed.protocol}). Somente endpoints HTTPS/HTTP reais são permitidos.`,
      };
    }
    if (parsed.protocol === 'http:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return {
        configured: false,
        endpoint: '',
        error: 'Endpoint Global Exchange externo deve usar HTTPS seguro.',
      };
    }
    return {
      configured: true,
      endpoint: parsed.toString(),
      error: null,
    };
  } catch {
    return {
      configured: false,
      endpoint: '',
      error: 'Formato inválido para GX_API_URL / GX_PIX_WITHDRAW_URL.',
    };
  }
}

function resolvePixV2E2EBaseUrl(isHomolog) {
  const officialBase = resolvePixBaseUrl(isHomolog);
  if (isHomolog) return officialBase;

  const rawOverride = cleanEnvString(
    process.env.BB_PIX_E2E_URL || process.env.BB_PIX_API_URL || process.env.BB_PIX_BASE_URL
  );
  if (!rawOverride) return officialBase;

  try {
    const cleaned = rawOverride.replace(/^(https?:\/\/)+/i, 'https://');
    const parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return officialBase;
    }
    const host = parsed.hostname.toLowerCase();
    const effectiveHost = host === 'bb.com.br' || host === 'www.bb.com.br' ? 'api-pix.bb.com.br' : host;
    if (!ALLOWED_BB_PIX_HOSTS.has(effectiveHost) && !effectiveHost.endsWith('.bb.com.br')) {
      return officialBase;
    }
    let cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/' || cleanPath === '/pix') {
      cleanPath = '/pix/v2';
    }
    cleanPath = cleanPath.replace(/\/pix\/?$/i, '');
    if (!cleanPath) cleanPath = '/pix/v2';
    return `https://${effectiveHost}${cleanPath}`;
  } catch {
    return officialBase;
  }
}

function getPagamentosConfig() {
  const bbCfg = getBBConfig();
  const environment = normalizeBBEnvironment(bbCfg.env || process.env.BB_ENV || 'production');
  const isHomolog = environment === 'homologation';
  const pixBaseUrl = resolvePixV2E2EBaseUrl(isHomolog);

  const clientId = cleanEnvCredential(bbCfg.clientId);
  const clientSecret = cleanEnvCredential(bbCfg.clientSecret);
  const gwAppKey = sanitizeGwAppKey(bbCfg.gwAppKey || process.env.BB_PIX_GW_APP_KEY, true);
  const pixGwAppKey = sanitizeGwAppKey(process.env.BB_PIX_GW_APP_KEY || bbCfg.gwAppKey, true);

  const gxResolved = resolveGxWithdrawEndpoint();
  const gxApiKey = cleanEnvCredential(process.env.GX_API_KEY);
  const gxApiToken = cleanEnvCredential(process.env.GX_API_TOKEN);
  const gxApiSecret = cleanEnvCredential(process.env.GX_API_SECRET);
  const gxClientId = cleanEnvCredential(process.env.GX_CLIENT_ID);
  const gxClientSecret = cleanEnvCredential(process.env.GX_CLIENT_SECRET);

  const hasGxApiUrl = Boolean(gxResolved.configured && gxResolved.endpoint);
  const hasGxApiCredentials = Boolean(
    gxApiKey || gxApiToken || gxApiSecret || (gxClientId && gxClientSecret)
  );
  const gxReady = Boolean(hasGxApiUrl && hasGxApiCredentials);

  const mtlsDiag = getMtlsDiagnostics ? getMtlsDiagnostics({ environment }) : null;
  const hasMtlsCert = !isHomolog && Boolean(mtlsDiag?.hasClientCert || mtlsDiag?.loadedInAgent || cleanEnvString(process.env.BB_MTLS_CERT));
  const hasMtlsKey = !isHomolog && Boolean(mtlsDiag?.hasClientKey || mtlsDiag?.loadedInAgent || cleanEnvString(process.env.BB_MTLS_KEY));

  return {
    applicationId: bbCfg.applicationId || BB_PAG_APPLICATION_ID,
    applicationName: bbCfg.applicationName || BB_PAG_APPLICATION_NAME,
    operatorName: GX_OPERATOR_NAME,
    apiName: BB_PIX_LINKED_API_NAME,
    environment,
    isHomolog,
    oauthUrl: bbCfg.oauthUrl,
    scope: bbCfg.scope || 'cob.write cob.read pix.write pix.read',
    pixBaseUrl,
    e2eEndpointTemplate: `${pixBaseUrl}/pix/{e2eid}`,
    transferEndpoint: gxResolved.endpoint,
    gxWithdrawEndpoint: gxResolved.endpoint,
    gxEndpointError: gxResolved.error,
    gxApiKey,
    gxApiToken,
    gxApiSecret,
    gxClientId,
    gxClientSecret,
    hasGxApiUrl,
    hasGxApiKey: Boolean(gxApiKey),
    hasGxApiToken: Boolean(gxApiToken),
    hasGxClientId: Boolean(gxClientId),
    hasGxClientSecret: Boolean(gxClientSecret),
    hasGxApiCredentials,
    gxReady,
    clientId,
    clientSecret,
    gwAppKey,
    pixGwAppKey,
    hasClientId: Boolean(clientId),
    hasClientSecret: Boolean(clientSecret),
    hasGwAppKey: Boolean(gwAppKey),
    hasPixGwAppKey: Boolean(pixGwAppKey),
    hasMtlsCert,
    hasMtlsKey,
    mtls: mtlsDiag,
  };
}

function getPublicPagamentosStatus() {
  const cfg = getPagamentosConfig();
  const mtlsLoadedInAgent = !cfg.isHomolog && Boolean(cfg.mtls?.loadedInAgent);
  const mtlsKeypairValid = !cfg.isHomolog && Boolean(cfg.mtls?.keypairValid);
  const mtlsReady = cfg.isHomolog || Boolean(mtlsLoadedInAgent && !cfg.mtls?.certExpired);
  const bbQueryReady = Boolean(cfg.hasClientId && cfg.hasClientSecret && cfg.hasGwAppKey && mtlsReady);

  return {
    success: true,
    architecture: 'GLOBAL_EXCHANGE_DIRECT_AND_BB_PIX_V2',
    applicationId: cfg.applicationId || BB_PAG_APPLICATION_ID,
    applicationName: cfg.applicationName || BB_PAG_APPLICATION_NAME,
    operatorName: GX_OPERATOR_NAME,
    apiName: cfg.apiName,
    environment: cfg.environment,
    scope: cfg.scope,
    oauthUrl: cfg.oauthUrl,
    transferEndpoint: cfg.transferEndpoint,
    gxWithdrawEndpoint: cfg.gxWithdrawEndpoint,
    pixE2eQueryEndpoint: cfg.e2eEndpointTemplate,
    webhookPath: '/api/webhook/pix',
    hasGxApiUrl: cfg.hasGxApiUrl,
    hasGxApiKey: cfg.hasGxApiKey,
    hasGxApiToken: cfg.hasGxApiToken,
    hasGxClientId: cfg.hasGxClientId,
    hasGxClientSecret: cfg.hasGxClientSecret,
    hasGxApiCredentials: cfg.hasGxApiCredentials,
    gxReady: cfg.gxReady,
    gxEndpointError: cfg.gxEndpointError,
    hasClientId: cfg.hasClientId,
    hasClientSecret: cfg.hasClientSecret,
    hasGwAppKey: cfg.hasGwAppKey,
    hasPixGwAppKey: cfg.hasPixGwAppKey,
    hasMtlsCert: cfg.hasMtlsCert,
    hasMtlsKey: cfg.hasMtlsKey,
    mtlsLoadedInAgent,
    mtlsKeypairValid,
    mtlsStatus: cfg.mtls?.eCnpjA1Status || (cfg.isHomolog ? 'IGNORED_IN_HOMOLOGATION' : 'MISSING'),
    mtlsChainCertCount: Number(cfg.mtls?.chainCertCount || 0),
    mtlsReorderedLeafFirst: Boolean(cfg.mtls?.reorderedLeafFirst),
    mtlsTlsError: cfg.isHomolog ? null : (cfg.mtls?.tlsError || null),
    mtlsTlsErrorCode: cfg.isHomolog ? null : (cfg.mtls?.tlsErrorCode || null),
    bbQueryReady,
    ready: Boolean(cfg.gxReady && bbQueryReady),
    engecemaAccountIsolated: true,
    isolationMode: 'INDIVIDUAL_CLIENT_GX_NO_ENGECEMA_ESCROW',
  };
}

function getDataFilePath() {
  if (process.env.GX_DATA_FILE) {
    const custom = path.isAbsolute(process.env.GX_DATA_FILE)
      ? process.env.GX_DATA_FILE
      : path.resolve(process.cwd(), process.env.GX_DATA_FILE);
    const dir = path.dirname(custom);
    if (!fs.existsSync(dir)) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    }
    if (fs.existsSync(custom)) return custom;
  }
  return path.join(__dirname, '..', 'data', 'gx-data.json');
}

function readGxData() {
  try {
    const dataPath = getDataFilePath();
    if (fs.existsSync(dataPath)) {
      return JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    }
  } catch (e) {
    console.error('[Global Exchange Pix] Erro ao ler gx-data.json:', e?.message);
  }
  return { clients: [], movements: [], financialTransactions: [], ledger: [] };
}

function writeGxDataAtomic(data) {
  const dataPath = getDataFilePath();
  const dir = path.dirname(dataPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${dataPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, dataPath);
}

function sanitizeText(val, maxLen = 40) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 .,:;_@/+-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function inferPixKeyDescriptor(rawKey, declaredType) {
  const key = String(rawKey || '').trim();
  const declared = String(declaredType || '').trim().toLowerCase();

  if (!key) {
    return { valid: false, error: 'Chave Pix do favorecido é obrigatória para disparo de saque.' };
  }

  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (declared === 'random' || declared === 'evp' || declared === 'aleatoria' || uuidRegex.test(key)) {
    return { valid: true, keyType: 'EVP', normalizedKey: key };
  }

  if (declared === 'email' || key.includes('@')) {
    const cleanEmail = key.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return { valid: false, error: 'Chave Pix de e-mail em formato inválido.' };
    }
    return { valid: true, keyType: 'EMAIL', normalizedKey: cleanEmail };
  }

  const digits = key.replace(/\D/g, '');
  const looksLikePhone =
    declared === 'phone' ||
    declared === 'telefone' ||
    declared === 'celular' ||
    key.startsWith('+');

  if (looksLikePhone) {
    let nationalDigits = digits;
    if (nationalDigits.startsWith('55') && (nationalDigits.length === 12 || nationalDigits.length === 13)) {
      nationalDigits = nationalDigits.slice(2);
    }
    if (nationalDigits.length !== 10 && nationalDigits.length !== 11) {
      return { valid: false, error: 'Chave Pix de telefone deve conter DDD + número (10 ou 11 dígitos).' };
    }
    return {
      valid: true,
      keyType: 'TELEFONE',
      normalizedKey: `+55${nationalDigits}`,
    };
  }

  if (declared === 'cnpj' || digits.length === 14) {
    if (digits.length !== 14) {
      return { valid: false, error: 'Chave Pix CNPJ deve conter 14 dígitos.' };
    }
    return { valid: true, keyType: 'CNPJ', normalizedKey: digits };
  }

  if (declared === 'cpf' || digits.length === 11) {
    if (digits.length !== 11) {
      return { valid: false, error: 'Chave Pix CPF deve conter 11 dígitos.' };
    }
    return { valid: true, keyType: 'CPF', normalizedKey: digits };
  }

  return {
    valid: false,
    error: 'Não foi possível identificar o tipo da chave Pix informada (CPF, CNPJ, E-mail, Telefone ou Chave Aleatória EVP).',
  };
}

function resolveClientOriginMetadata(params = {}, existingMov = null, clients = []) {
  const rawEmail = String(params.clientEmail || existingMov?.clientEmail || '').trim().toLowerCase();
  const rawId = String(params.clientId || existingMov?.clientId || rawEmail || '').trim();
  const matchedClient = Array.isArray(clients)
    ? clients.find(
        (c) =>
          (rawEmail && String(c?.email || '').trim().toLowerCase() === rawEmail) ||
          (rawId && (String(c?.id || '').trim() === rawId || String(c?.tagId || '').trim() === rawId))
      )
    : null;

  const clientName = String(
    params.recipientName ||
    params.clientName ||
    existingMov?.clientName ||
    matchedClient?.name ||
    rawEmail ||
    'Cliente Global Exchange'
  ).trim();
  const clientEmail = rawEmail || String(matchedClient?.email || '').trim().toLowerCase();
  const clientId = String(matchedClient?.id || existingMov?.clientId || rawId || clientEmail || 'CONTA_INDIVIDUAL_GX').trim();
  const clientDocument = String(
    params.recipientDoc ||
    params.clientDocument ||
    existingMov?.clientDocument ||
    matchedClient?.document ||
    ''
  ).trim();

  const docDigits = clientDocument.replace(/\D/g, '');
  const declaredType = String(params.accountType || existingMov?.accountType || '').trim().toUpperCase();
  const accountType =
    declaredType === 'PJ' || docDigits.length === 14
      ? 'PJ'
      : declaredType === 'PF' || docDigits.length === 11
      ? 'PF'
      : 'PF/PJ';

  const docOrAccount = clientDocument || clientId || clientEmail || 'Conta Individual';
  const holderLabel = `${clientName} · ${docOrAccount}`;
  const origemConta = `Conta Individual Cliente Global Exchange (${accountType} - ${holderLabel})`;

  return {
    clientId,
    clientEmail,
    clientName,
    clientDocument,
    accountType,
    holderLabel,
    origemConta,
  };
}

function isValidEndToEndId(rawVal) {
  const val = String(rawVal || '').trim();
  return /^E[A-Za-z0-9]{20,40}$/i.test(val) || /^[A-Za-z0-9]{25,40}$/.test(val);
}

function extractEndToEndId(data) {
  if (!data || typeof data !== 'object') return '';
  const candidates = [
    data.endToEndId,
    data.e2eId,
    data.e2eid,
    data.e2e,
    data.endToEnd,
    data.idEndToEnd,
    data.pix?.endToEndId,
    data.pix?.e2eId,
    data.data?.endToEndId,
    data.data?.e2eId,
    data.transfer?.endToEndId,
    data.transaction?.endToEndId,
    data.result?.endToEndId,
    Array.isArray(data.pix) ? data.pix[0]?.endToEndId : '',
  ];

  for (const cand of candidates) {
    const cleaned = String(cand || '').trim();
    if (isValidEndToEndId(cleaned)) {
      return cleaned;
    }
  }
  return '';
}

function extractBBErrorDetail(data, rawText, httpStatus) {
  const parts = [];
  if (data && typeof data === 'object') {
    if (Array.isArray(data.erros)) {
      data.erros.forEach((e) => {
        const msg = e?.mensagem || e?.message || e?.codigo;
        if (msg) parts.push(String(msg));
      });
    }
    if (Array.isArray(data.mensagens)) {
      data.mensagens.forEach((m) => {
        const msg = m?.texto || m?.mensagem || m?.message || m;
        if (msg) parts.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
      });
    }
    const directCand =
      data.detail ||
      data.message ||
      data.error_description ||
      data.mensagem ||
      data.error;
    if (directCand) parts.push(String(directCand));
  }
  const unique = Array.from(new Set(parts.map((s) => s.trim()).filter(Boolean)));
  if (unique.length > 0) return unique.join(' · ').slice(0, 500);
  if (rawText && String(rawText).trim()) return String(rawText).trim().slice(0, 300);
  return `HTTP ${httpStatus}`;
}

function executeHttpOrHttpsRequest({ url, method = 'GET', headers = {}, body = null, agent = undefined, timeoutMs = 15000 }) {
  const parsedUrl = new URL(url);
  const isHttps = parsedUrl.protocol === 'https:';
  const client = isHttps ? https : http;
  const requestPath = `${parsedUrl.pathname}${parsedUrl.search}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    timer = setTimeout(() => {
      const timeoutErr = new Error(`Tempo limite de ${Math.round(timeoutMs / 1000)}s excedido comunicando com ${parsedUrl.hostname}.`);
      timeoutErr.code = 'ETIMEDOUT';
      timeoutErr.statusCode = 504;
      if (req) {
        try { req.destroy(timeoutErr); } catch {}
      }
      finishReject(timeoutErr);
    }, timeoutMs);

    try {
      const reqOptions = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80),
        path: requestPath,
        method,
        headers,
      };
      if (isHttps && agent) {
        reqOptions.agent = agent;
      }

      req = client.request(reqOptions, (res) => {
        let rawBody = '';
        res.on('data', (chunk) => {
          rawBody += chunk;
        });
        res.on('end', () => {
          let parsedJson = null;
          try {
            parsedJson = rawBody ? JSON.parse(rawBody) : null;
          } catch {
            parsedJson = null;
          }
          finishResolve({
            statusCode: Number(res.statusCode) || 500,
            data: parsedJson,
            raw: rawBody,
            headers: res.headers,
          });
        });
      });

      req.setTimeout(timeoutMs, () => {
        const timeoutErr = new Error(`Tempo limite excedido aguardando ${parsedUrl.hostname}.`);
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.statusCode = 504;
        try { req.destroy(timeoutErr); } catch {}
        finishReject(timeoutErr);
      });

      req.on('error', (err) => finishReject(err));
      if (body) {
        req.write(body);
      }
      req.end();
    } catch (syncErr) {
      finishReject(syncErr);
    }
  });
}

function sanitizeOAuthResponseForClient(data) {
  if (!data || typeof data !== 'object') return data;
  const clone = { ...data };
  if (clone.access_token) {
    clone.access_token = '***TOKEN_OBTIDO_COM_SUCESSO***';
  }
  return clone;
}

/**
 * Testa autenticação OAuth 2.0 + mTLS do App 306867 (GX PIX28 I99069 · Pix V2 · Contrato 99069)
 */
async function requestPagamentosOAuthToken(customScope) {
  const cfg = getPagamentosConfig();
  const targetScope =
    typeof customScope === 'string' && customScope.trim()
      ? customScope.trim()
      : (cfg.scope || 'cob.write cob.read pix.write pix.read');

  const res = await requestBBOAuthTokenDetailed(targetScope, {
    environment: cfg.environment,
  });

  return {
    success: Boolean(res.success),
    statusCode: res.statusCode || (res.success ? 200 : 400),
    httpStatus: res.httpStatus || res.statusCode || (res.success ? 200 : 400),
    access_token: res.access_token || '',
    hasAccessToken: Boolean(res.access_token),
    token_type: res.token_type || 'Bearer',
    expires_in: res.expires_in ?? null,
    applicationId: cfg.applicationId || '306867',
    applicationName: cfg.applicationName || 'GX PIX28 I99069',
    operatorName: GX_OPERATOR_NAME,
    apiName: cfg.apiName || BB_PIX_LINKED_API_NAME,
    oauthUrl: res.oauthUrl || cfg.oauthUrl,
    scope: res.scope || targetScope,
    scopeOmitted: !targetScope,
    bbResponse: sanitizeOAuthResponseForClient(res.bbResponse),
    raw: res.raw || '',
    message: res.message,
  };
}

/**
 * ETAPA 1 — SAÍDA REAL VIA API GLOBAL EXCHANGE (CONTA INDIVIDUAL DO CLIENTE, SEM ESCROW ENGECEMA)
 * Nunca utiliza endpoints simulados (`local://`) e nunca fabrica endToEndId fictício (`E00000000...`).
 */
async function executeGlobalExchangePixWithdraw(params = {}) {
  const cfg = getPagamentosConfig();
  const cleanTxid = String(params.txid || '').trim();
  const dataSnapshot = readGxData();

  let existingMov = null;
  if (cleanTxid) {
    existingMov = (dataSnapshot.movements || []).find((m) => m.txid === cleanTxid || m.id === cleanTxid) || null;
    if (existingMov) {
      const st = String(existingMov.status || '').toUpperCase();
      const bst = String(existingMov.bankStatus || '').toUpperCase();
      if (
        st === 'CONCLUIDO' ||
        bst === 'CONCLUIDO' ||
        st === 'CONCLUIDO_PAGO_BB' ||
        bst === 'CONCLUIDO_PAGO_BB' ||
        st === 'CONFIRMADO' ||
        st === 'LIQUIDADO_BANCO_DO_BRASIL' ||
        bst === 'LIQUIDADO_BANCO_DO_BRASIL'
      ) {
        return {
          success: false,
          statusCode: 409,
          httpStatus: 409,
          applicationId: cfg.applicationId,
          applicationName: cfg.applicationName,
          operatorName: GX_OPERATOR_NAME,
          apiName: cfg.apiName,
          endpoint: cfg.gxWithdrawEndpoint,
          bbResponse: { error: 'already_settled', message: 'Saque já concluído/compensado; disparo bloqueado para evitar duplicidade.' },
          message: 'Saque já concluído/compensado; disparo bloqueado para evitar duplicidade.',
        };
      }
      if (st === 'ESTORNADO' || st === 'CANCELADO' || bst === 'ESTORNADO_CUSTODIA') {
        return {
          success: false,
          statusCode: 409,
          httpStatus: 409,
          applicationId: cfg.applicationId,
          applicationName: cfg.applicationName,
          operatorName: GX_OPERATOR_NAME,
          apiName: cfg.apiName,
          endpoint: cfg.gxWithdrawEndpoint,
          bbResponse: { error: 'already_refunded', message: 'Saque já estornado para a custódia; transferência cancelada.' },
          message: 'Saque já estornado para a custódia; transferência cancelada.',
        };
      }
    }
  }

  const originMeta = resolveClientOriginMetadata(params, existingMov, dataSnapshot.clients || []);
  const effectiveAmount = params.amount !== undefined ? Number(params.amount) : Number(existingMov?.value);
  const numAmount = Number(Number(effectiveAmount).toFixed(2));
  if (!Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000000) {
    return {
      success: false,
      stage: 'validation',
      statusCode: 400,
      httpStatus: 400,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: cfg.apiName,
      endpoint: cfg.gxWithdrawEndpoint,
      bbResponse: { error: 'invalid_amount', message: 'Valor de saque inválido (deve ser maior que R$ 0,00).' },
      message: 'Valor de saque inválido (deve ser maior que R$ 0,00).',
    };
  }

  const destinationType = String(params.destinationType || existingMov?.destinationType || 'pix').trim().toLowerCase();
  const effectivePixKey = params.pixKey || existingMov?.pixKey;
  const effectivePixKeyType = params.pixKeyType || existingMov?.pixKeyType;
  const bankAgency = params.bankAgency || existingMov?.bankAgency;
  const bankAccount = params.bankAccount || existingMov?.bankAccount;
  const accountDigit = params.accountDigit || existingMov?.accountDigit;

  let destinoEscolhido = '';
  let keyInfo = null;
  let normalizedPixKey = effectivePixKey || '';
  let normalizedPixKeyType = effectivePixKeyType || '';

  if (destinationType === 'bb_account' && !effectivePixKey) {
    if (!bankAgency || !bankAccount) {
      return {
        success: false,
        stage: 'validation',
        statusCode: 400,
        httpStatus: 400,
        applicationId: cfg.applicationId,
        applicationName: cfg.applicationName,
        operatorName: GX_OPERATOR_NAME,
        apiName: cfg.apiName,
        endpoint: cfg.gxWithdrawEndpoint,
        bbResponse: { error: 'invalid_bank_account', message: 'Informe a Agência e Conta Corrente para saque bancário.' },
        message: 'Informe a Agência e Conta Corrente para saque bancário.',
      };
    }
    destinoEscolhido = `Conta Corrente Ag: ${bankAgency} Conta: ${bankAccount}${accountDigit ? `-${accountDigit}` : ''}`;
  } else {
    keyInfo = inferPixKeyDescriptor(effectivePixKey, effectivePixKeyType);
    if (!keyInfo.valid) {
      return {
        success: false,
        stage: 'validation',
        statusCode: 400,
        httpStatus: 400,
        applicationId: cfg.applicationId,
        applicationName: cfg.applicationName,
        operatorName: GX_OPERATOR_NAME,
        apiName: cfg.apiName,
        endpoint: cfg.gxWithdrawEndpoint,
        bbResponse: { error: 'invalid_pix_key', message: keyInfo.error },
        message: keyInfo.error,
      };
    }
    normalizedPixKey = keyInfo.normalizedKey;
    normalizedPixKeyType = keyInfo.keyType;
    destinoEscolhido = `Chave Pix ${keyInfo.keyType}: ${keyInfo.normalizedKey}`;
  }

  const effectiveTxid = cleanTxid || `0x${crypto.randomBytes(16).toString('hex')}`;
  const directWithdrawalDescription = sanitizeText(
    params.description || existingMov?.description || `Saque GX ${originMeta.clientName}`,
    80
  );

  // Se já existe um E2E real gravado para esta ordem em trânsito, consulta diretamente no BB Pix v2 (App 306867)
  if (existingMov?.endToEndId && isValidEndToEndId(existingMov.endToEndId)) {
    return queryBBPixV2ByEndToEndId({
      txid: effectiveTxid,
      endToEndId: String(existingMov.endToEndId).trim(),
    });
  }

  if (!cfg.hasGxApiUrl || !cfg.hasGxApiCredentials) {
    const missingGx = [];
    if (!cfg.hasGxApiUrl) missingGx.push('GX_API_URL / GX_PIX_WITHDRAW_URL');
    if (!cfg.hasGxApiCredentials) missingGx.push('GX_API_KEY / GX_API_TOKEN / GX_CLIENT_ID');
    const configMsg = cfg.gxEndpointError || `API Global Exchange não configurada (${missingGx.join(', ')}).`;
    const fullMsg = `${configMsg} Nenhum endToEndId fictício foi gerado.`;

    await withGxDataLock(async () => {
      try {
        const data = readGxData();
        if (!Array.isArray(data.movements)) data.movements = [];
        const mov = data.movements.find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
        if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
          mov.status = 'PENDENTE_LIBERACAO_BB';
          mov.bankStatus = 'AGUARDANDO_DISPARO_GX';
          mov.updatedAt = new Date().toISOString();
          mov.errorDetail = configMsg;
          mov.bbStateDetail = fullMsg;
          mov.note = fullMsg;
          writeGxDataAtomic(data);
        }
      } catch {}
    });

    return {
      success: false,
      stage: 'gx_configuration',
      status: 'PENDENTE_LIBERACAO_BB',
      statusCode: 503,
      httpStatus: 503,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: cfg.apiName,
      endpoint: cfg.gxWithdrawEndpoint || '',
      txid: effectiveTxid,
      endToEndId: '',
      isSettledInBB: false,
      isProcessingInBB: false,
      isRejectedInBB: false,
      origemConta: originMeta.origemConta,
      destinoEscolhido,
      directWithdrawalDescription,
      bbResponse: {
        error: 'gx_api_not_configured',
        message: fullMsg,
        missingParams: missingGx,
      },
      message: fullMsg,
    };
  }

  const gxPayload = {
    txid: effectiveTxid,
    amount: numAmount,
    currency: 'BRL',
    destinationType,
    pixKey: normalizedPixKey || undefined,
    pixKeyType: normalizedPixKeyType || undefined,
    bankAgency: bankAgency || undefined,
    bankAccount: bankAccount || undefined,
    accountDigit: accountDigit || undefined,
    recipientName: originMeta.clientName,
    recipientDocument: originMeta.clientDocument || undefined,
    clientId: originMeta.clientId,
    clientEmail: originMeta.clientEmail,
    accountType: originMeta.accountType,
    origemConta: originMeta.origemConta,
    description: directWithdrawalDescription,
    engecemaIsolated: true,
    escrowDisabled: true,
  };

  const authHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'GlobalExchange-PixDirect/2.0',
  };
  if (cfg.gxApiToken) {
    authHeaders.Authorization = /^Bearer\s+/i.test(cfg.gxApiToken) ? cfg.gxApiToken : `Bearer ${cfg.gxApiToken}`;
  } else if (cfg.gxClientId && cfg.gxClientSecret) {
    authHeaders.Authorization = `Basic ${Buffer.from(`${cfg.gxClientId}:${cfg.gxClientSecret}`).toString('base64')}`;
  }
  if (cfg.gxApiKey) authHeaders['x-api-key'] = cfg.gxApiKey;
  if (cfg.gxApiSecret) authHeaders['x-api-secret'] = cfg.gxApiSecret;
  if (cfg.gxClientId) authHeaders['x-client-id'] = cfg.gxClientId;

  const nowIso = new Date().toISOString();

  try {
    const httpRes = await executeHttpOrHttpsRequest({
      url: cfg.gxWithdrawEndpoint,
      method: 'POST',
      timeoutMs: 15000,
      headers: authHeaders,
      body: JSON.stringify(gxPayload),
    });

    const httpStatus = Number(httpRes.statusCode) || 502;
    const rawData = httpRes.data && typeof httpRes.data === 'object' ? httpRes.data : null;
    const extractedE2E = extractEndToEndId(rawData);

    if (httpStatus < 200 || httpStatus >= 300) {
      const errDetail = extractBBErrorDetail(rawData, httpRes.raw, httpStatus);
      const bbStateDetail = `Erro API Global Exchange (HTTP ${httpStatus}): ${errDetail}`;

      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          if (!Array.isArray(data.movements)) data.movements = [];
          const mov = data.movements.find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
          if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = rawData || { httpStatus, raw: httpRes.raw };
            mov.bbPagamentosRespondingUrl = cfg.gxWithdrawEndpoint;
            mov.updatedAt = nowIso;
            mov.status = 'ERRO_BB';
            mov.bankStatus = 'ERRO_BANCO_DO_BRASIL';
            mov.errorDetail = errDetail;
            mov.bbStateDetail = bbStateDetail;
            mov.note = bbStateDetail;
            writeGxDataAtomic(data);
          }
        } catch {}
      });

      return {
        success: false,
        stage: 'gx_dispatch',
        status: 'ERRO_BB',
        statusCode: httpStatus,
        httpStatus,
        applicationId: cfg.applicationId,
        applicationName: cfg.applicationName,
        operatorName: GX_OPERATOR_NAME,
        apiName: 'API Global Exchange (Saída Direta)',
        endpoint: cfg.gxWithdrawEndpoint,
        respondingUrl: cfg.gxWithdrawEndpoint,
        txid: effectiveTxid,
        endToEndId: extractedE2E || '',
        bbStateDetail,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: true,
        rejectionReason: errDetail,
        origemConta: originMeta.origemConta,
        destinoEscolhido,
        directWithdrawalDescription,
        bbResponse: rawData || { httpStatus, raw: httpRes.raw },
        raw: httpRes.raw || '',
        message: bbStateDetail,
      };
    }

    if (!extractedE2E) {
      const missingE2EMsg = `API Global Exchange respondeu HTTP ${httpStatus}, porém sem endToEndId (E2E) oficial. Nenhum E2E fictício foi gerado.`;
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          if (!Array.isArray(data.movements)) data.movements = [];
          const mov = data.movements.find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
          if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = rawData || { httpStatus, raw: httpRes.raw };
            mov.bbPagamentosRespondingUrl = cfg.gxWithdrawEndpoint;
            mov.updatedAt = nowIso;
            mov.status = 'PENDENTE_LIBERACAO_BB';
            mov.bankStatus = 'AGUARDANDO_E2E_REAL';
            mov.errorDetail = missingE2EMsg;
            mov.bbStateDetail = missingE2EMsg;
            mov.note = missingE2EMsg;
            writeGxDataAtomic(data);
          }
        } catch {}
      });

      return {
        success: false,
        stage: 'gx_dispatch',
        status: 'PENDENTE_LIBERACAO_BB',
        statusCode: 502,
        httpStatus,
        applicationId: cfg.applicationId,
        applicationName: cfg.applicationName,
        operatorName: GX_OPERATOR_NAME,
        apiName: 'API Global Exchange (Saída Direta)',
        endpoint: cfg.gxWithdrawEndpoint,
        respondingUrl: cfg.gxWithdrawEndpoint,
        txid: effectiveTxid,
        endToEndId: '',
        bbStateDetail: missingE2EMsg,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: false,
        origemConta: originMeta.origemConta,
        destinoEscolhido,
        directWithdrawalDescription,
        bbResponse: rawData || { httpStatus, raw: httpRes.raw },
        raw: httpRes.raw || '',
        message: missingE2EMsg,
      };
    }

    const bbStateDetail = `AGUARDANDO_COMPENSACAO_SPI · Saída disparada pela Global Exchange (E2E ${extractedE2E}). Aguardando liquidação BB Pix v2.`;

    await withGxDataLock(async () => {
      try {
        const data = readGxData();
        if (!Array.isArray(data.movements)) data.movements = [];
        if (!Array.isArray(data.ledger)) data.ledger = [];

        const mov = data.movements.find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
        if (mov) {
          mov.clientDocument = originMeta.clientDocument || mov.clientDocument;
          mov.accountType = originMeta.accountType;
          mov.origemConta = originMeta.origemConta;
          mov.destinoEscolhido = destinoEscolhido;
          mov.description = directWithdrawalDescription;
          mov.endToEndId = extractedE2E;
          mov.bbPagamentosHttpStatus = httpStatus;
          mov.bbPagamentosResponse = rawData || { httpStatus, endToEndId: extractedE2E };
          mov.bbPagamentosRespondingUrl = cfg.gxWithdrawEndpoint;
          mov.updatedAt = nowIso;
          mov.status = 'AGUARDANDO_COMPENSACAO_SPI';
          mov.bankStatus = 'AGUARDANDO_COMPENSACAO_SPI';
          mov.bbStateDetail = bbStateDetail;
          mov.settledAt = undefined;
          mov.errorDetail = undefined;
          mov.note = bbStateDetail;
        }

        const ledgerEntry = data.ledger.find((l) => l.txid === effectiveTxid);
        if (ledgerEntry) {
          ledgerEntry.status = `Aguardando Compensação SPI (E2E ${extractedE2E})`;
        }

        writeGxDataAtomic(data);
      } catch (persistErr) {
        console.error('[Global Exchange Pix] Erro ao persistir E2E real:', persistErr?.message);
      }
    });

    return {
      success: true,
      stage: 'gx_dispatch',
      status: 'AGUARDANDO_COMPENSACAO_SPI',
      statusCode: httpStatus,
      httpStatus,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: 'API Global Exchange (Saída Direta)',
      endpoint: cfg.gxWithdrawEndpoint,
      respondingUrl: cfg.gxWithdrawEndpoint,
      txid: effectiveTxid,
      endToEndId: extractedE2E,
      bbStateDetail,
      isSettledInBB: false,
      isProcessingInBB: true,
      isRejectedInBB: false,
      origemConta: originMeta.origemConta,
      destinoEscolhido,
      directWithdrawalDescription,
      liquidationMode: 'GLOBAL_EXCHANGE_DIRECT_AND_BB_PIX_V2',
      autoTrackingScheduled: true,
      autoTrackingDelayMs: 3000,
      bbResponse: rawData || { httpStatus, endToEndId: extractedE2E },
      raw: httpRes.raw || '',
      message: `Disparado via Global Exchange (HTTP ${httpStatus} · E2E ${extractedE2E}). Status: AGUARDANDO_COMPENSACAO_SPI.`,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errMsg = err?.message || 'Erro de comunicação ao disparar saque via API Global Exchange.';

    await withGxDataLock(async () => {
      try {
        const data = readGxData();
        if (!Array.isArray(data.movements)) data.movements = [];
        const mov = data.movements.find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
        if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
          mov.bbPagamentosHttpStatus = statusCode;
          mov.bbPagamentosResponse = { error: err?.code || 'gx_network_error', message: errMsg };
          mov.bbPagamentosRespondingUrl = cfg.gxWithdrawEndpoint;
          mov.updatedAt = nowIso;
          mov.status = 'ERRO_BB';
          mov.bankStatus = 'ERRO_BANCO_DO_BRASIL';
          mov.errorDetail = errMsg;
          mov.bbStateDetail = errMsg;
          mov.note = errMsg;
          writeGxDataAtomic(data);
        }
      } catch {}
    });

    return {
      success: false,
      stage: 'gx_dispatch',
      status: 'ERRO_BB',
      statusCode,
      httpStatus: statusCode,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: 'API Global Exchange (Saída Direta)',
      endpoint: cfg.gxWithdrawEndpoint,
      txid: effectiveTxid,
      endToEndId: '',
      bbResponse: { error: err?.code || 'gx_network_error', message: errMsg, httpStatus: statusCode },
      raw: errMsg,
      message: `Erro ao comunicar com API Global Exchange: ${errMsg}`,
    };
  }
}

/**
 * ETAPA 2 — CONSULTA DIRETA POR ENDTOEND ID VIA API PIX V2 (APP 306867 · GX PIX28 I99069 · CONTRATO 99069)
 * GET https://api-pix.bb.com.br/pix/v2/pix/{e2eid}?gw-dev-app-key={BB_GW_APP_KEY}
 * - HTTP 200 -> CONCLUIDO
 * - HTTP 404 -> mantém AGUARDANDO_COMPENSACAO_SPI (em trânsito no SPI, sem inventar dados falsos)
 */
async function queryBBPixV2ByEndToEndId(params = {}) {
  const cfg = getPagamentosConfig();
  const cleanTxid = String(params.txid || '').trim();

  let existingMov = null;
  const dataSnapshot = readGxData();
  if (cleanTxid) {
    existingMov = (dataSnapshot.movements || []).find((m) => m.txid === cleanTxid || m.id === cleanTxid) || null;
  }

  const candidateE2E = String(
    params.endToEndId ||
      params.e2eid ||
      params.e2e ||
      existingMov?.endToEndId ||
      ''
  ).trim();

  if (!candidateE2E) {
    return {
      success: false,
      stage: 'query_e2e',
      statusCode: 400,
      httpStatus: 400,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: cfg.apiName,
      txid: cleanTxid || undefined,
      bbResponse: {
        error: 'missing_end_to_end_id',
        message: 'Informe ou dispare o saque primeiro para obter o endToEndId (E2E) antes de consultar na API Pix v2 do Banco do Brasil.',
      },
      message: 'endToEndId (E2E) obrigatório para consultar na API Pix v2 do Banco do Brasil (App I99069).',
    };
  }

  if (!isValidEndToEndId(candidateE2E)) {
    return {
      success: false,
      stage: 'query_e2e',
      statusCode: 400,
      httpStatus: 400,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: cfg.apiName,
      txid: cleanTxid || undefined,
      endToEndId: candidateE2E,
      bbResponse: {
        error: 'invalid_end_to_end_id',
        message: 'Formato de endToEndId inválido (esperado identificador alfanumérico Bacen E...).',
      },
      message: 'Formato de endToEndId inválido.',
    };
  }

  if (!cfg.hasClientId || !cfg.hasClientSecret || !cfg.hasGwAppKey) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: 400,
      httpStatus: 400,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: cfg.apiName,
      txid: cleanTxid || undefined,
      endToEndId: candidateE2E,
      bbResponse: {
        error: 'missing_bb_pix_credentials',
        message: 'Credenciais OAuth2 / App Key do App GX PIX28 I99069 (BB_CLIENT_ID, BB_CLIENT_SECRET, BB_GW_APP_KEY) não configuradas.',
      },
      message: 'Credenciais do App 306867 (GX PIX28 I99069) não configuradas no servidor.',
    };
  }

  const targetScope = cfg.scope && cfg.scope.includes('pix.read') ? cfg.scope : 'pix.read';
  const oauthResult = await requestBBOAuthTokenDetailed(targetScope, { environment: cfg.environment });
  if (!oauthResult.success || !oauthResult.access_token) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: oauthResult.statusCode || 401,
      httpStatus: oauthResult.httpStatus || 401,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: cfg.apiName,
      oauthUrl: oauthResult.oauthUrl || cfg.oauthUrl,
      txid: cleanTxid || undefined,
      endToEndId: candidateE2E,
      bbResponse: sanitizeOAuthResponseForClient(oauthResult.bbResponse),
      raw: oauthResult.raw,
      message: oauthResult.message || 'Falha na autenticação OAuth 2.0 do App I99069.',
    };
  }

  const safeDisplayUrl = `${cfg.pixBaseUrl}/pix/${encodeURIComponent(candidateE2E)}`;
  const rawQueryUrl = `${safeDisplayUrl}?gw-dev-app-key=${encodeURIComponent(cfg.gwAppKey)}`;
  const agent = createBBAgent({
    useMtls: !cfg.isHomolog,
    environment: cfg.environment,
  });

  try {
    const bbRes = await executeHttpOrHttpsRequest({
      url: rawQueryUrl,
      method: 'GET',
      agent,
      timeoutMs: 15000,
      headers: {
        Authorization: `Bearer ${oauthResult.access_token}`,
        'gw-dev-app-key': cfg.gwAppKey,
        Accept: 'application/json',
        'User-Agent': 'GlobalExchange-PixV2-E2E/2.0',
      },
    });

    const httpStatus = bbRes.statusCode;
    const isHttp200 = httpStatus >= 200 && httpStatus < 300;
    const isHttp404 = httpStatus === 404;

    const exactBbJson = bbRes.data !== null
      ? bbRes.data
      : {
          httpStatus,
          status: isHttp404 ? 'AGUARDANDO_COMPENSACAO_SPI' : undefined,
          rawPreview: bbRes.raw ? String(bbRes.raw).slice(0, 1200) : `HTTP ${httpStatus}`,
        };

    const queriedEndpoints = [
      {
        tipo: 'PIX_V2_E2E',
        url: safeDisplayUrl,
        httpStatus,
        matched200: isHttp200,
        bbResponse: exactBbJson,
      },
    ];

    let mappedStatus = 'ERRO_CONSULTA_BB';
    let isSettledInBB = false;
    let isProcessingInBB = false;
    let isRejectedInBB = false;
    let bbStateDetail = '';
    let message = '';

    if (isHttp200) {
      mappedStatus = 'CONCLUIDO';
      isSettledInBB = true;
      bbStateDetail = `CONCLUIDO · Pix confirmado e compensado no Banco do Brasil (API Pix v2 · HTTP ${httpStatus} · E2E ${candidateE2E})`;
      message = `CONCLUIDO · Pix compensado e confirmado no Banco do Brasil (HTTP ${httpStatus} · E2E ${candidateE2E}).`;
    } else if (isHttp404) {
      mappedStatus = 'AGUARDANDO_COMPENSACAO_SPI';
      isProcessingInBB = true;
      bbStateDetail = `AGUARDANDO_COMPENSACAO_SPI · Em trânsito no BACEN / SPI (HTTP 404 na API Pix v2 BB · E2E ${candidateE2E})`;
      message = `AGUARDANDO_COMPENSACAO_SPI · Transferência em trânsito no BACEN / SPI (HTTP 404 no BB Pix v2 · E2E ${candidateE2E}).`;
    } else {
      isRejectedInBB = true;
      const errDetail = extractBBErrorDetail(bbRes.data, bbRes.raw, httpStatus);
      bbStateDetail = `Falha ao consultar Pix v2 no Banco do Brasil (HTTP ${httpStatus}): ${errDetail}`;
      message = bbStateDetail;
    }

    if (isHttp200 || isHttp404) {
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          if (!Array.isArray(data.movements)) data.movements = [];
          if (!Array.isArray(data.ledger)) data.ledger = [];

          const mov = data.movements.find((m) =>
            (cleanTxid && (m.txid === cleanTxid || m.id === cleanTxid)) ||
            (m.endToEndId && String(m.endToEndId).trim().toLowerCase() === candidateE2E.toLowerCase())
          );

          if (mov && mov.status !== 'ESTORNADO' && mov.status !== 'CANCELADO' && mov.bankStatus !== 'ESTORNADO_CUSTODIA') {
            mov.endToEndId = candidateE2E;
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = exactBbJson;
            mov.bbPagamentosRespondingUrl = safeDisplayUrl;
            mov.bbStateDetail = bbStateDetail;
            mov.updatedAt = new Date().toISOString();

            if (isHttp200) {
              mov.status = 'CONCLUIDO';
              mov.bankStatus = 'CONCLUIDO';
              mov.settledAt = mov.settledAt || bbRes.data?.horario || new Date().toISOString();
              mov.errorDetail = undefined;
              mov.note = `CONCLUIDO · Compensado e confirmado no Banco do Brasil via API Pix v2 (HTTP ${httpStatus} · E2E ${candidateE2E})`;
            } else if (isHttp404) {
              mov.status = 'AGUARDANDO_COMPENSACAO_SPI';
              mov.bankStatus = 'AGUARDANDO_COMPENSACAO_SPI';
              mov.settledAt = undefined;
              mov.errorDetail = undefined;
              mov.note = `AGUARDANDO_COMPENSACAO_SPI · Em trânsito no BACEN / SPI (BB Pix v2 retornou HTTP 404 · E2E ${candidateE2E})`;
            }

            const ledgerEntry = data.ledger.find(
              (l) => (cleanTxid && l.txid === cleanTxid) || (mov.txid && l.txid === mov.txid)
            );
            if (ledgerEntry) {
              ledgerEntry.status = isHttp200
                ? `Concluído · Confirmado BB Pix v2 (E2E ${candidateE2E})`
                : `Aguardando Compensação SPI · BACEN (E2E ${candidateE2E})`;
            }

            writeGxDataAtomic(data);
          }
        } catch (persistErr) {
          console.error('[BB Pix v2 E2E] Erro ao persistir status:', persistErr?.message);
        }
      });
    }

    return {
      success: isHttp200 || isHttp404,
      stage: 'query_e2e',
      status: mappedStatus,
      statusCode: httpStatus,
      httpStatus,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: cfg.apiName,
      oauthUrl: oauthResult.oauthUrl || cfg.oauthUrl,
      endpoint: safeDisplayUrl,
      respondingUrl: isHttp200 ? safeDisplayUrl : null,
      respondingUrls: isHttp200 ? [{ tipo: 'PIX_V2_E2E', url: safeDisplayUrl, httpStatus }] : [],
      queriedEndpoints,
      txid: cleanTxid || existingMov?.txid || undefined,
      endToEndId: candidateE2E,
      estadoPagamento: mappedStatus,
      bbStateDetail,
      isSettledInBB,
      isProcessingInBB,
      isRejectedInBB,
      rejectionReason: isRejectedInBB ? bbStateDetail : undefined,
      bbResponse: exactBbJson,
      raw: bbRes.raw || '',
      message,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errPayload = {
      error: err?.code || 'bb_pix_v2_e2e_error',
      message: err?.message || 'Erro de comunicação mTLS ao consultar E2E na API Pix v2 do Banco do Brasil.',
      httpStatus: statusCode,
    };
    return {
      success: false,
      stage: 'query_e2e',
      statusCode,
      httpStatus: statusCode,
      applicationId: cfg.applicationId,
      applicationName: cfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: cfg.apiName,
      endpoint: safeDisplayUrl,
      respondingUrl: null,
      respondingUrls: [],
      queriedEndpoints: [],
      txid: cleanTxid || undefined,
      endToEndId: candidateE2E,
      bbResponse: errPayload,
      raw: err?.message || '',
      message: maskGwAppKeyInUrl(errPayload.message),
    };
  }
}

module.exports = {
  BB_PAG_APPLICATION_ID,
  BB_PAG_APPLICATION_NAME,
  GX_OPERATOR_NAME,
  BB_PIX_LINKED_API_NAME,
  getPagamentosConfig,
  getPublicPagamentosStatus,
  inferPixKeyDescriptor,
  resolveClientOriginMetadata,
  extractEndToEndId,
  isValidEndToEndId,
  sanitizeOAuthResponseForClient,
  requestPagamentosOAuthToken,
  executeGlobalExchangePixWithdraw,
  queryBBPixV2ByEndToEndId,
  queryPagamentosBatchStatus: queryBBPixV2ByEndToEndId,
};
