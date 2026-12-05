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

// Reutiliza mTLS, locks atômicos e utilitários Pix v2 (App 306867 · Contrato 99069) em ./pixService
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

// Identificadores oficiais das duas aplicações no Portal Developers BB:
// 1) Entrada Pix V2: App 306867 (GX PIX28 I99069 · Contrato 99069)
// 2) Saída Pagamentos em Lote v1: App 300132 (GX PAGAMENTOS)
const BB_PIX_APPLICATION_ID = '306867';
const BB_PIX_APPLICATION_NAME = 'GX PIX28 I99069';
const BB_PAG_APPLICATION_ID = '300132';
const BB_PAG_APPLICATION_NAME = 'GX PAGAMENTOS';
const GX_OPERATOR_NAME = 'Global Exchange';
const BB_PAG_API_NAME = 'Pagamentos em Lote (v1) · App 300132';
const BB_PIX_LINKED_API_NAME = 'Pix (V2) · App I99069';

const BB_PROD_IP_API_URL = 'https://api-ip.bb.com.br';
const BB_HM_IP_API_URL = 'https://api.hm.bb.com.br';
const BB_PROD_OAUTH_URL = 'https://oauth.bb.com.br/oauth/token';
const BB_HM_OAUTH_URL = 'https://oauth.hm.bb.com.br/oauth/token';
const DEFAULT_BB_PAG_SCOPE = 'pagamentos-lote.transferencias-pix-requisicao pagamentos-lote.lotes-transferencias-pix-info';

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

// Sanitização estrita Anti-SSRF para URLs BB (*.bb.com.br sobre HTTPS) preservando api-ip.bb.com.br e corrigindo typos de DNS
function resolveStrictBBHttpsUrl(rawCandidate, fallbackUrl) {
  const raw = cleanEnvString(rawCandidate);
  if (!raw) return fallbackUrl;
  try {
    let cleaned = raw
      .replace(/^(https?:\/\/)+/i, 'https://')
      .replace(/^:?\/\/+/i, 'https://');
    const parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return fallbackUrl;
    }
    let host = parsed.hostname.toLowerCase();
    if (host === 'api.ip.bb.com.br' || host === 'ip.bb.com.br') {
      host = 'api-ip.bb.com.br';
    } else if (host === 'api.pix.bb.com.br') {
      host = 'api-pix.bb.com.br';
    } else if (host === 'api.oauth.bb.com.br' || host === 'oauth.ip.bb.com.br') {
      host = 'oauth.bb.com.br';
    }
    if (host !== 'bb.com.br' && !host.endsWith('.bb.com.br')) {
      return fallbackUrl;
    }
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `https://${host}${portSuffix}${cleanPath}`.replace(/\/+$/, '');
  } catch {
    return fallbackUrl;
  }
}

function resolveIpApiBaseUrl(isHomolog) {
  if (isHomolog) {
    const hmCand = cleanEnvString(process.env.BB_IP_API_URL || process.env.BB_PAGAMENTOS_API_URL || '');
    if (hmCand) {
      const resolved = resolveStrictBBHttpsUrl(hmCand, BB_HM_IP_API_URL);
      try {
        const h = new URL(resolved).hostname.toLowerCase();
        if (h === 'api.hm.bb.com.br') return resolved.replace(/\/pagamentos-lote\/v1$/i, '');
      } catch {}
    }
    return BB_HM_IP_API_URL;
  }

  const rawOverride = cleanEnvString(process.env.BB_IP_API_URL || process.env.BB_PAGAMENTOS_API_URL || '');
  const resolved = resolveStrictBBHttpsUrl(rawOverride, BB_PROD_IP_API_URL).replace(/\/pagamentos-lote\/v1$/i, '');
  try {
    const h = new URL(resolved).hostname.toLowerCase();
    // Em Produção com mTLS, o endpoint oficial Pagamentos em Lote v1 é exclusivamente api-ip.bb.com.br (nunca api.ip.bb.com.br)
    if (h === 'api-ip.bb.com.br') {
      return resolved;
    }
  } catch {}
  return BB_PROD_IP_API_URL;
}

