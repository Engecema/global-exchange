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

// Reutiliza exclusivamente a camada Pix v2 do App I99069 (OAuth2 + mTLS + locks atômicos) em ./pixService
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

const BB_PIX_APPLICATION_ID = '306867';
const BB_PIX_APPLICATION_NAME = 'GX PIX28 I99069';
const GX_OPERATOR_NAME = 'Global Exchange';
const BB_PIX_LINKED_API_NAME = 'Pix (V2) · App I99069';

const ALLOWED_BB_PIX_HOSTS = new Set([
  'api-pix.bb.com.br',
  'api.hm.bb.com.br',
  'api.bb.com.br',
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

function isPrivateOrMetadataIp(hostname) {
  const host = String(hostname || '').toLowerCase().trim();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return true;
  }
  if (/^169\.254\.\d+\.\d+$/.test(host)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(host)) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  return false;
}

/**
 * Resolve e valida (Anti-SSRF) o endpoint de envio Pix / saque da API da Global Exchange.
 * Lê estritamente de process.env (GX_PIX_WITHDRAW_URL ou GX_API_URL + GX_PIX_WITHDRAW_PATH).
 */
function getGlobalExchangePayoutConfig() {
  const rawWithdrawUrl = cleanEnvString(process.env.GX_PIX_WITHDRAW_URL);
  const rawBaseUrl = cleanEnvString(process.env.GX_API_URL);
  const rawPath = cleanEnvString(process.env.GX_PIX_WITHDRAW_PATH || '/api/pix/withdraw') || '/api/pix/withdraw';

  let withdrawEndpoint = '';
  let endpointConfigured = false;
  let endpointValid = false;
  let endpointError = '';

  const candidateUrl = rawWithdrawUrl || (
    rawBaseUrl
      ? `${rawBaseUrl.replace(/\/+$/, '')}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`
      : ''
  );

  if (!candidateUrl) {
    endpointError = 'Endpoint real de liquidação Pix não configurado (defina GX_PIX_WITHDRAW_URL ou GX_API_URL no servidor).';
  } else {
    endpointConfigured = true;
    try {
      const parsed = new URL(candidateUrl);
      if (parsed.protocol !== 'https:') {
        endpointError = 'Endpoint de liquidação Pix deve utilizar protocolo HTTPS em Produção.';
      } else if (parsed.username || parsed.password) {
        endpointError = 'Endpoint de liquidação Pix rejeitado por conter credenciais embutidas na URL.';
      } else if (isPrivateOrMetadataIp(parsed.hostname)) {
        endpointError = `Endpoint de liquidação Pix bloqueado pela proteção Anti-SSRF (${parsed.hostname}).`;
      } else {
        withdrawEndpoint = parsed.toString();
        endpointValid = true;
      }
    } catch {
      endpointError = 'URL configurada em GX_PIX_WITHDRAW_URL / GX_API_URL é inválida.';
    }
  }

  const apiKey = cleanEnvCredential(process.env.GX_API_KEY);
  const apiToken = cleanEnvCredential(process.env.GX_API_TOKEN);
  const apiSecret = cleanEnvCredential(process.env.GX_API_SECRET);
  const clientId = cleanEnvCredential(process.env.GX_CLIENT_ID);
  const clientSecret = cleanEnvCredential(process.env.GX_CLIENT_SECRET);

  const hasApiKey = Boolean(apiKey);
  const hasApiToken = Boolean(apiToken);
  const hasApiSecret = Boolean(apiSecret);
  const hasClientId = Boolean(clientId);
  const hasClientSecret = Boolean(clientSecret);
  const hasAuthCredential = Boolean(hasApiKey || hasApiToken || (hasClientId && hasClientSecret) || hasApiSecret);

  return {
    operatorName: GX_OPERATOR_NAME,
    withdrawEndpoint,
    endpointConfigured,
    endpointValid,
    endpointError,
    apiKey,
    apiToken,
    apiSecret,
    clientId,
    clientSecret,
    hasApiKey,
    hasApiToken,
    hasApiSecret,
    hasClientId,
    hasClientSecret,
    hasAuthCredential,
    ready: Boolean(endpointConfigured && endpointValid && hasAuthCredential),
  };
}

function resolvePixV2E2EBaseUrl(isHomolog) {
  const officialBase = resolvePixBaseUrl(isHomolog); // https://api-pix.bb.com.br/pix/v2 ou https://api.hm.bb.com.br/pix/v2
  if (isHomolog) return officialBase;

  const rawOverride = cleanEnvString(process.env.BB_PIX_E2E_URL || process.env.BB_PIX_API_URL || process.env.BB_PIX_BASE_URL);
  if (!rawOverride) return officialBase;

  try {
    const cleaned = rawOverride.replace(/^(https?:\/\/)+/i, 'https://');
    const parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return officialBase;
    }
    const host = parsed.hostname.toLowerCase();
    // Normaliza domínio raiz nu bb.com.br para api-pix.bb.com.br (gateway oficial Pix v2 BB)
    const effectiveHost = host === 'bb.com.br' || host === 'www.bb.com.br' ? 'api-pix.bb.com.br' : host;
    if (!ALLOWED_BB_PIX_HOSTS.has(effectiveHost)) {
      return officialBase;
    }
    let cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/' || cleanPath === '/pix') {
      cleanPath = '/pix/v2';
    }
    // Remove sufixo /{e2eid} caso informado no env para manter base /pix/v2
    cleanPath = cleanPath.replace(/\/pix\/?$/i, '');
    if (!cleanPath) cleanPath = '/pix/v2';
    return `https://${effectiveHost}${cleanPath}`;
  } catch {
    return officialBase;
  }
}