function resolvePagamentosOAuthUrl(isHomolog) {
  if (isHomolog) {
    return BB_HM_OAUTH_URL;
  }
  return resolveStrictBBHttpsUrl(process.env.BB_OAUTH_URL || '', BB_PROD_OAUTH_URL);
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

  // App 306867 (Pix V2 · Entrada)
  const pixBaseUrl = resolvePixV2E2EBaseUrl(isHomolog);
  const pixClientId = cleanEnvCredential(bbCfg.clientId);
  const pixClientSecret = cleanEnvCredential(bbCfg.clientSecret);
  const pixGwAppKey = sanitizeGwAppKey(process.env.BB_PIX_GW_APP_KEY || bbCfg.gwAppKey, true);

  // App 300132 (GX PAGAMENTOS · Pagamentos em Lote v1 · Saída)
  const ipApiUrl = resolveIpApiBaseUrl(isHomolog);
  const oauthUrl = resolvePagamentosOAuthUrl(isHomolog);
  const pagClientId = cleanEnvCredential(process.env.BB_PAG_CLIENT_ID || '');
  const pagClientSecret = cleanEnvCredential(process.env.BB_PAG_CLIENT_SECRET || '');
  const pagGwAppKey = sanitizeGwAppKey(process.env.BB_PAG_GW_APP_KEY || '', true);
  const pagScope = cleanEnvString(process.env.BB_PAG_SCOPE || DEFAULT_BB_PAG_SCOPE) || DEFAULT_BB_PAG_SCOPE;

  const pagContrato = cleanEnvString(process.env.BB_PAG_CONTRATO || '').replace(/\D/g, '');
  const pagAgencia = cleanEnvString(process.env.BB_PAG_AGENCIA || '').replace(/\D/g, '');
  const pagConta = cleanEnvString(process.env.BB_PAG_CONTA || '').replace(/\D/g, '');
  const pagContaDv = cleanEnvString(process.env.BB_PAG_CONTA_DV || '').replace(/[^0-9Xx]/g, '').toUpperCase();

  const mtlsDiag = getMtlsDiagnostics ? getMtlsDiagnostics({ environment }) : null;
  const hasMtlsCert = !isHomolog && Boolean(mtlsDiag?.hasClientCert || mtlsDiag?.loadedInAgent || cleanEnvString(process.env.BB_MTLS_CERT));
  const hasMtlsKey = !isHomolog && Boolean(mtlsDiag?.hasClientKey || mtlsDiag?.loadedInAgent || cleanEnvString(process.env.BB_MTLS_KEY));

  const hasPagCredentials = Boolean(pagClientId && pagClientSecret && pagGwAppKey);
  const hasPagAccountData = Boolean(pagContrato && pagAgencia && pagConta && pagContaDv !== '');
  const mtlsReady = isHomolog || Boolean(mtlsDiag?.loadedInAgent && !mtlsDiag?.certExpired);

  return {
    // App 300132 (Pagamentos em Lote v1)
    applicationId: BB_PAG_APPLICATION_ID,
    applicationName: BB_PAG_APPLICATION_NAME,
    pixApplicationId: bbCfg.applicationId || BB_PIX_APPLICATION_ID,
    pixApplicationName: bbCfg.applicationName || BB_PIX_APPLICATION_NAME,
    operatorName: GX_OPERATOR_NAME,
    apiName: BB_PAG_API_NAME,
    environment,
    isHomolog,
    oauthUrl,
    ipApiUrl,
    pagamentosBaseUrl: `${ipApiUrl}/pagamentos-lote/v1`,
    lotePixEndpoint: `${ipApiUrl}/pagamentos-lote/v1/lotes-transferencias-pix`,
    loteQueryEndpointTemplate: `${ipApiUrl}/pagamentos-lote/v1/lotes-transferencias-pix/{numeroRequisicao}/solicitacao`,
    transferEndpoint: `${ipApiUrl}/pagamentos-lote/v1/lotes-transferencias-pix`,
    pagClientId,
    pagClientSecret,
    pagGwAppKey,
    pagScope,
    scope: pagScope,
    pagContrato,
    pagAgencia,
    pagConta,
    pagContaDv,
    hasPagClientId: Boolean(pagClientId),
    hasPagClientSecret: Boolean(pagClientSecret),
    hasPagGwAppKey: Boolean(pagGwAppKey),
    hasPagCredentials,
    hasPagAccountData,
    pagReady: Boolean(hasPagCredentials && hasPagAccountData && mtlsReady),

    // App 306867 (Pix V2 · Entrada + E2E Fallback)
    pixBaseUrl,
    e2eEndpointTemplate: `${pixBaseUrl}/pix/{e2eid}`,
    pixScope: bbCfg.scope || 'cob.write cob.read pix.write pix.read',
    clientId: pixClientId,
    clientSecret: pixClientSecret,
    gwAppKey: pixGwAppKey,
    pixGwAppKey,
    hasClientId: Boolean(pixClientId),
    hasClientSecret: Boolean(pixClientSecret),
    hasGwAppKey: Boolean(pixGwAppKey),
    hasPixGwAppKey: Boolean(pixGwAppKey),
    hasMtlsCert,
    hasMtlsKey,
    mtlsReady,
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
    architecture: 'TWO_STAGE_PIX_V2_INBOUND_TO_PAGAMENTOS_LOTE_V1',
    applicationId: cfg.applicationId,
    applicationName: cfg.applicationName,
    pixApplicationId: cfg.pixApplicationId,
    pixApplicationName: cfg.pixApplicationName,
    operatorName: GX_OPERATOR_NAME,
    apiName: cfg.apiName,
    environment: cfg.environment,
    scope: cfg.pagScope,
    pagScope: cfg.pagScope,
    oauthUrl: cfg.oauthUrl,
    ipApiUrl: cfg.ipApiUrl,
    transferEndpoint: cfg.lotePixEndpoint,
    lotePixEndpoint: cfg.lotePixEndpoint,
    loteQueryEndpointTemplate: cfg.loteQueryEndpointTemplate,
    pixE2eQueryEndpoint: cfg.e2eEndpointTemplate,
    webhookPath: '/api/webhook/pix',
    hasPagClientId: cfg.hasPagClientId,
    hasPagClientSecret: cfg.hasPagClientSecret,
    hasPagGwAppKey: cfg.hasPagGwAppKey,
    hasPagCredentials: cfg.hasPagCredentials,
    hasPagAccountData: cfg.hasPagAccountData,
    pagContratoConfigured: Boolean(cfg.pagContrato),
    pagAgenciaConfigured: Boolean(cfg.pagAgencia),
    pagContaConfigured: Boolean(cfg.pagConta),
    pagReady: cfg.pagReady,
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
    ready: Boolean(cfg.pagReady),
    engecemaAccountIsolated: true,
    isolationMode: 'TWO_STAGE_PIX_V2_306867_AND_PAGAMENTOS_LOTE_300132',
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
      ddd: nationalDigits.slice(0, 2),
      phoneNumber: nationalDigits.slice(2),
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
  const listFirst =
    (Array.isArray(data.pagamentos) && data.pagamentos[0]) ||
    (Array.isArray(data.listaPagamentos) && data.listaPagamentos[0]) ||
    (Array.isArray(data.listaTransferencias) && data.listaTransferencias[0]) ||
    (Array.isArray(data.transferencias) && data.transferencias[0]) ||
    null;

  const candidates = [
    data.endToEndId,
    data.e2eId,
    data.e2eid,
    data.e2e,
    data.endToEnd,
    data.idEndToEnd,
    data.autenticacaoBancaria,
    data.codigoAutenticacaoPagamento,
    listFirst?.endToEndId,
    listFirst?.e2eId,
    listFirst?.e2eid,
    listFirst?.autenticacaoBancaria,
    listFirst?.codigoAutenticacaoPagamento,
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
    if (Array.isArray(data.ocorrencias)) {
      data.ocorrencias.forEach((o) => {
        const msg = o?.mensagem || o?.descricao || o?.texto || o?.codigo;
        if (msg) parts.push(String(msg));
      });
    }
    if (Array.isArray(data.listaOcorrencias)) {
      data.listaOcorrencias.forEach((o) => {
        const msg = o?.mensagem || o?.descricao || o?.texto || o?.codigo;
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
      data.motivoDevolucao ||
      data.textoEstado ||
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
 * Autenticação OAuth 2.0 + mTLS dedicada do App 300132 (GX PAGAMENTOS · Pagamentos em Lote v1)
 * Utiliza BB_OAUTH_URL, BB_PAG_CLIENT_ID, BB_PAG_CLIENT_SECRET, BB_PAG_SCOPE, BB_PAG_GW_APP_KEY e mTLS (BB_MTLS_CERT / BB_MTLS_KEY)
 */
async function requestPagamentosOAuthToken(customScope) {
  const cfg = getPagamentosConfig();
  const targetScope =
    typeof customScope === 'string' && customScope.trim()
      ? customScope.trim()
      : (cfg.pagScope || DEFAULT_BB_PAG_SCOPE);

  if (!cfg.pagClientId || !cfg.pagClientSecret || !cfg.pagGwAppKey) {
    const errMsg = 'Credenciais da aplicação GX PAGAMENTOS (BB_PAG_CLIENT_ID, BB_PAG_CLIENT_SECRET, BB_PAG_GW_APP_KEY) não configuradas no servidor.';
    return {
      success: false,
      statusCode: 400,
      httpStatus: 400,
      access_token: '',
      hasAccessToken: false,
      token_type: 'Bearer',
      expires_in: null,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      oauthUrl: cfg.oauthUrl,
      scope: targetScope,
      scopeOmitted: !targetScope,
      bbResponse: { error: 'missing_pagamentos_credentials', message: errMsg },
      raw: errMsg,
      message: errMsg,
    };
  }

  const parsedOAuth = new URL(cfg.oauthUrl);
  let requestUrl = cfg.oauthUrl;
  if (!parsedOAuth.searchParams.has('gw-dev-app-key')) {
    parsedOAuth.searchParams.set('gw-dev-app-key', cfg.pagGwAppKey);
    requestUrl = parsedOAuth.toString();
  }

  const credentials = Buffer.from(`${cfg.pagClientId}:${cfg.pagClientSecret}`).toString('base64');
  let postData = 'grant_type=client_credentials';
  if (targetScope && targetScope !== 'default' && targetScope !== 'none') {
    postData += `&scope=${encodeURIComponent(targetScope)}`;
  }

  const agent = createBBAgent({
    useMtls: !cfg.isHomolog,
    environment: cfg.environment,
  });

  try {
    const res = await executeHttpOrHttpsRequest({
      url: requestUrl,
      method: 'POST',
      agent,
      timeoutMs: 15000,
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData),
        'gw-dev-app-key': cfg.pagGwAppKey,
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'GlobalExchange-PagamentosLote/1.0',
      },
      body: postData,
    });

    const statusCode = Number(res.statusCode) || 500;
    const parsedData = res.data;
    const ok = statusCode >= 200 && statusCode < 300 && Boolean(parsedData?.access_token);

    if (ok) {
      return {
        success: true,
        statusCode,
        httpStatus: statusCode,
        access_token: parsedData.access_token,
        hasAccessToken: true,
        token_type: parsedData.token_type || 'Bearer',
        expires_in: parsedData.expires_in ?? null,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        oauthUrl: cfg.oauthUrl,
        scope: parsedData.scope || targetScope,
        scopeOmitted: !targetScope,
        bbResponse: sanitizeOAuthResponseForClient(parsedData),
        raw: res.raw || '',
        message: 'Autenticação OAuth 2.0 + mTLS da aplicação GX PAGAMENTOS (App 300132) realizada com sucesso!',
      };
    }

    const errMsg = extractBBErrorDetail(parsedData, res.raw, statusCode);
    return {
      success: false,
      statusCode,
      httpStatus: statusCode,
      access_token: '',
      hasAccessToken: false,
      token_type: 'Bearer',
      expires_in: null,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      oauthUrl: cfg.oauthUrl,
      scope: targetScope,
      scopeOmitted: !targetScope,
      bbResponse: parsedData || { httpStatus: statusCode, error: errMsg },
      raw: res.raw || '',
      message: `Falha OAuth2 App 300132 (HTTP ${statusCode}): ${errMsg}`,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errMsg = err?.message || 'Erro de comunicação mTLS com OAuth2 do Banco do Brasil (App 300132).';
    return {
      success: false,
      statusCode,
      httpStatus: statusCode,
      access_token: '',
      hasAccessToken: false,
      token_type: 'Bearer',
      expires_in: null,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      oauthUrl: cfg.oauthUrl,
      scope: targetScope,
      scopeOmitted: !targetScope,
      bbResponse: { error: err?.code || 'oauth_network_error', message: errMsg, httpStatus: statusCode },
      raw: errMsg,
      message: errMsg,
    };
  }
}

/**
 * Estorno atômico e idempotente de saque rejeitado ou devolvido pelo Banco do Brasil.
 * Protegido por withGxDataLock contra estorno duplicado ou estorno de saque já concluído.
 */
async function refundWithdrawalAtomic({
  txid,
  numeroRequisicao,
  reason,
  httpStatus,
  bbResponse,
  bbStateDetail,
  codigoEstado,
}) {
  const cleanTxid = String(txid || '').trim();
  const cleanReq = String(numeroRequisicao || '').trim();
  const cleanReason = String(reason || 'Lote de saída rejeitado ou devolvido pelo Banco do Brasil.').trim();

  if (!cleanTxid && !cleanReq) {
    return { success: false, refunded: false, error: 'TXID ou numeroRequisicao obrigatório para estorno.' };
  }

  return withGxDataLock(async () => {
    const data = readGxData();
    if (!Array.isArray(data.movements)) data.movements = [];
    if (!Array.isArray(data.ledger)) data.ledger = [];
    if (!data.brlBalances) data.brlBalances = {};
    if (!data.usdtBalances) data.usdtBalances = {};
    if (!Array.isArray(data.clients)) data.clients = [];

    const mov = data.movements.find((m) =>
      (cleanTxid && (m.txid === cleanTxid || m.id === cleanTxid)) ||
      (cleanReq && (String(m.numeroRequisicao || '') === cleanReq || String(m.bbPagamentosProtocol || '') === cleanReq))
    );

    if (!mov) {
      return { success: false, refunded: false, error: 'Ordem de saque não encontrada para estorno.' };
    }

    const st = String(mov.status || '').toUpperCase();
    const bst = String(mov.bankStatus || '').toUpperCase();

    if (st === 'ESTORNADO' || st === 'CANCELADO' || bst === 'ESTORNADO_CUSTODIA' || mov.refundedAt) {
      return {
        success: true,
        refunded: false,
        alreadyRefunded: true,
        txid: mov.txid || mov.id,
        status: mov.status,
        message: 'Saque já estornado anteriormente (proteção contra estorno duplicado).',
      };
    }

    if (
      st === 'CONCLUIDO' ||
      bst === 'CONCLUIDO' ||
      st === 'CONCLUIDO_PAGO_BB' ||
      bst === 'CONCLUIDO_PAGO_BB' ||
      st === 'CONFIRMADO' ||
      bst === 'LIQUIDADO_BANCO_DO_BRASIL'
    ) {
      return {
        success: false,
        refunded: false,
        alreadySettled: true,
        txid: mov.txid || mov.id,
        status: mov.status,
        error: 'Saque já concluído no Banco do Brasil; estorno bloqueado.',
      };
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const refundAmt = Number(mov.value) || 0;
    const usdBrlRate = Number(data.usdBrlRate) || 5.43;
    const em = String(mov.clientEmail || '').toLowerCase().trim();

    if (refundAmt > 0 && em) {
      const isGeoni =
        em.includes('geoni') ||
        em.includes('matos') ||
        em === 'geonimatos31@hotmail.com' ||
        em === 'geonimatos31@gmail.com';
      const targetEmails = isGeoni
        ? ['geonimatos31@hotmail.com', 'geonimatos31@gmail.com', 'geonicesar31@hotmail.com']
        : [em];

      const currentBal = Number(data.brlBalances[em] ?? data.clients.find((c) => (c.email || '').toLowerCase().trim() === em)?.balanceBrl ?? 0);
      const newBal = Number((currentBal + refundAmt).toFixed(2));
      const newUsdt = Number((newBal / usdBrlRate).toFixed(2));

      targetEmails.forEach((targetEm) => {
        data.brlBalances[targetEm] = newBal;
        data.usdtBalances[targetEm] = newUsdt;
      });

      data.clients.forEach((cl) => {
        const cEm = (cl.email || '').toLowerCase().trim();
        if (cEm === em || (isGeoni && targetEmails.includes(cEm))) {
          cl.balanceBrl = newBal;
          cl.balanceUsdt = newUsdt;
          cl.walletBalance = newBal;
          cl.updatedAt = nowIso;
        }
      });
    }

    const finalStateDetail =
      bbStateDetail ||
      `ESTORNADO · Lote rejeitado/devolvido pelo Banco do Brasil (${cleanReason}). Saldo restituído ao cliente.`;

    mov.status = 'ESTORNADO';
    mov.bankStatus = 'ESTORNADO_CUSTODIA';
    mov.loteDispatchState = 'REJECTED_REFUNDED';
    mov.refundedAt = nowIso;
    mov.updatedAt = nowIso;
    mov.errorDetail = cleanReason;
    mov.bbStateDetail = finalStateDetail;
    mov.note = finalStateDetail;
    if (httpStatus !== undefined) mov.bbPagamentosHttpStatus = httpStatus;
    if (bbResponse !== undefined) mov.bbPagamentosResponse = bbResponse;
    if (codigoEstado !== undefined && codigoEstado !== null) mov.codigoEstado = codigoEstado;

    data.movements.unshift({
      id: `ESTORNO-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      txid: `EST-${(mov.txid || mov.id).slice(0, 24)}`,
      clientId: mov.clientId || em,
      clientEmail: em,
      clientName: mov.clientName || em,
      type: 'ESTORNO DE SAQUE',
      description: `Estorno Automático Pagamentos em Lote BB: R$ ${refundAmt.toFixed(2)} devolvidos ao saldo (Ref: ${(mov.txid || mov.id).slice(0, 14)}) · Motivo: ${cleanReason}`,
      value: refundAmt,
      currency: 'BRL',
      status: 'CONFIRMADO',
      createdAt: nowIso,
      note: finalStateDetail,
    });

    const ledgerEntry = data.ledger.find((l) => l.txid === mov.txid || l.txid === mov.id);
    if (ledgerEntry) {
      ledgerEntry.status = `Estornado · Rejeitado/Devolvido BB (${cleanReason})`;
    }

    data.ledger.unshift({
      id: `LEDGER-ESTORNO-${Date.now()}`,
      type: 'Estorno Automático de Saque',
      counterparty: `Banco do Brasil (App 300132) -> Saldo Cliente ${mov.clientName || em}`,
      amountGx: 0,
      amountBrl: refundAmt,
      amountUsdt: Number((refundAmt / usdBrlRate).toFixed(2)),
      txid: mov.txid || mov.id,
      timestamp: now.toLocaleString('pt-BR'),
      status: 'Estornado para Custódia',
      beneficiaryEmail: em,
      notes: finalStateDetail,
    });

    writeGxDataAtomic(data);

    return {
      success: true,
      refunded: true,
      alreadyRefunded: false,
      txid: mov.txid || mov.id,
      refundAmount: refundAmt,
      reason: cleanReason,
      status: 'ESTORNADO',
      message: finalStateDetail,
    };
  });
}

function getBrasiliaDateInt() {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).formatToParts(new Date());
    const d = parts.find((p) => p.type === 'day')?.value || '01';
    const m = parts.find((p) => p.type === 'month')?.value || '01';
    const y = parts.find((p) => p.type === 'year')?.value || '2026';
    return Number(`${d}${m}${y}`);
  } catch {
    const now = new Date();
    const d = String(now.getUTCDate()).padStart(2, '0');
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    const y = String(now.getUTCFullYear());
    return Number(`${d}${m}${y}`);
  }
}

function buildPagamentosLoteTransferItem({
  numAmount,
  destinationType,
  pixKey,
  pixKeyType,
  bankAgency,
  bankAccount,
  accountDigit,
  clientDocument,
  description,
}) {
  const baseItem = {
    data: getBrasiliaDateInt(),
    valor: Number(numAmount.toFixed(2)),
    descricaoPagamento: sanitizeText(description || 'Saque Global Exchange', 40) || 'Saque Global Exchange',
  };

  if (destinationType === 'bb_account' && !pixKey) {
    const docDigits = String(clientDocument || '').replace(/\D/g, '');
    const item = {
      ...baseItem,
      formaIdentificacao: 5,
      numeroCOMPE: 1,
      tipoConta: 1,
      agencia: Number(String(bankAgency).replace(/\D/g, '')),
      conta: Number(String(bankAccount).replace(/\D/g, '')),
      digitoVerificadorConta: String(accountDigit || '0').trim().slice(0, 2),
    };
    if (docDigits.length === 11) item.cpf = Number(docDigits);
    else if (docDigits.length === 14) item.cnpj = Number(docDigits);
    return { valid: true, item, destinoEscolhido: `Conta Corrente BB Ag: ${bankAgency} Cc: ${bankAccount}${accountDigit ? `-${accountDigit}` : ''}` };
  }

  const keyInfo = inferPixKeyDescriptor(pixKey, pixKeyType);
  if (!keyInfo.valid) {
    return { valid: false, error: keyInfo.error };
  }

  if (keyInfo.keyType === 'TELEFONE') {
    return {
      valid: true,
      item: {
        ...baseItem,
        formaIdentificacao: 1,
        dddTelefone: Number(keyInfo.ddd),
        telefone: Number(keyInfo.phoneNumber),
      },
      destinoEscolhido: `Chave Pix TELEFONE: ${keyInfo.normalizedKey}`,
    };
  }

  if (keyInfo.keyType === 'EMAIL') {
    return {
      valid: true,
      item: {
        ...baseItem,
        formaIdentificacao: 2,
        email: keyInfo.normalizedKey,
      },
      destinoEscolhido: `Chave Pix EMAIL: ${keyInfo.normalizedKey}`,
    };
  }

  if (keyInfo.keyType === 'CPF') {
    return {
      valid: true,
      item: {
        ...baseItem,
        formaIdentificacao: 3,
        cpf: Number(keyInfo.normalizedKey),
      },
      destinoEscolhido: `Chave Pix CPF: ${keyInfo.normalizedKey}`,
    };
  }

  if (keyInfo.keyType === 'CNPJ') {
    return {
      valid: true,
      item: {
        ...baseItem,
        formaIdentificacao: 3,
        cnpj: Number(keyInfo.normalizedKey),
      },
      destinoEscolhido: `Chave Pix CNPJ: ${keyInfo.normalizedKey}`,
    };
  }

  return {
    valid: true,
    item: {
      ...baseItem,
      formaIdentificacao: 4,
      identificacaoAleatoria: keyInfo.normalizedKey,
    },
    destinoEscolhido: `Chave Pix EVP: ${keyInfo.normalizedKey}`,
  };
}

function classifyBBEstadoPagamento(rawState) {
  const upper = String(rawState || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase();

  if (!upper) return 'UNKNOWN';

  const isNegatedPaid = upper.includes('NAO PAGO') || upper.includes('NAO_PAGO') || upper.includes('NAO EFETIVADO') || upper.includes('NAO_EFETIVADO');
  if (
    isNegatedPaid ||
    upper.includes('REJEITAD') ||
    upper.includes('DEVOLVID') ||
    upper.includes('CANCELAD') ||
    upper.includes('RECUSAD') ||
    upper.includes('BLOQUEAD') ||
    upper.includes('INCONSISTENT') ||
    upper.includes('ESTORNAD') ||
    upper.includes('FALH') ||
    upper === 'ERRO'
  ) {
    return 'REJECTED';
  }

  if (
    upper === 'PAGO' ||
    upper === 'EFETIVADO' ||
    upper === 'EFETIVADA' ||
    upper === 'CONCLUIDO' ||
    upper === 'LIQUIDADO' ||
    upper.startsWith('PAGO ') ||
    upper.startsWith('EFETIVADO ')
  ) {
    return 'PAID';
  }

  return 'PROCESSING';
}

function extractPagamentosIdentifiers(rawData, fallbackReqNum = '') {
  if (!rawData || typeof rawData !== 'object') {
    return {
      numeroRequisicao: fallbackReqNum ? String(fallbackReqNum) : '',
      identificadorPagamento: '',
      estadoPagamento: '',
      codigoEstado: undefined,
      endToEndId: '',
      matchedItem: null,
    };
  }

  const list =
    (Array.isArray(rawData.listaTransferencias) && rawData.listaTransferencias) ||
    (Array.isArray(rawData.listaPagamentos) && rawData.listaPagamentos) ||
    (Array.isArray(rawData.pagamentos) && rawData.pagamentos) ||
    (Array.isArray(rawData.transferencias) && rawData.transferencias) ||
    [];
  const firstItem = list[0] && typeof list[0] === 'object' ? list[0] : null;

  const numeroRequisicao = String(
    rawData.numeroRequisicao ??
      rawData.numeroRequisicaoPagamento ??
      firstItem?.numeroRequisicao ??
      fallbackReqNum ??
      ''
  ).trim();

  const identificadorPagamento = String(
    rawData.identificadorPagamento ??
      rawData.codigoIdentificadorPagamento ??
      firstItem?.identificadorPagamento ??
      firstItem?.codigoIdentificadorPagamento ??
      firstItem?.identificacaoPagamento ??
      firstItem?.id ??
      ''
  ).trim();

  const estadoPagamento = String(
    firstItem?.estadoPagamento ??
      firstItem?.textoEstado ??
      rawData.estadoPagamento ??
      rawData.textoEstado ??
      rawData.estadoRequisicao ??
      rawData.estado ??
      ''
  ).trim();

  const codigoEstado =
    firstItem?.codigoEstado ??
    firstItem?.codigoTextoEstado ??
    rawData.codigoEstado ??
    rawData.codigoTextoEstado;

  const endToEndId = extractEndToEndId(firstItem || rawData) || extractEndToEndId(rawData);

  return {
    numeroRequisicao,
    identificadorPagamento,
    estadoPagamento,
    codigoEstado,
    endToEndId,
    matchedItem: firstItem,
  };
}

/**
 * ETAPA 2 — REPASSE AUTOMÁTICO VIA API PAGAMENTOS EM LOTE (v1) DA APLICAÇÃO GX PAGAMENTOS (ID 300132)
 * POST {BB_IP_API_URL}/pagamentos-lote/v1/lotes-transferencias-pix?gw-dev-app-key={BB_PAG_GW_APP_KEY}
 * Autenticado via OAuth2 (BB_OAUTH_URL + BB_PAG_CLIENT_ID + BB_PAG_CLIENT_SECRET + BB_PAG_SCOPE) e mTLS (BB_MTLS_CERT + BB_MTLS_KEY).
 * Conta debitada preenchida com BB_PAG_CONTRATO, BB_PAG_AGENCIA, BB_PAG_CONTA e BB_PAG_CONTA_DV.
 */
async function dispatchPagamentosLotePixTransfer(params = {}) {
  const cfg = getPagamentosConfig();
  const baseMov = params.movement && typeof params.movement === 'object' ? params.movement : null;
  const cleanTxid = String(params.txid || baseMov?.txid || baseMov?.id || '').trim();
  const inboundEndToEndId = String(params.inboundEndToEndId || baseMov?.inboundEndToEndId || '').trim();

  // Guarda atômica pré-disparo: impede envio duplicado se outro worker ou webhook já gerou numeroRequisicao / concluiu / estornou
  const preCheck = await withGxDataLock(async () => {
    const data = readGxData();
    if (!Array.isArray(data.movements)) data.movements = [];
    const mov = cleanTxid
      ? data.movements.find((m) => m.txid === cleanTxid || m.id === cleanTxid)
      : null;

    if (mov) {
      const st = String(mov.status || '').toUpperCase();
      const bst = String(mov.bankStatus || '').toUpperCase();

      if (
        st === 'CONCLUIDO' ||
        bst === 'CONCLUIDO' ||
        st === 'CONCLUIDO_PAGO_BB' ||
        bst === 'CONCLUIDO_PAGO_BB' ||
        st === 'CONFIRMADO' ||
        bst === 'LIQUIDADO_BANCO_DO_BRASIL'
      ) {
        return {
          blocked: true,
          statusCode: 409,
          message: 'Saque já concluído/compensado; disparo Pagamentos em Lote bloqueado para evitar duplicidade.',
          mov,
        };
      }

      if (st === 'ESTORNADO' || st === 'CANCELADO' || bst === 'ESTORNADO_CUSTODIA' || mov.refundedAt) {
        return {
          blocked: true,
          statusCode: 409,
          message: 'Saque já estornado para a custódia; disparo Pagamentos em Lote bloqueado.',
          mov,
        };
      }

      if (mov.numeroRequisicao || mov.bbPagamentosProtocol || mov.loteDispatchState === 'DISPATCHED') {
        return {
          blocked: true,
          alreadyDispatched: true,
          statusCode: 200,
          numeroRequisicao: String(mov.numeroRequisicao || mov.bbPagamentosProtocol),
          identificadorPagamento: String(mov.identificadorPagamento || mov.bbPagamentosIdentificador || ''),
          mov,
        };
      }
    }

    return { blocked: false, mov, clients: data.clients || [] };
  });

  if (preCheck.blocked) {
    if (preCheck.alreadyDispatched) {
      return {
        success: true,
        alreadyDispatched: true,
        status: preCheck.mov?.status || 'AGUARDANDO_COMPENSACAO_SPI',
        statusCode: 200,
        httpStatus: 200,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        txid: cleanTxid,
        inboundEndToEndId: preCheck.mov?.inboundEndToEndId || inboundEndToEndId,
        numeroRequisicao: preCheck.numeroRequisicao,
        identificadorPagamento: preCheck.identificadorPagamento,
        endToEndId: preCheck.mov?.endToEndId || '',
        isSettledInBB: false,
        isProcessingInBB: true,
        isRejectedInBB: false,
        message: `Lote já despachado anteriormente (Req ${preCheck.numeroRequisicao}); proteção idempotente ativada.`,
      };
    }

    return {
      success: false,
      statusCode: preCheck.statusCode || 409,
      httpStatus: preCheck.statusCode || 409,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      txid: cleanTxid,
      bbResponse: { error: 'dispatch_blocked', message: preCheck.message },
      message: preCheck.message,
    };
  }

  const existingMov = preCheck.mov || baseMov;
  const effectiveTxid = cleanTxid || `0x${crypto.randomBytes(16).toString('hex')}`;
  const originMeta = resolveClientOriginMetadata(params, existingMov, preCheck.clients || []);
  const effectiveAmount = params.amount !== undefined ? Number(params.amount) : Number(existingMov?.value);
  const numAmount = Number(Number(effectiveAmount).toFixed(2));

  if (!Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000000) {
    return {
      success: false,
      stage: 'validation',
      statusCode: 400,
      httpStatus: 400,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      txid: effectiveTxid,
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

  const builtItem = buildPagamentosLoteTransferItem({
    numAmount,
    destinationType,
    pixKey: effectivePixKey,
    pixKeyType: effectivePixKeyType,
    bankAgency,
    bankAccount,
    accountDigit,
    clientDocument: originMeta.clientDocument,
    description: params.description || existingMov?.description || `Saque GX ${originMeta.clientName}`,
  });

  if (!builtItem.valid) {
    return {
      success: false,
      stage: 'validation',
      statusCode: 400,
      httpStatus: 400,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      txid: effectiveTxid,
      bbResponse: { error: 'invalid_destination', message: builtItem.error },
      message: builtItem.error,
    };
  }

  // Validação rigorosa de configuração do App 300132 (GX PAGAMENTOS)
  const missingVars = [];
  if (!cfg.pagClientId) missingVars.push('BB_PAG_CLIENT_ID');
  if (!cfg.pagClientSecret) missingVars.push('BB_PAG_CLIENT_SECRET');
  if (!cfg.pagGwAppKey) missingVars.push('BB_PAG_GW_APP_KEY');
  if (!cfg.pagContrato) missingVars.push('BB_PAG_CONTRATO');
  if (!cfg.pagAgencia) missingVars.push('BB_PAG_AGENCIA');
  if (!cfg.pagConta) missingVars.push('BB_PAG_CONTA');
  if (cfg.pagContaDv === '') missingVars.push('BB_PAG_CONTA_DV');
  if (!cfg.isHomolog && !cfg.mtlsReady) missingVars.push('BB_MTLS_CERT / BB_MTLS_KEY');

  if (missingVars.length > 0) {
    const configMsg = `Configuração incompleta da API Pagamentos em Lote (v1) · GX PAGAMENTOS (App 300132): informe ${missingVars.join(', ')} no servidor.`;
    await withGxDataLock(async () => {
      try {
        const data = readGxData();
        const mov = (data.movements || []).find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
        if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
          mov.loteDispatchState = 'CONFIG_ERROR';
          mov.status = 'ERRO_BB';
          mov.bankStatus = 'ERRO_CONFIGURACAO_PAG_LOTE';
          mov.errorDetail = configMsg;
          mov.bbStateDetail = configMsg;
          mov.note = configMsg;
          mov.updatedAt = new Date().toISOString();
          writeGxDataAtomic(data);
        }
      } catch {}
    });

    return {
      success: false,
      stage: 'pagamentos_configuration',
      status: 'ERRO_BB',
      statusCode: 503,
      httpStatus: 503,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      endpoint: cfg.lotePixEndpoint,
      txid: effectiveTxid,
      inboundEndToEndId,
      bbResponse: { error: 'missing_pagamentos_lote_config', message: configMsg, missingVars },
      message: configMsg,
    };
  }

  // Autenticação OAuth2 (App 300132) com mTLS
  const oauthRes = await requestPagamentosOAuthToken();
  if (!oauthRes.success || !oauthRes.access_token) {
    const oauthErr = oauthRes.message || 'Falha OAuth2 na aplicação GX PAGAMENTOS (App 300132).';
    await withGxDataLock(async () => {
      try {
        const data = readGxData();
        const mov = (data.movements || []).find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
        if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
          mov.loteDispatchState = 'OAUTH_ERROR';
          mov.status = 'ERRO_BB';
          mov.bankStatus = 'ERRO_AUTENTICACAO_BB';
          mov.bbPagamentosHttpStatus = oauthRes.httpStatus || 401;
          mov.bbPagamentosResponse = oauthRes.bbResponse;
          mov.errorDetail = oauthErr;
          mov.bbStateDetail = oauthErr;
          mov.note = oauthErr;
          mov.updatedAt = new Date().toISOString();
          writeGxDataAtomic(data);
        }
      } catch {}
    });

    return {
      success: false,
      stage: 'oauth',
      status: 'ERRO_BB',
      statusCode: oauthRes.statusCode || 401,
      httpStatus: oauthRes.httpStatus || 401,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      oauthUrl: cfg.oauthUrl,
      endpoint: cfg.lotePixEndpoint,
      txid: effectiveTxid,
      inboundEndToEndId,
      bbResponse: sanitizeOAuthResponseForClient(oauthRes.bbResponse),
      message: oauthErr,
    };
  }

  const generatedReqNum = crypto.randomInt(1000000, 9999999);
  const requestPayload = {
    numeroRequisicao: generatedReqNum,
    numeroContratoPagamento: Number(cfg.pagContrato),
    agenciaDebito: Number(cfg.pagAgencia),
    contaCorrenteDebito: Number(cfg.pagConta),
    digitoVerificadorContaCorrente: String(cfg.pagContaDv),
    tipoPagamento: 128,
    listaTransferencias: [builtItem.item],
  };

  const safeDisplayUrl = cfg.lotePixEndpoint;
  const fullDispatchUrl = `${safeDisplayUrl}?gw-dev-app-key=${encodeURIComponent(cfg.pagGwAppKey)}`;
  const agent = createBBAgent({
    useMtls: !cfg.isHomolog,
    environment: cfg.environment,
  });
  const nowIso = new Date().toISOString();

  try {
    const httpRes = await executeHttpOrHttpsRequest({
      url: fullDispatchUrl,
      method: 'POST',
      agent,
      timeoutMs: 15000,
      headers: {
        Authorization: `Bearer ${oauthRes.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'gw-dev-app-key': cfg.pagGwAppKey,
        'User-Agent': 'GlobalExchange-PagamentosLote/1.0',
      },
      body: JSON.stringify(requestPayload),
    });

    const httpStatus = Number(httpRes.statusCode) || 502;
    const rawData = httpRes.data && typeof httpRes.data === 'object' ? httpRes.data : null;
    const ids = extractPagamentosIdentifiers(rawData, generatedReqNum);
    const stateClass = classifyBBEstadoPagamento(ids.estadoPagamento);

    // Se o BB rejeitou ou devolveu o lote sincronamente -> registra motivo real e estorna saldo bloqueado
    if (httpStatus < 200 || httpStatus >= 300 || stateClass === 'REJECTED') {
      const errDetail = extractBBErrorDetail(rawData, httpRes.raw, httpStatus);
      const bbStateDetail = `Lote rejeitado pelo Banco do Brasil (App 300132 · HTTP ${httpStatus}): ${errDetail}`;
      const refundRes = await refundWithdrawalAtomic({
        txid: effectiveTxid,
        numeroRequisicao: ids.numeroRequisicao,
        reason: errDetail,
        httpStatus,
        bbResponse: rawData || { httpStatus, raw: httpRes.raw },
        bbStateDetail,
        codigoEstado: ids.codigoEstado,
      });

      return {
        success: false,
        stage: 'pagamentos_lote_dispatch',
        status: refundRes?.refunded || refundRes?.alreadyRefunded ? 'ESTORNADO' : 'ERRO_BB',
        statusCode: httpStatus >= 400 ? httpStatus : 422,
        httpStatus,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        endpoint: safeDisplayUrl,
        respondingUrl: safeDisplayUrl,
        txid: effectiveTxid,
        inboundEndToEndId,
        numeroRequisicao: ids.numeroRequisicao,
        identificadorPagamento: ids.identificadorPagamento,
        estadoPagamento: ids.estadoPagamento || 'REJEITADO',
        bbStateDetail,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: true,
        isRefunded: Boolean(refundRes?.refunded || refundRes?.alreadyRefunded),
        rejectionReason: errDetail,
        origemConta: originMeta.origemConta,
        destinoEscolhido: builtItem.destinoEscolhido,
        bbResponse: rawData || { httpStatus, raw: httpRes.raw },
        raw: httpRes.raw || '',
        message: `${bbStateDetail}${refundRes?.refunded ? ' Saldo estornado automaticamente para o cliente.' : ''}`,
      };
    }

    const isSyncPaid = stateClass === 'PAID' && Boolean(ids.endToEndId);
    const bbStateDetail = isSyncPaid
      ? `CONCLUIDO · Repasse efetivado via Pagamentos em Lote v1 (Req ${ids.numeroRequisicao} · Ident ${ids.identificadorPagamento || 'N/I'} · E2E ${ids.endToEndId})`
      : `AGUARDANDO_COMPENSACAO_SPI · Repasse disparado via Pagamentos em Lote v1 (App 300132 · Req ${ids.numeroRequisicao}${ids.identificadorPagamento ? ` · Ident ${ids.identificadorPagamento}` : ''}). Aguardando liquidação final (${ids.estadoPagamento || 'EM_PROCESSAMENTO'}).`;

    await withGxDataLock(async () => {
      try {
        const data = readGxData();
        if (!Array.isArray(data.movements)) data.movements = [];
        if (!Array.isArray(data.ledger)) data.ledger = [];

        const mov = data.movements.find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
        if (mov && mov.status !== 'ESTORNADO') {
          mov.clientDocument = originMeta.clientDocument || mov.clientDocument;
          mov.accountType = originMeta.accountType;
          mov.origemConta = originMeta.origemConta;
          mov.destinoEscolhido = builtItem.destinoEscolhido;
          if (inboundEndToEndId) mov.inboundEndToEndId = inboundEndToEndId;
          mov.numeroRequisicao = ids.numeroRequisicao;
          mov.identificadorPagamento = ids.identificadorPagamento || mov.identificadorPagamento;
          mov.bbPagamentosProtocol = ids.numeroRequisicao;
          mov.bbPagamentosIdentificador = ids.identificadorPagamento || mov.bbPagamentosIdentificador;
          mov.bbPagamentosContrato = cfg.pagContrato;
          mov.bbPagamentosHttpStatus = httpStatus;
          mov.bbPagamentosResponse = rawData || { httpStatus, numeroRequisicao: ids.numeroRequisicao };
          mov.bbPagamentosRespondingUrl = safeDisplayUrl;
          mov.loteDispatchState = 'DISPATCHED';
          if (ids.codigoEstado !== undefined && ids.codigoEstado !== null) {
            mov.codigoEstado = ids.codigoEstado;
          }
          mov.updatedAt = nowIso;
          mov.errorDetail = undefined;
          mov.bbStateDetail = bbStateDetail;
          mov.note = bbStateDetail;

          if (isSyncPaid) {
            mov.endToEndId = ids.endToEndId;
            mov.status = 'CONCLUIDO';
            mov.bankStatus = 'CONCLUIDO';
            mov.settledAt = nowIso;
          } else {
            mov.status = 'AGUARDANDO_COMPENSACAO_SPI';
            mov.bankStatus = 'PROCESSANDO_LOTE_BB';
            mov.settledAt = undefined;
          }

          const ledgerEntry = data.ledger.find((l) => l.txid === effectiveTxid);
          if (ledgerEntry) {
            ledgerEntry.status = isSyncPaid
              ? `Concluído · Pago Pagamentos em Lote BB (Req ${ids.numeroRequisicao} · E2E ${ids.endToEndId})`
              : `Processando Lote BB (Req ${ids.numeroRequisicao} · Ident ${ids.identificadorPagamento || 'N/I'})`;
          }

          writeGxDataAtomic(data);
        }
      } catch (persistErr) {
        console.error('[Pagamentos em Lote BB] Erro ao persistir numeroRequisicao/identificadorPagamento:', persistErr?.message);
      }
    });

    if (!isSyncPaid && ids.numeroRequisicao) {
      schedulePagamentosSettlementPolling({
        txid: effectiveTxid,
        numeroRequisicao: String(ids.numeroRequisicao),
        identificadorPagamento: ids.identificadorPagamento || '',
      });
    }

    return {
      success: true,
      stage: 'pagamentos_lote_dispatch',
      status: isSyncPaid ? 'CONCLUIDO' : 'AGUARDANDO_COMPENSACAO_SPI',
      statusCode: httpStatus,
      httpStatus,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      endpoint: safeDisplayUrl,
      respondingUrl: safeDisplayUrl,
      txid: effectiveTxid,
      inboundEndToEndId,
      numeroRequisicao: ids.numeroRequisicao,
      identificadorPagamento: ids.identificadorPagamento,
      endToEndId: isSyncPaid ? ids.endToEndId : '',
      estadoPagamento: ids.estadoPagamento || (isSyncPaid ? 'PAGO' : 'PROCESSANDO'),
      bbPagamentosContrato: cfg.pagContrato,
      bbStateDetail,
      isSettledInBB: isSyncPaid,
      isProcessingInBB: !isSyncPaid,
      isRejectedInBB: false,
      origemConta: originMeta.origemConta,
      destinoEscolhido: builtItem.destinoEscolhido,
      liquidationMode: 'TWO_STAGE_PIX_V2_TO_PAGAMENTOS_LOTE_V1',
      autoTrackingScheduled: !isSyncPaid,
      autoTrackingDelayMs: 3000,
      bbResponse: rawData || { httpStatus, numeroRequisicao: ids.numeroRequisicao, identificadorPagamento: ids.identificadorPagamento },
      raw: httpRes.raw || '',
      message: bbStateDetail,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errMsg = err?.message || 'Erro de comunicação mTLS ao disparar lote na API Pagamentos em Lote (v1).';

    await withGxDataLock(async () => {
      try {
        const data = readGxData();
        const mov = (data.movements || []).find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
        if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
          mov.loteDispatchState = 'NETWORK_ERROR';
          mov.bbPagamentosHttpStatus = statusCode;
          mov.bbPagamentosResponse = { error: err?.code || 'bb_network_error', message: errMsg };
          mov.bbPagamentosRespondingUrl = safeDisplayUrl;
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
      stage: 'pagamentos_lote_dispatch',
      status: 'ERRO_BB',
      statusCode,
      httpStatus: statusCode,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      endpoint: safeDisplayUrl,
      txid: effectiveTxid,
      inboundEndToEndId,
      bbResponse: { error: err?.code || 'bb_network_error', message: errMsg, httpStatus: statusCode },
      raw: errMsg,
      message: `Erro ao comunicar com API Pagamentos em Lote BB (App 300132): ${errMsg}`,
    };
  }
}

/**
 * ETAPA 3 — CONSULTA DE LIQUIDAÇÃO FINAL NA API PAGAMENTOS EM LOTE (v1) (APP 300132 · GX PAGAMENTOS)
 * GET {BB_IP_API_URL}/pagamentos-lote/v1/lotes-transferencias-pix/{numeroRequisicao}/solicitacao?gw-dev-app-key={BB_PAG_GW_APP_KEY}
 * - Quando estadoPagamento for "PAGO" ou "EFETIVADO": salva endToEndId final da transferência ao cliente e atualiza saque para CONCLUIDO.
 * - Quando o lote for rejeitado ou devolvido pelo BB: registra motivo real da ocorrência e estorna saldo bloqueado do cliente.
 */
async function queryPagamentosLoteSolicitacao(params = {}) {
  const cfg = getPagamentosConfig();
  const cleanTxid = String(params.txid || '').trim();
  const dataSnapshot = readGxData();

  let existingMov = null;
  if (cleanTxid) {
    existingMov = (dataSnapshot.movements || []).find((m) => m.txid === cleanTxid || m.id === cleanTxid) || null;
  } else if (params.numeroRequisicao) {
    const reqStr = String(params.numeroRequisicao).trim();
    existingMov = (dataSnapshot.movements || []).find(
      (m) => String(m.numeroRequisicao || '') === reqStr || String(m.bbPagamentosProtocol || '') === reqStr
    ) || null;
  }

  const targetReqNum = String(
    params.numeroRequisicao ||
      existingMov?.numeroRequisicao ||
      existingMov?.bbPagamentosProtocol ||
      ''
  ).trim();
  const targetIdentificador = String(
    params.identificadorPagamento ||
      existingMov?.identificadorPagamento ||
      existingMov?.bbPagamentosIdentificador ||
      ''
  ).trim();

  if (!targetReqNum) {
    return {
      success: false,
      stage: 'query_lote_solicitacao',
      statusCode: 400,
      httpStatus: 400,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      txid: cleanTxid || undefined,
      bbResponse: {
        error: 'missing_numero_requisicao',
        message: 'numeroRequisicao ainda não gerado. Aguarde a confirmação de entrada Pix V2 no Webhook (/api/webhook/pix) para disparar o lote na API Pagamentos em Lote v1.',
      },
      message: 'numeroRequisicao obrigatório para consultar /solicitacao na API Pagamentos em Lote v1.',
    };
  }

  if (!cfg.pagClientId || !cfg.pagClientSecret || !cfg.pagGwAppKey) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: 400,
      httpStatus: 400,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      txid: cleanTxid || existingMov?.txid,
      numeroRequisicao: targetReqNum,
      bbResponse: {
        error: 'missing_pagamentos_credentials',
        message: 'Credenciais da aplicação GX PAGAMENTOS (BB_PAG_CLIENT_ID, BB_PAG_CLIENT_SECRET, BB_PAG_GW_APP_KEY) não configuradas no servidor.',
      },
      message: 'Credenciais da aplicação GX PAGAMENTOS (App 300132) não configuradas no servidor.',
    };
  }

  const oauthResult = await requestPagamentosOAuthToken();
  if (!oauthResult.success || !oauthResult.access_token) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: oauthResult.statusCode || 401,
      httpStatus: oauthResult.httpStatus || 401,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      oauthUrl: oauthResult.oauthUrl || cfg.oauthUrl,
      txid: cleanTxid || existingMov?.txid,
      numeroRequisicao: targetReqNum,
      bbResponse: sanitizeOAuthResponseForClient(oauthResult.bbResponse),
      raw: oauthResult.raw,
      message: oauthResult.message || 'Falha OAuth2 na aplicação GX PAGAMENTOS (App 300132).',
    };
  }

  const safeDisplayUrl = `${cfg.ipApiUrl}/pagamentos-lote/v1/lotes-transferencias-pix/${encodeURIComponent(targetReqNum)}/solicitacao`;
  const rawQueryUrl = `${safeDisplayUrl}?gw-dev-app-key=${encodeURIComponent(cfg.pagGwAppKey)}`;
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
        'gw-dev-app-key': cfg.pagGwAppKey,
        Accept: 'application/json',
        'User-Agent': 'GlobalExchange-PagamentosLote/1.0',
      },
    });

    const httpStatus = bbRes.statusCode;
    const rawData = bbRes.data && typeof bbRes.data === 'object' ? bbRes.data : null;

    // Localiza item específico do pagamento no array quando houver múltiplos
    let matchedItem = null;
    if (rawData) {
      const items =
        (Array.isArray(rawData.pagamentos) && rawData.pagamentos) ||
        (Array.isArray(rawData.listaPagamentos) && rawData.listaPagamentos) ||
        (Array.isArray(rawData.listaTransferencias) && rawData.listaTransferencias) ||
        (Array.isArray(rawData.transferencias) && rawData.transferencias) ||
        [];
      if (items.length > 0) {
        matchedItem =
          (targetIdentificador
            ? items.find((it) =>
                String(it?.identificadorPagamento ?? it?.codigoIdentificadorPagamento ?? it?.identificacaoPagamento ?? it?.id ?? '').trim() === targetIdentificador
              )
            : null) || items[0];
      }
    }

    const estadoPagamento = String(
      matchedItem?.estadoPagamento ??
        matchedItem?.textoEstado ??
        rawData?.estadoPagamento ??
        rawData?.textoEstado ??
        rawData?.estadoRequisicao ??
        rawData?.estado ??
        ''
    ).trim();

    const codigoEstado =
      matchedItem?.codigoEstado ??
      matchedItem?.codigoTextoEstado ??
      rawData?.codigoEstado ??
      rawData?.codigoTextoEstado;

    const extractedIdent = String(
      matchedItem?.identificadorPagamento ??
        matchedItem?.codigoIdentificadorPagamento ??
        rawData?.identificadorPagamento ??
        targetIdentificador ??
        ''
    ).trim();

    const finalE2E =
      extractEndToEndId(matchedItem) ||
      extractEndToEndId(rawData) ||
      String(existingMov?.endToEndId || '').trim();

    const stateClass = classifyBBEstadoPagamento(estadoPagamento);
    const isRejectedHttp = httpStatus === 400 || httpStatus === 422 || (httpStatus >= 500 && Boolean(rawData?.erros?.length));
    const isRejectedState = stateClass === 'REJECTED' || isRejectedHttp;
    const isSettledInBB = httpStatus >= 200 && httpStatus < 300 && stateClass === 'PAID';
    const isProcessingInBB = !isSettledInBB && !isRejectedState && (httpStatus >= 200 && httpStatus < 300 || httpStatus === 404);

    const exactBbJson = rawData !== null
      ? rawData
      : { httpStatus, rawPreview: bbRes.raw ? String(bbRes.raw).slice(0, 1200) : `HTTP ${httpStatus}` };

    const queriedEndpoints = [
      {
        tipo: 'PAGAMENTOS_LOTE_V1_SOLICITACAO',
        url: safeDisplayUrl,
        httpStatus,
        matched200: isSettledInBB,
        bbResponse: exactBbJson,
      },
    ];

    if (isSettledInBB) {
      const bbStateDetail = `CONCLUIDO · Repasse liquidado na conta do cliente (${estadoPagamento || 'PAGO'} · Req ${targetReqNum}${finalE2E ? ` · E2E ${finalE2E}` : ''})`;

      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          if (!Array.isArray(data.movements)) data.movements = [];
          if (!Array.isArray(data.ledger)) data.ledger = [];

          const mov = data.movements.find((m) =>
            (cleanTxid && (m.txid === cleanTxid || m.id === cleanTxid)) ||
            String(m.numeroRequisicao || '') === targetReqNum ||
            String(m.bbPagamentosProtocol || '') === targetReqNum
          );

          if (mov && mov.status !== 'ESTORNADO' && mov.status !== 'CANCELADO' && mov.bankStatus !== 'ESTORNADO_CUSTODIA') {
            if (finalE2E) mov.endToEndId = finalE2E;
            mov.numeroRequisicao = targetReqNum;
            mov.bbPagamentosProtocol = targetReqNum;
            if (extractedIdent) {
              mov.identificadorPagamento = extractedIdent;
              mov.bbPagamentosIdentificador = extractedIdent;
            }
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = exactBbJson;
            mov.bbPagamentosRespondingUrl = safeDisplayUrl;
            if (codigoEstado !== undefined && codigoEstado !== null) mov.codigoEstado = codigoEstado;
            mov.status = 'CONCLUIDO';
            mov.bankStatus = 'CONCLUIDO';
            mov.settledAt = mov.settledAt || matchedItem?.dataPagamento || new Date().toISOString();
            mov.updatedAt = new Date().toISOString();
            mov.errorDetail = undefined;
            mov.bbStateDetail = bbStateDetail;
            mov.note = bbStateDetail;

            const ledgerEntry = data.ledger.find(
              (l) => (cleanTxid && l.txid === cleanTxid) || (mov.txid && l.txid === mov.txid)
            );
            if (ledgerEntry) {
              ledgerEntry.status = `Concluído · ${estadoPagamento || 'PAGO'} BB (Req ${targetReqNum}${finalE2E ? ` · E2E ${finalE2E}` : ''})`;
            }
            writeGxDataAtomic(data);
          }
        } catch (persistErr) {
          console.error('[Pagamentos Lote BB] Erro ao concluir saque:', persistErr?.message);
        }
      });

      return {
        success: true,
        stage: 'query_lote_solicitacao',
        status: 'CONCLUIDO',
        statusCode: httpStatus,
        httpStatus,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        oauthUrl: oauthResult.oauthUrl || cfg.oauthUrl,
        endpoint: safeDisplayUrl,
        respondingUrl: safeDisplayUrl,
        respondingUrls: [{ tipo: 'PAGAMENTOS_LOTE_V1_SOLICITACAO', url: safeDisplayUrl, httpStatus }],
        queriedEndpoints,
        txid: cleanTxid || existingMov?.txid || undefined,
        inboundEndToEndId: existingMov?.inboundEndToEndId || undefined,
        numeroRequisicao: targetReqNum,
        identificadorPagamento: extractedIdent || undefined,
        endToEndId: finalE2E,
        estadoPagamento: estadoPagamento || 'PAGO',
        codigoEstado,
        bbStateDetail,
        isSettledInBB: true,
        isProcessingInBB: false,
        isRejectedInBB: false,
        isRefunded: false,
        bbResponse: exactBbJson,
        raw: bbRes.raw || '',
        message: bbStateDetail,
      };
    }

    if (isRejectedState) {
      const errDetail = extractBBErrorDetail(matchedItem || rawData, bbRes.raw, httpStatus);
      const bbStateDetail = `ESTORNADO · Lote rejeitado/devolvido pelo Banco do Brasil (Req ${targetReqNum} · ${estadoPagamento || `HTTP ${httpStatus}`}): ${errDetail}`;
      const refundRes = await refundWithdrawalAtomic({
        txid: cleanTxid || existingMov?.txid,
        numeroRequisicao: targetReqNum,
        reason: errDetail,
        httpStatus,
        bbResponse: exactBbJson,
        bbStateDetail,
        codigoEstado,
      });

      return {
        success: true,
        stage: 'query_lote_solicitacao',
        status: refundRes?.refunded || refundRes?.alreadyRefunded ? 'ESTORNADO' : 'ERRO_BB',
        statusCode: httpStatus,
        httpStatus,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        oauthUrl: oauthResult.oauthUrl || cfg.oauthUrl,
        endpoint: safeDisplayUrl,
        respondingUrl: safeDisplayUrl,
        respondingUrls: [{ tipo: 'PAGAMENTOS_LOTE_V1_SOLICITACAO', url: safeDisplayUrl, httpStatus }],
        queriedEndpoints,
        txid: cleanTxid || existingMov?.txid || undefined,
        inboundEndToEndId: existingMov?.inboundEndToEndId || undefined,
        numeroRequisicao: targetReqNum,
        identificadorPagamento: extractedIdent || undefined,
        endToEndId: finalE2E || '',
        estadoPagamento: estadoPagamento || 'REJEITADO',
        codigoEstado,
        bbStateDetail,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: true,
        isRefunded: Boolean(refundRes?.refunded || refundRes?.alreadyRefunded),
        rejectionReason: errDetail,
        bbResponse: exactBbJson,
        raw: bbRes.raw || '',
        message: `${bbStateDetail}${refundRes?.refunded ? ' Saldo devolvido automaticamente ao cliente.' : ''}`,
      };
    }

    if (isProcessingInBB) {
      const bbStateDetail = `AGUARDANDO_COMPENSACAO_SPI · Lote em processamento no Banco do Brasil (Req ${targetReqNum} · Estado: ${estadoPagamento || `HTTP ${httpStatus}`})`;

      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          const mov = (data.movements || []).find((m) =>
            (cleanTxid && (m.txid === cleanTxid || m.id === cleanTxid)) ||
            String(m.numeroRequisicao || '') === targetReqNum ||
            String(m.bbPagamentosProtocol || '') === targetReqNum
          );
          if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
            mov.status = 'AGUARDANDO_COMPENSACAO_SPI';
            mov.bankStatus = 'PROCESSANDO_LOTE_BB';
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = exactBbJson;
            mov.bbPagamentosRespondingUrl = safeDisplayUrl;
            if (extractedIdent) {
              mov.identificadorPagamento = extractedIdent;
              mov.bbPagamentosIdentificador = extractedIdent;
            }
            if (codigoEstado !== undefined && codigoEstado !== null) mov.codigoEstado = codigoEstado;
            mov.bbStateDetail = bbStateDetail;
            mov.note = bbStateDetail;
            mov.updatedAt = new Date().toISOString();
            writeGxDataAtomic(data);
          }
        } catch {}
      });

      return {
        success: true,
        stage: 'query_lote_solicitacao',
        status: 'AGUARDANDO_COMPENSACAO_SPI',
        statusCode: httpStatus,
        httpStatus,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        oauthUrl: oauthResult.oauthUrl || cfg.oauthUrl,
        endpoint: safeDisplayUrl,
        respondingUrl: httpStatus >= 200 && httpStatus < 300 ? safeDisplayUrl : null,
        respondingUrls: httpStatus >= 200 && httpStatus < 300 ? [{ tipo: 'PAGAMENTOS_LOTE_V1_SOLICITACAO', url: safeDisplayUrl, httpStatus }] : [],
        queriedEndpoints,
        txid: cleanTxid || existingMov?.txid || undefined,
        inboundEndToEndId: existingMov?.inboundEndToEndId || undefined,
        numeroRequisicao: targetReqNum,
        identificadorPagamento: extractedIdent || undefined,
        endToEndId: finalE2E || '',
        estadoPagamento: estadoPagamento || 'PROCESSANDO',
        codigoEstado,
        bbStateDetail,
        isSettledInBB: false,
        isProcessingInBB: true,
        isRejectedInBB: false,
        isRefunded: false,
        bbResponse: exactBbJson,
        raw: bbRes.raw || '',
        message: bbStateDetail,
      };
    }

    const errDetail = extractBBErrorDetail(rawData, bbRes.raw, httpStatus);
    const failDetail = `Falha na consulta ao Pagamentos em Lote BB (Req ${targetReqNum} · HTTP ${httpStatus}): ${errDetail}`;
    return {
      success: false,
      stage: 'query_lote_solicitacao',
      status: 'ERRO_CONSULTA_BB',
      statusCode: httpStatus,
      httpStatus,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      oauthUrl: oauthResult.oauthUrl || cfg.oauthUrl,
      endpoint: safeDisplayUrl,
      respondingUrl: null,
      respondingUrls: [],
      queriedEndpoints,
      txid: cleanTxid || existingMov?.txid || undefined,
      numeroRequisicao: targetReqNum,
      identificadorPagamento: extractedIdent || undefined,
      endToEndId: finalE2E || '',
      estadoPagamento: estadoPagamento || 'ERRO',
      bbStateDetail: failDetail,
      isSettledInBB: false,
      isProcessingInBB: false,
      isRejectedInBB: false,
      rejectionReason: failDetail,
      bbResponse: exactBbJson,
      raw: bbRes.raw || '',
      message: failDetail,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errPayload = {
      error: err?.code || 'bb_pagamentos_query_error',
      message: err?.message || 'Erro de comunicação mTLS ao consultar solicitação na API Pagamentos em Lote (v1).',
      httpStatus: statusCode,
    };
    return {
      success: false,
      stage: 'query_lote_solicitacao',
      statusCode,
      httpStatus: statusCode,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      endpoint: safeDisplayUrl,
      respondingUrl: null,
      respondingUrls: [],
      queriedEndpoints: [],
      txid: cleanTxid || undefined,
      numeroRequisicao: targetReqNum,
      bbResponse: errPayload,
      raw: err?.message || '',
      message: maskGwAppKeyInUrl(errPayload.message),
    };
  }
}