function getPixV2QueryConfig() {
  const bbCfg = getBBConfig();
  const environment = normalizeBBEnvironment(bbCfg.env || process.env.BB_ENV || 'production');
  const isHomolog = environment === 'homologation';
  const pixBaseUrl = resolvePixV2E2EBaseUrl(isHomolog);
  const gwAppKey = sanitizeGwAppKey(
    bbCfg.gwAppKey || process.env.BB_GW_APP_KEY || process.env.BB_PIX_GW_APP_KEY,
    true
  );

  const clientId = cleanEnvCredential(bbCfg.clientId);
  const clientSecret = cleanEnvCredential(bbCfg.clientSecret);
  const mtlsDiag = getMtlsDiagnostics ? getMtlsDiagnostics({ environment }) : null;
  const hasMtlsCert = !isHomolog && Boolean(mtlsDiag?.hasClientCert || mtlsDiag?.loadedInAgent || cleanEnvString(process.env.BB_MTLS_CERT));
  const hasMtlsKey = !isHomolog && Boolean(mtlsDiag?.hasClientKey || mtlsDiag?.loadedInAgent || cleanEnvString(process.env.BB_MTLS_KEY));

  return {
    applicationId: bbCfg.applicationId || BB_PIX_APPLICATION_ID,
    applicationName: bbCfg.applicationName || BB_PIX_APPLICATION_NAME,
    apiName: BB_PIX_LINKED_API_NAME,
    environment,
    isHomolog,
    oauthUrl: bbCfg.oauthUrl,
    scope: bbCfg.scope || 'cob.write cob.read pix.write pix.read',
    pixBaseUrl,
    e2eEndpointTemplate: `${pixBaseUrl}/pix/{e2eid}`,
    clientId,
    clientSecret,
    gwAppKey,
    hasClientId: Boolean(clientId),
    hasClientSecret: Boolean(clientSecret),
    hasGwAppKey: Boolean(gwAppKey),
    hasPixGwAppKey: Boolean(cleanEnvCredential(process.env.BB_PIX_GW_APP_KEY) || gwAppKey),
    hasMtlsCert,
    hasMtlsKey,
    mtls: mtlsDiag,
  };
}