/**
 * Consulta direta por endToEndId na API Pix V2 (App 306867 · Contrato 99069)
 * GET https://api-pix.bb.com.br/pix/v2/pix/{e2eid}?gw-dev-app-key={BB_PIX_GW_APP_KEY}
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
      applicationId: cfg.pixApplicationId,
      applicationName: cfg.pixApplicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PIX_LINKED_API_NAME,
      txid: cleanTxid || undefined,
      bbResponse: {
        error: 'missing_end_to_end_id',
        message: 'Informe o numeroRequisicao (Pagamentos em Lote v1) ou endToEndId (E2E) para consultar liquidação.',
      },
      message: 'endToEndId (E2E) ou numeroRequisicao obrigatório para consulta.',
    };
  }

  if (!isValidEndToEndId(candidateE2E)) {
    return {
      success: false,
      stage: 'query_e2e',
      statusCode: 400,
      httpStatus: 400,
      applicationId: cfg.pixApplicationId,
      applicationName: cfg.pixApplicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PIX_LINKED_API_NAME,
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
      applicationId: cfg.pixApplicationId,
      applicationName: cfg.pixApplicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PIX_LINKED_API_NAME,
      txid: cleanTxid || undefined,
      endToEndId: candidateE2E,
      bbResponse: {
        error: 'missing_bb_pix_credentials',
        message: 'Credenciais OAuth2 / App Key do App GX PIX28 I99069 (BB_PIX_CLIENT_ID, BB_PIX_CLIENT_SECRET, BB_PIX_GW_APP_KEY) não configuradas.',
      },
      message: 'Credenciais do App 306867 (GX PIX28 I99069) não configuradas no servidor.',
    };
  }

  const targetScope = cfg.pixScope && cfg.pixScope.includes('pix.read') ? cfg.pixScope : 'pix.read';
  const oauthResult = await requestBBOAuthTokenDetailed(targetScope, { environment: cfg.environment });
  if (!oauthResult.success || !oauthResult.access_token) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: oauthResult.statusCode || 401,
      httpStatus: oauthResult.httpStatus || 401,
      applicationId: cfg.pixApplicationId,
      applicationName: cfg.pixApplicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PIX_LINKED_API_NAME,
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
      applicationId: cfg.pixApplicationId,
      applicationName: cfg.pixApplicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PIX_LINKED_API_NAME,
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
      applicationId: cfg.pixApplicationId,
      applicationName: cfg.pixApplicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PIX_LINKED_API_NAME,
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

/**
 * Consulta unificada de liquidação:
 * 1) Prioriza Pagamentos em Lote v1 (/lotes-transferencias-pix/{numeroRequisicao}/solicitacao) quando houver numeroRequisicao
 * 2) Caso contrário, consulta por endToEndId na API Pix V2 (/pix/{e2eid})
 */
async function queryPagamentosBatchStatus(params = {}) {
  const cleanTxid = String(params.txid || '').trim();
  const explicitReq = String(params.numeroRequisicao || params.bbPagamentosProtocol || '').trim();
  const explicitE2E = String(params.endToEndId || params.e2eid || params.e2e || '').trim();

  let existingMov = null;
  if (cleanTxid || explicitReq || explicitE2E) {
    const data = readGxData();
    existingMov = (data.movements || []).find((m) =>
      (cleanTxid && (m.txid === cleanTxid || m.id === cleanTxid)) ||
      (explicitReq && (String(m.numeroRequisicao || '') === explicitReq || String(m.bbPagamentosProtocol || '') === explicitReq)) ||
      (explicitE2E && m.endToEndId && String(m.endToEndId).trim().toLowerCase() === explicitE2E.toLowerCase())
    ) || null;
  }

  const resolvedReq = explicitReq || String(existingMov?.numeroRequisicao || existingMov?.bbPagamentosProtocol || '').trim();
  if (resolvedReq) {
    return queryPagamentosLoteSolicitacao({
      txid: cleanTxid || existingMov?.txid,
      numeroRequisicao: resolvedReq,
      identificadorPagamento: params.identificadorPagamento || existingMov?.identificadorPagamento || existingMov?.bbPagamentosIdentificador,
    });
  }

  if (explicitE2E || existingMov?.endToEndId) {
    return queryBBPixV2ByEndToEndId({
      txid: cleanTxid || existingMov?.txid,
      endToEndId: explicitE2E || existingMov?.endToEndId,
    });
  }

  if (existingMov?.inboundEndToEndId) {
    return {
      success: true,
      stage: 'awaiting_lote_dispatch',
      status: existingMov.status || 'AGUARDANDO_COMPENSACAO_SPI',
      statusCode: 202,
      httpStatus: 202,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      txid: existingMov.txid || existingMov.id,
      inboundEndToEndId: existingMov.inboundEndToEndId,
      isSettledInBB: false,
      isProcessingInBB: true,
      isRejectedInBB: false,
      bbResponse: existingMov.bbPagamentosResponse || {
        inboundEndToEndId: existingMov.inboundEndToEndId,
        status: existingMov.status,
        bankStatus: existingMov.bankStatus,
      },
      message: existingMov.errorDetail || `Entrada Pix V2 registrada (E2E ${existingMov.inboundEndToEndId}), porém sem numeroRequisicao do Pagamentos em Lote v1.`,
    };
  }

  if (existingMov) {
    return {
      success: true,
      stage: 'stage_1_awaiting_inbound_pix',
      status: existingMov.status || 'AGUARDANDO_COMPENSACAO_SPI',
      statusCode: 200,
      httpStatus: 200,
      applicationId: BB_PIX_APPLICATION_ID,
      applicationName: BB_PIX_APPLICATION_NAME,
      txid: existingMov.txid || existingMov.id,
      isSettledInBB: false,
      isProcessingInBB: true,
      isRejectedInBB: false,
      bbResponse: {
        stage: 'STAGE_1_AWAITING_INBOUND_PIX_V2',
        status: existingMov.status || 'AGUARDANDO_COMPENSACAO_SPI',
        bankStatus: existingMov.bankStatus || 'AGUARDANDO_ENTRADA_PIX_V2',
      },
      message: 'Ordem em Etapa 1 (AGUARDANDO_COMPENSACAO_SPI): aguardando entrada Pix V2 no Webhook (/api/webhook/pix · App 306867) para disparar Pagamentos em Lote v1.',
    };
  }

  return queryPagamentosLoteSolicitacao(params);
}