function getPagamentosConfig() {
  const gxCfg = getGlobalExchangePayoutConfig();
  const pixCfg = getPixV2QueryConfig();
  return {
    ...pixCfg,
    operatorName: GX_OPERATOR_NAME,
    transferEndpoint: gxCfg.withdrawEndpoint || '',
    gxWithdrawEndpoint: gxCfg.withdrawEndpoint || '',
    hasGxApiUrl: gxCfg.endpointConfigured && gxCfg.endpointValid,
    hasGxApiCredentials: gxCfg.hasAuthCredential,
    gxReady: gxCfg.ready,
    gxConfig: gxCfg,
    pixConfig: pixCfg,
  };
}

function getPublicPagamentosStatus() {
  const gxCfg = getGlobalExchangePayoutConfig();
  const pixCfg = getPixV2QueryConfig();
  const mtlsLoadedInAgent = !pixCfg.isHomolog && Boolean(pixCfg.mtls?.loadedInAgent);
  const mtlsKeypairValid = !pixCfg.isHomolog && Boolean(pixCfg.mtls?.keypairValid);
  const mtlsReady = pixCfg.isHomolog || Boolean(mtlsLoadedInAgent && !pixCfg.mtls?.certExpired);
  const bbQueryReady = Boolean(pixCfg.hasClientId && pixCfg.hasClientSecret && pixCfg.hasGwAppKey && mtlsReady);

  return {
    success: true,
    architecture: 'SEPARATED_GX_OUTFLOW_BB_PIX_V2_CONFIRMATION',
    applicationId: pixCfg.applicationId,
    applicationName: pixCfg.applicationName,
    operatorName: GX_OPERATOR_NAME,
    apiName: pixCfg.apiName,
    linkedApiLabel: `Saída: Global Exchange API · Confirmação: ${pixCfg.apiName}`,
    environment: pixCfg.environment,
    scope: pixCfg.scope,
    oauthUrl: pixCfg.oauthUrl,
    transferEndpoint: gxCfg.withdrawEndpoint || '',
    gxWithdrawEndpoint: gxCfg.withdrawEndpoint || '',
    pixE2eQueryEndpoint: pixCfg.e2eEndpointTemplate,
    webhookPath: '/api/webhook/pix',
    hasGxApiUrl: gxCfg.endpointConfigured && gxCfg.endpointValid,
    hasGxApiKey: gxCfg.hasApiKey,
    hasGxApiToken: gxCfg.hasApiToken,
    hasGxClientId: gxCfg.hasClientId,
    hasGxClientSecret: gxCfg.hasClientSecret,
    hasGxApiCredentials: gxCfg.hasAuthCredential,
    gxReady: gxCfg.ready,
    gxEndpointError: gxCfg.endpointError || null,
    hasClientId: pixCfg.hasClientId,
    hasClientSecret: pixCfg.hasClientSecret,
    hasGwAppKey: pixCfg.hasGwAppKey,
    hasPixGwAppKey: pixCfg.hasPixGwAppKey,
    hasMtlsCert: pixCfg.hasMtlsCert,
    hasMtlsKey: pixCfg.hasMtlsKey,
    mtlsLoadedInAgent,
    mtlsKeypairValid,
    mtlsStatus: pixCfg.mtls?.eCnpjA1Status || (pixCfg.isHomolog ? 'IGNORED_IN_HOMOLOGATION' : 'MISSING'),
    mtlsChainCertCount: Number(pixCfg.mtls?.chainCertCount || 0),
    mtlsReorderedLeafFirst: Boolean(pixCfg.mtls?.reorderedLeafFirst),
    mtlsTlsError: pixCfg.isHomolog ? null : (pixCfg.mtls?.tlsError || null),
    mtlsTlsErrorCode: pixCfg.isHomolog ? null : (pixCfg.mtls?.tlsErrorCode || null),
    bbQueryReady,
    ready: Boolean(gxCfg.ready && bbQueryReady),
    engecemaAccountIsolated: true,
    isolationMode: 'GLOBAL_EXCHANGE_DIRECT_OUTFLOW_BB_PIX_V2',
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
    console.error('[GX Saques] Erro ao ler gx-data.json:', e?.message);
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

function sanitizeText(val, maxLen = 140) {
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
    return { valid: true, keyType: 'TELEFONE', normalizedKey: `+55${nationalDigits}` };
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
  return /^[A-Za-z0-9]{10,64}$/.test(val);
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
    data.codigoIdentificadorEndToEnd,
    data.pix?.endToEndId,
    data.pix?.e2eId,
    data.data?.endToEndId,
    data.data?.e2eId,
    data.data?.e2e,
    data.transfer?.endToEndId,
    data.transaction?.endToEndId,
    data.withdrawal?.endToEndId,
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
 * Testa a autenticação OAuth 2.0 + mTLS do App I99069 (API Pix v2 do Banco do Brasil)
 * utilizada para consultar o status dos saques pelo endToEndId.
 */
async function requestPagamentosOAuthToken() {
  const pixCfg = getPixV2QueryConfig();
  const res = await requestBBOAuthTokenDetailed(undefined, { environment: pixCfg.environment });
  const safePayload = sanitizeOAuthResponseForClient(res.bbResponse);
  return {
    success: Boolean(res.success),
    statusCode: res.statusCode || (res.success ? 200 : 400),
    httpStatus: res.httpStatus || (res.success ? 200 : 400),
    access_token: res.access_token || '',
    hasAccessToken: Boolean(res.access_token),
    token_type: res.token_type || 'Bearer',
    expires_in: res.expires_in ?? null,
    applicationId: pixCfg.applicationId,
    applicationName: pixCfg.applicationName,
    operatorName: GX_OPERATOR_NAME,
    apiName: pixCfg.apiName,
    oauthUrl: res.oauthUrl || pixCfg.oauthUrl,
    scope: res.scope || pixCfg.scope,
    scopeOmitted: false,
    bbResponse: safePayload,
    raw: res.success ? '' : res.raw,
    message: res.message,
  };
}

/**
 * ETAPA 1 — DISPARO REAL DE SAQUE VIA API GLOBAL EXCHANGE (SEM SIMULAÇÃO LOCAL)
 * Exige endpoint HTTPS externo válido (GX_PIX_WITHDRAW_URL / GX_API_URL) e credenciais configuradas.
 * Captura e armazena exclusivamente o endToEndId real retornado na resposta bancária/liquidação.
 */
async function executeGlobalExchangePixWithdraw(params = {}) {
  const gxCfg = getGlobalExchangePayoutConfig();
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
          operatorName: GX_OPERATOR_NAME,
          endpoint: gxCfg.withdrawEndpoint,
          bbResponse: { error: 'already_settled', message: 'Saque já concluído/compensado; disparo bloqueado para evitar duplicidade.' },
          message: 'Saque já concluído/compensado; disparo bloqueado para evitar duplicidade.',
        };
      }
      if (st === 'ESTORNADO' || st === 'CANCELADO' || bst === 'ESTORNADO_CUSTODIA') {
        return {
          success: false,
          statusCode: 409,
          httpStatus: 409,
          operatorName: GX_OPERATOR_NAME,
          endpoint: gxCfg.withdrawEndpoint,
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
      operatorName: GX_OPERATOR_NAME,
      endpoint: gxCfg.withdrawEndpoint,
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
  let normalizedPixKey = effectivePixKey || '';
  let normalizedPixKeyType = effectivePixKeyType || '';

  if (destinationType === 'bb_account' && !effectivePixKey) {
    if (!bankAgency || !bankAccount) {
      return {
        success: false,
        stage: 'validation',
        statusCode: 400,
        httpStatus: 400,
        operatorName: GX_OPERATOR_NAME,
        endpoint: gxCfg.withdrawEndpoint,
        bbResponse: { error: 'invalid_bank_account', message: 'Informe a Agência e Conta Corrente para saque bancário.' },
        message: 'Informe a Agência e Conta Corrente para saque bancário.',
      };
    }
    destinoEscolhido = `Conta Corrente Ag: ${bankAgency} Conta: ${bankAccount}${accountDigit ? `-${accountDigit}` : ''}`;
  } else {
    const keyInfo = inferPixKeyDescriptor(effectivePixKey, effectivePixKeyType);
    if (!keyInfo.valid) {
      return {
        success: false,
        stage: 'validation',
        statusCode: 400,
        httpStatus: 400,
        operatorName: GX_OPERATOR_NAME,
        endpoint: gxCfg.withdrawEndpoint,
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
    params.description ||
      existingMov?.description ||
      `Saque Direto Global Exchange (${originMeta.accountType} - ${originMeta.holderLabel}) -> ${destinoEscolhido}`,
    140
  );

  if (!gxCfg.ready) {
    const configMsg = gxCfg.endpointError
      ? gxCfg.endpointError
      : 'Credenciais do gateway externo de saída Pix não configuradas (GX_API_KEY, GX_API_TOKEN ou GX_CLIENT_ID / GX_CLIENT_SECRET).';
    const fullErrMsg = `Disparo bancário real indisponível: ${configMsg} Nenhum endToEndId fictício foi gerado.`;

    await withGxDataLock(async () => {
      try {
        const data = readGxData();
        if (!Array.isArray(data.movements)) data.movements = [];
        const mov = data.movements.find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
        if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
          mov.status = 'PENDENTE_LIBERACAO_BB';
          mov.bankStatus = 'AGUARDANDO_CONFIG_GATEWAY_PIX';
          mov.updatedAt = new Date().toISOString();
          mov.errorDetail = configMsg;
          mov.bbStateDetail = fullErrMsg;
          mov.note = `Aguardando liquidação bancária efetiva (${configMsg})`;
          writeGxDataAtomic(data);
        }
      } catch {}
    });

    return {
      success: false,
      stage: 'configuration',
      status: 'PENDENTE_LIBERACAO_BB',
      statusCode: 503,
      httpStatus: 503,
      applicationId: BB_PIX_APPLICATION_ID,
      applicationName: BB_PIX_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      endpoint: gxCfg.withdrawEndpoint || '',
      txid: effectiveTxid,
      endToEndId: isValidEndToEndId(existingMov?.endToEndId) ? String(existingMov.endToEndId).trim() : '',
      isSettledInBB: false,
      isProcessingInBB: false,
      isRejectedInBB: false,
      origemConta: originMeta.origemConta,
      destinoEscolhido,
      directWithdrawalDescription,
      bbResponse: {
        error: 'payout_gateway_not_configured',
        message: fullErrMsg,
      },
      message: fullErrMsg,
    };
  }

  const nowIso = new Date().toISOString();
  const payoutPayload = {
    txid: effectiveTxid,
    amount: numAmount,
    currency: 'BRL',
    destinationType,
    ...(normalizedPixKey ? { pixKey: normalizedPixKey, pixKeyType: normalizedPixKeyType } : {}),
    ...(bankAgency ? { bankAgency } : {}),
    ...(bankAccount ? { bankAccount } : {}),
    ...(accountDigit ? { accountDigit } : {}),
    recipientName: originMeta.clientName,
    recipientDocument: originMeta.clientDocument,
    clientId: originMeta.clientId,
    clientEmail: originMeta.clientEmail,
    accountType: originMeta.accountType,
    origemConta: originMeta.origemConta,
    description: directWithdrawalDescription,
    applicationId: BB_PIX_APPLICATION_ID,
    applicationName: BB_PIX_APPLICATION_NAME,
    contrato: '99069',
    identificador: '99069',
  };

  const requestHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'GlobalExchange-PixV2-Payout/2.0',
    ...(gxCfg.apiKey ? { 'x-api-key': gxCfg.apiKey } : {}),
    ...(gxCfg.apiToken ? { Authorization: `Bearer ${gxCfg.apiToken}` } : {}),
    ...(gxCfg.apiSecret ? { 'x-api-secret': gxCfg.apiSecret } : {}),
    ...(gxCfg.clientId ? { 'x-client-id': gxCfg.clientId } : {}),
    ...(gxCfg.clientSecret ? { 'x-client-secret': gxCfg.clientSecret } : {}),
  };

  try {
    const httpRes = await executeHttpOrHttpsRequest({
      url: gxCfg.withdrawEndpoint,
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(payoutPayload),
      timeoutMs: 15000,
    });

    const httpStatus = Number(httpRes.statusCode) || 502;
    const rawData = httpRes.data && typeof httpRes.data === 'object' ? httpRes.data : null;
    const isHttpSuccess = httpStatus >= 200 && httpStatus < 300 && rawData?.success !== false;

    const extractedE2E = extractEndToEndId(rawData);
    const existingValidE2E = isValidEndToEndId(existingMov?.endToEndId) ? String(existingMov.endToEndId).trim() : '';
    const capturedE2E = extractedE2E || existingValidE2E;

    if (!isHttpSuccess) {
      const errDetail =
        rawData?.message ||
        rawData?.error_description ||
        rawData?.error ||
        (httpRes.raw ? String(httpRes.raw).slice(0, 300) : `HTTP ${httpStatus}`);
      const bbStateDetail = `Falha no disparo real de saque via Global Exchange (HTTP ${httpStatus}): ${errDetail}`;

      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          if (!Array.isArray(data.movements)) data.movements = [];
          const mov = data.movements.find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
          if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = rawData || { httpStatus, raw: httpRes.raw };
            mov.bbPagamentosRespondingUrl = gxCfg.withdrawEndpoint;
            mov.updatedAt = nowIso;
            mov.status = 'ERRO_GLOBAL_EXCHANGE';
            mov.bankStatus = 'ERRO_GLOBAL_EXCHANGE';
            mov.errorDetail = String(errDetail);
            mov.bbStateDetail = bbStateDetail;
            mov.note = bbStateDetail;
            writeGxDataAtomic(data);
          }
        } catch (persistErr) {
          console.error('[GX Saques] Erro ao persistir falha de disparo real:', persistErr?.message);
        }
      });

      return {
        success: false,
        stage: 'payout_dispatch',
        status: 'ERRO_GLOBAL_EXCHANGE',
        statusCode: httpStatus,
        httpStatus,
        applicationId: BB_PIX_APPLICATION_ID,
        applicationName: BB_PIX_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: 'Global Exchange API (Produção)',
        endpoint: gxCfg.withdrawEndpoint,
        txid: effectiveTxid,
        endToEndId: capturedE2E || undefined,
        bbStateDetail,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: true,
        rejectionReason: String(errDetail),
        origemConta: originMeta.origemConta,
        destinoEscolhido,
        directWithdrawalDescription,
        bbResponse: rawData || { httpStatus, raw: httpRes.raw },
        raw: httpRes.raw || '',
        message: bbStateDetail,
      };
    }

    const mappedStatus = 'AGUARDANDO_COMPENSACAO_SPI';
    const bankStatus = capturedE2E ? 'AGUARDANDO_COMPENSACAO_SPI' : 'AGUARDANDO_E2E_BANCARIO';
    const bbStateDetail = capturedE2E
      ? `AGUARDANDO_COMPENSACAO_SPI · Saque enviado à rede bancária (E2E real: ${capturedE2E}) · Aguardando confirmação BB Pix v2`
      : `AGUARDANDO_COMPENSACAO_SPI · Ordem aceita para liquidação bancária (HTTP ${httpStatus}) · Aguardando geração de E2E real pelo SPI`;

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
          mov.bbPagamentosHttpStatus = httpStatus;
          mov.bbPagamentosResponse = rawData || { httpStatus, status: mappedStatus };
          mov.bbPagamentosRespondingUrl = gxCfg.withdrawEndpoint;
          mov.updatedAt = nowIso;
          if (capturedE2E) {
            mov.endToEndId = capturedE2E;
          }
          mov.status = mappedStatus;
          mov.bankStatus = bankStatus;
          mov.bbStateDetail = bbStateDetail;
          mov.settledAt = undefined;
          mov.errorDetail = undefined;
          mov.note = capturedE2E
            ? `Saque enviado com E2E real ${capturedE2E} · Aguardando confirmação SPI / BB Pix v2`
            : 'Saque enviado para liquidação bancária · Aguardando retorno do endToEndId oficial pelo SPI';
        }

        const ledgerEntry = data.ledger.find((l) => l.txid === effectiveTxid);
        if (ledgerEntry) {
          ledgerEntry.status = capturedE2E
            ? `Aguardando Compensação SPI (E2E ${capturedE2E})`
            : 'Aguardando Retorno E2E Bancário';
        }

        writeGxDataAtomic(data);
      } catch (persistErr) {
        console.error('[GX Saques] Erro ao persistir resposta de saque real:', persistErr?.message);
      }
    });

    return {
      success: true,
      stage: 'payout_dispatch',
      status: mappedStatus,
      statusCode: httpStatus,
      httpStatus,
      applicationId: BB_PIX_APPLICATION_ID,
      applicationName: BB_PIX_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: 'Global Exchange API (Produção)',
      endpoint: gxCfg.withdrawEndpoint,
      txid: effectiveTxid,
      ...(capturedE2E ? { endToEndId: capturedE2E } : {}),
      bbStateDetail,
      isSettledInBB: false,
      isProcessingInBB: true,
      isRejectedInBB: false,
      origemConta: originMeta.origemConta,
      destinoEscolhido,
      directWithdrawalDescription,
      liquidationMode: 'PRODUCAO_BANCARIA_REAL_BB_PIX_V2',
      autoTrackingScheduled: false,
      bbResponse: rawData || { httpStatus, status: mappedStatus },
      raw: httpRes.raw || '',
      message: capturedE2E
        ? `Saque encaminhado à rede bancária com endToEndId real (${capturedE2E}). Status: AGUARDANDO_COMPENSACAO_SPI.`
        : 'Saque encaminhado para liquidação bancária real. Aguardando atribuição de endToEndId oficial pelo SPI.',
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errMsg = err?.message || 'Erro de comunicação ao disparar saque via HTTPS.';
    return {
      success: false,
      stage: 'payout_dispatch',
      status: 'ERRO_GLOBAL_EXCHANGE',
      statusCode,
      httpStatus: statusCode,
      applicationId: BB_PIX_APPLICATION_ID,
      applicationName: BB_PIX_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      endpoint: gxCfg.withdrawEndpoint,
      txid: effectiveTxid,
      bbResponse: { error: err?.code || 'payout_network_error', message: errMsg, httpStatus: statusCode },
      raw: errMsg,
      message: `Erro ao comunicar com endpoint de liquidação Pix: ${errMsg}`,
    };
  }
}