/**
 * Processa atualização de lote enviada pelo Banco do Brasil em Webhook (Pagamentos em Lote v1)
 * - Se PAGO / EFETIVADO: salva endToEndId final e marca saque como CONCLUIDO
 * - Se REJEITADO / DEVOLVIDO: registra motivo real e estorna saldo bloqueado do cliente
 */
async function processPagamentosLoteWebhookItem(item = {}, parentPayload = {}) {
  if (!item || typeof item !== 'object') return null;

  const numReq = String(
    item.numeroRequisiçãoPagamento ??
      item.numeroRequisicaoPagamento ??
      item.numeroRequisicao ??
      parentPayload?.numeroRequisicao ??
      ''
  ).trim();
  const idPgto = String(
    item.identificadorPagamento ??
      item.codigoIdentificadorPagamento ??
      item.identificacaoPagamento ??
      item.id ??
      ''
  ).trim();
  const estado = String(
    item.estadoPagamento ??
      item.textoEstado ??
      parentPayload?.estadoRequisicao ??
      item.estado ??
      ''
  ).trim();
  const stateClass = classifyBBEstadoPagamento(estado);
  const finalE2E = extractEndToEndId(item) || extractEndToEndId(parentPayload);
  const paidAt = item.dataPagamento || item.horario || new Date().toISOString();

  if (stateClass === 'PAID') {
    await withGxDataLock(async () => {
      const data = readGxData();
      if (!Array.isArray(data.movements)) return;
      const mov = data.movements.find((m) =>
        (numReq && (String(m.numeroRequisicao || '') === numReq || String(m.bbPagamentosProtocol || '') === numReq)) ||
        (idPgto && (String(m.identificadorPagamento || '') === idPgto || String(m.bbPagamentosIdentificador || '') === idPgto))
      );
      if (mov && mov.status !== 'ESTORNADO' && mov.status !== 'CANCELADO' && mov.bankStatus !== 'ESTORNADO_CUSTODIA') {
        if (finalE2E) mov.endToEndId = finalE2E;
        if (numReq) {
          mov.numeroRequisicao = numReq;
          mov.bbPagamentosProtocol = numReq;
        }
        if (idPgto) {
          mov.identificadorPagamento = idPgto;
          mov.bbPagamentosIdentificador = idPgto;
        }
        mov.status = 'CONCLUIDO';
        mov.bankStatus = 'CONCLUIDO';
        mov.settledAt = mov.settledAt || paidAt;
        mov.updatedAt = new Date().toISOString();
        mov.errorDetail = undefined;
        mov.bbPagamentosResponse = item;
        mov.bbStateDetail = `CONCLUIDO · Efetivado via Webhook Pagamentos em Lote BB (Req ${numReq || 'N/I'} · Ident ${idPgto || 'N/I'}${finalE2E ? ` · E2E ${finalE2E}` : ''})`;
        mov.note = mov.bbStateDetail;

        if (Array.isArray(data.ledger)) {
          const ledgerEntry = data.ledger.find((l) => l.txid === mov.txid || l.txid === mov.id);
          if (ledgerEntry) {
            ledgerEntry.status = `Concluído · Pago Pagamentos em Lote BB (${finalE2E || `Req ${numReq}`})`;
          }
        }
        writeGxDataAtomic(data);
      }
    });
    return { action: 'SETTLED', numeroRequisicao: numReq, identificadorPagamento: idPgto, endToEndId: finalE2E };
  }

  if (stateClass === 'REJECTED' && (numReq || idPgto)) {
    const data = readGxData();
    const mov = (data.movements || []).find((m) =>
      (numReq && (String(m.numeroRequisicao || '') === numReq || String(m.bbPagamentosProtocol || '') === numReq)) ||
      (idPgto && (String(m.identificadorPagamento || '') === idPgto || String(m.bbPagamentosIdentificador || '') === idPgto))
    );
    if (mov) {
      const reason = extractBBErrorDetail(item, '', 422);
      const refundRes = await refundWithdrawalAtomic({
        txid: mov.txid || mov.id,
        numeroRequisicao: numReq,
        reason,
        httpStatus: 422,
        bbResponse: item,
        codigoEstado: item.codigoTextoEstado ?? item.codigoEstado,
      });
      return { action: 'REFUNDED', numeroRequisicao: numReq, identificadorPagamento: idPgto, refundRes };
    }
  }

  return { action: 'IGNORED_PROCESSING', numeroRequisicao: numReq, identificadorPagamento: idPgto };
}

const activeSettlementPollers = new Map();

function schedulePagamentosSettlementPolling(params = {}) {
  const txid = String(params.txid || '').trim();
  const numeroRequisicao = String(params.numeroRequisicao || '').trim();
  const identificadorPagamento = String(params.identificadorPagamento || '').trim();
  const key = txid || numeroRequisicao;
  if (!key || !numeroRequisicao) return false;
  if (activeSettlementPollers.has(key)) return false;

  const delaysMs = [3000, 8000, 18000, 35000, 60000];
  let stepIndex = 0;

  const runNext = () => {
    const delay = delaysMs[stepIndex];
    if (delay === undefined) {
      activeSettlementPollers.delete(key);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const res = await queryPagamentosLoteSolicitacao({
          txid: txid || undefined,
          numeroRequisicao,
          identificadorPagamento: identificadorPagamento || undefined,
        });
        const statusUpper = String(res?.status || '').toUpperCase();
        const isTerminal = Boolean(
          res?.isSettledInBB ||
          res?.isRefunded ||
          res?.isRejectedInBB ||
          statusUpper === 'CONCLUIDO' ||
          statusUpper === 'ESTORNADO'
        );
        if (isTerminal) {
          activeSettlementPollers.delete(key);
          return;
        }
      } catch (err) {
        console.warn(`[Pagamentos Lote Auto-Poll] Aviso ao consultar Req ${numeroRequisicao}:`, err?.message || err);
      }
      stepIndex += 1;
      runNext();
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    activeSettlementPollers.set(key, timer);
  };

  runNext();
  return true;
}