/**
 * ETAPA 2 — CONSULTA DE STATUS (ENTRADA NO BANCO DO BRASIL VIA API PIX V2 · APP I99069)
 * Consulta GET https://api-pix.bb.com.br/pix/v2/pix/{e2eid}?gw-dev-app-key={BB_PIX_GW_APP_KEY}
 * usando OAuth2 + mTLS do App I99069.
 *
 * Regras de status:
 *  - HTTP 404 => AGUARDANDO_COMPENSACAO_SPI (em trânsito no BACEN / SPI)
 *  - HTTP 200 => CONCLUIDO (compensado e confirmado no Banco do Brasil)
 */
async function queryBBPixV2ByEndToEndId(params = {}) {
  const pixCfg = getPixV2QueryConfig();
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
      applicationId: pixCfg.applicationId,
      applicationName: pixCfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: pixCfg.apiName,
      txid: cleanTxid || undefined,
      bbResponse: {
        error: 'missing_end_to_end_id',
        message: 'Informe ou dispare o saque primeiro para obter o endToEndId (E2E) antes de consultar na API Pix v2 do Banco do Brasil.',
      },
      message: 'endToEndId (E2E) obrigatório para consultar entrada na API Pix v2 do Banco do Brasil.',
    };
  }

  if (!isValidEndToEndId(candidateE2E)) {
    return {
      success: false,
      stage: 'query_e2e',
      statusCode: 400,
      httpStatus: 400,
      applicationId: pixCfg.applicationId,
      applicationName: pixCfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: pixCfg.apiName,
      txid: cleanTxid || undefined,
      endToEndId: candidateE2E,
      bbResponse: {
        error: 'invalid_end_to_end_id',
        message: 'Formato de endToEndId inválido (esperado identificador alfanumérico Bacen E...).',
      },
      message: 'Formato de endToEndId inválido.',
    };
  }

  if (!pixCfg.hasClientId || !pixCfg.hasClientSecret || !pixCfg.hasGwAppKey) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: 400,
      httpStatus: 400,
      applicationId: pixCfg.applicationId,
      applicationName: pixCfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: pixCfg.apiName,
      txid: cleanTxid || undefined,
      endToEndId: candidateE2E,
      bbResponse: {
        error: 'missing_bb_pix_credentials',
        message: 'Credenciais OAuth2 / App Key do App GX PIX28 I99069 (BB_CLIENT_ID, BB_CLIENT_SECRET, BB_GW_APP_KEY) não configuradas.',
      },
      message: 'Credenciais do App 306867 (GX PIX28 I99069) não configuradas no servidor.',
    };
  }

  // OAuth2 App I99069 (utiliza escopo configurado com pix.read)
  const targetScope = pixCfg.scope && pixCfg.scope.includes('pix.read') ? pixCfg.scope : 'pix.read';
  const oauthResult = await requestBBOAuthTokenDetailed(targetScope, { environment: pixCfg.environment });
  if (!oauthResult.success || !oauthResult.access_token) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: oauthResult.statusCode || 401,
      httpStatus: oauthResult.httpStatus || 401,
      applicationId: pixCfg.applicationId,
      applicationName: pixCfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: pixCfg.apiName,
      oauthUrl: oauthResult.oauthUrl || pixCfg.oauthUrl,
      txid: cleanTxid || undefined,
      endToEndId: candidateE2E,
      bbResponse: sanitizeOAuthResponseForClient(oauthResult.bbResponse),
      raw: oauthResult.raw,
      message: oauthResult.message || 'Falha na autenticação OAuth 2.0 do App I99069.',
    };
  }

  const rawQueryUrl = `${pixCfg.pixBaseUrl}/pix/${encodeURIComponent(candidateE2E)}?gw-dev-app-key=${encodeURIComponent(pixCfg.gwAppKey)}`;
  const safeDisplayUrl = `${pixCfg.pixBaseUrl}/pix/${encodeURIComponent(candidateE2E)}`;
  const agent = createBBAgent({
    useMtls: !pixCfg.isHomolog,
    environment: pixCfg.environment,
  });

  try {
    const bbRes = await executeHttpOrHttpsRequest({
      url: rawQueryUrl,
      method: 'GET',
      agent,
      timeoutMs: 15000,
      headers: {
        Authorization: `Bearer ${oauthResult.access_token}`,
        'gw-dev-app-key': pixCfg.gwAppKey,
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
      const errDetail =
        bbRes.data?.detail ||
        bbRes.data?.message ||
        bbRes.data?.error_description ||
        bbRes.data?.error ||
        `HTTP ${httpStatus}`;
      bbStateDetail = `Falha ao consultar Pix v2 no Banco do Brasil (HTTP ${httpStatus}): ${errDetail}`;
      message = bbStateDetail;
    }

    // Persiste estado atualizado em gx-data.json (busca por txid ou endToEndId)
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
      applicationId: pixCfg.applicationId,
      applicationName: pixCfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: pixCfg.apiName,
      oauthUrl: oauthResult.oauthUrl || pixCfg.oauthUrl,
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
      applicationId: pixCfg.applicationId,
      applicationName: pixCfg.applicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: pixCfg.apiName,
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
  BB_PIX_APPLICATION_ID,
  BB_PIX_APPLICATION_NAME,
  GX_OPERATOR_NAME,
  BB_PIX_LINKED_API_NAME,
  getGlobalExchangePayoutConfig,
  getPixV2QueryConfig,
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
  // Aliases de compatibilidade para chamadas existentes de rota
  executePagamentosPixBatchTransfer: executeGlobalExchangePixWithdraw,
  queryPagamentosBatchStatus: queryBBPixV2ByEndToEndId,
};