async function resumePendingPagamentosSettlements() {
  try {
    const data = readGxData();
    const movements = Array.isArray(data.movements) ? data.movements : [];
    const pending = movements.filter((m) => {
      const st = String(m?.status || '').toUpperCase();
      const bst = String(m?.bankStatus || '').toUpperCase();
      const isPending =
        st === 'AGUARDANDO_COMPENSACAO_SPI' ||
        st === 'PROCESSANDO_LOTE_BB' ||
        bst === 'PROCESSANDO_LOTE_BB';
      const reqNum = m?.numeroRequisicao || m?.bbPagamentosProtocol;
      return isPending && Boolean(reqNum);
    });

    for (const m of pending.slice(0, 10)) {
      const txid = String(m.txid || m.id || '').trim();
      const reqNum = String(m.numeroRequisicao || m.bbPagamentosProtocol || '').trim();
      if (!reqNum) continue;
      try {
        await queryPagamentosLoteSolicitacao({
          txid: txid || undefined,
          numeroRequisicao: reqNum,
          identificadorPagamento: m.identificadorPagamento || m.bbPagamentosIdentificador || undefined,
        });
      } catch {}
    }
    return { checked: pending.length };
  } catch (err) {
    return { checked: 0, error: err?.message };
  }
}

module.exports = {
  BB_PIX_APPLICATION_ID,
  BB_PIX_APPLICATION_NAME,
  BB_PAG_APPLICATION_ID,
  BB_PAG_APPLICATION_NAME,
  GX_OPERATOR_NAME,
  BB_PAG_API_NAME,
  BB_PIX_LINKED_API_NAME,
  getPagamentosConfig,
  getPublicPagamentosStatus,
  inferPixKeyDescriptor,
  resolveClientOriginMetadata,
  extractEndToEndId,
  isValidEndToEndId,
  sanitizeOAuthResponseForClient,
  requestPagamentosOAuthToken,
  refundWithdrawalAtomic,
  dispatchPagamentosLotePixTransfer,
  executeGlobalExchangePixWithdraw: dispatchPagamentosLotePixTransfer,
  queryPagamentosLoteSolicitacao,
  queryBBPixV2ByEndToEndId,
  queryPagamentosBatchStatus,
  processPagamentosLoteWebhookItem,
  schedulePagamentosSettlementPolling,
  resumePendingPagamentosSettlements,
};
