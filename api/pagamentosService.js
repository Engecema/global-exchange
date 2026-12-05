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

// Identificadores operacionais do fluxo 100% desvinculado da conta PJ Engecema:
// 1) Saída Direta: Conta Individual do Cliente na Global Exchange (GX_API_URL / GX_PIX_WITHDRAW_URL) -> Chave Pix Destino do Cliente
// 2) Confirmação Ponta a Ponta: Pix (V2) · App 306867 (GX PIX28 I99069 · consulta GET /pix/v2/pix/{e2eid} e Webhook /api/webhook/pix)
// IMPORTANTE: BB_PAG_AGENCIA, BB_PAG_CONTA, BB_PAG_CONTRATO e Pagamentos em Lote (App 300132) permanecem 100% DESVINCULADOS do fluxo de envio.
const BB_PIX_APPLICATION_ID = '306867';
const BB_PIX_APPLICATION_NAME = 'GX PIX28 I99069';
const BB_PAG_APPLICATION_ID = 'GLOBAL_EXCHANGE_DIRECT';
const BB_PAG_APPLICATION_NAME = 'Global Exchange · Saída Direta Pix';
const GX_OPERATOR_NAME = 'Global Exchange';
const BB_PAG_API_NAME = 'Saída Direta Global Exchange + Confirmação BB Pix (V2)';
const BB_PIX_LINKED_API_NAME = 'Pix (V2) · App I99069';

const BB_PROD_OAUTH_URL = 'https://oauth.bb.com.br/oauth/token';
const BB_HM_OAUTH_URL = 'https://oauth.hm.bb.com.br/oauth/token';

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

// Sanitização estrita Anti-SSRF para URLs BB (*.bb.com.br sobre HTTPS)
function resolveStrictBBHttpsUrl(rawCandidate, fallbackUrl) {
  const raw = cleanEnvString(rawCandidate);
  if (!raw) return fallbackUrl;
  try {
    const cleaned = raw
      .replace(/^(https?:\/\/)+/i, 'https://')
      .replace(/^:?\/\/+/i, 'https://');
    const parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return fallbackUrl;
    }
    let host = parsed.hostname.toLowerCase();
    if (host === 'api.pix.bb.com.br') {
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

function resolveBBOAuthUrl(isHomolog) {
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

function resolveGxWithdrawEndpointConfig() {
  const explicitWithdrawUrl = cleanEnvString(process.env.GX_PIX_WITHDRAW_URL || '');
  const baseApiUrl = cleanEnvString(process.env.GX_API_URL || '');
  const rawPath = cleanEnvString(process.env.GX_PIX_WITHDRAW_PATH || '/pix/withdraw') || '/pix/withdraw';
  const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;

  let candidate = explicitWithdrawUrl;
  if (!candidate && baseApiUrl) {
    const cleanBase = baseApiUrl.replace(/\/+$/, '');
    candidate = cleanBase.toLowerCase().endsWith(normalizedPath.toLowerCase())
      ? cleanBase
      : `${cleanBase}${normalizedPath}`;
  }

  if (!candidate) {
    return {
      hasGxApiUrl: false,
      gxWithdrawEndpoint: '',
      gxEndpointError: null,
    };
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        hasGxApiUrl: false,
        gxWithdrawEndpoint: '',
        gxEndpointError: 'GX_API_URL / GX_PIX_WITHDRAW_URL deve utilizar protocolo HTTPS ou HTTP válido.',
      };
    }
    if (parsed.username || parsed.password) {
      return {
        hasGxApiUrl: false,
        gxWithdrawEndpoint: '',
        gxEndpointError: 'GX_API_URL / GX_PIX_WITHDRAW_URL não deve conter credenciais embutidas na URL.',
      };
    }

    const host = parsed.hostname.toLowerCase();
    const pathLower = parsed.pathname.toLowerCase();
    const publicUrlRaw = cleanEnvString(process.env.GX_PUBLIC_URL || '');
    let publicHost = '';
    try {
      if (publicUrlRaw) publicHost = new URL(publicUrlRaw).hostname.toLowerCase();
    } catch {}

    const isSelfHost =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === 'global-exchange-zecy.onrender.com' ||
      (publicHost && host === publicHost);

    if (isSelfHost && (pathLower.includes('/api/pix/withdraw') || pathLower.includes('/api/pagamentos/'))) {
      return {
        hasGxApiUrl: false,
        gxWithdrawEndpoint: '',
        gxEndpointError: `URL circular bloqueada (${parsed.origin}${parsed.pathname}): GX_PIX_WITHDRAW_URL/GX_API_URL deve apontar para a API externa da corretora Global Exchange e não para este próprio servidor.`,
      };
    }

    if ((host === 'bb.com.br' || host.endsWith('.bb.com.br')) && pathLower.includes('pagamentos-lote')) {
      return {
        hasGxApiUrl: false,
        gxWithdrawEndpoint: '',
        gxEndpointError: 'Endpoint Pagamentos em Lote BB (conta PJ Engecema) está desvinculado do fluxo de saques. Configure o endpoint direto da Global Exchange em GX_API_URL / GX_PIX_WITHDRAW_URL.',
      };
    }

    return {
      hasGxApiUrl: true,
      gxWithdrawEndpoint: parsed.toString(),
      gxEndpointError: null,
    };
  } catch {
    return {
      hasGxApiUrl: false,
      gxWithdrawEndpoint: '',
      gxEndpointError: 'Formato inválido em GX_API_URL / GX_PIX_WITHDRAW_URL.',
    };
  }
}

function getPagamentosConfig() {
  const bbCfg = getBBConfig();
  const environment = normalizeBBEnvironment(bbCfg.env || process.env.BB_ENV || 'production');
  const isHomolog = environment === 'homologation';

  // Confirmação Ponta a Ponta via App 306867 (Pix V2 · somente leitura E2E e Webhook)
  const pixBaseUrl = resolvePixV2E2EBaseUrl(isHomolog);
  const oauthUrl = resolveBBOAuthUrl(isHomolog);
  const pixClientId = cleanEnvCredential(bbCfg.clientId);
  const pixClientSecret = cleanEnvCredential(bbCfg.clientSecret);
  const pixGwAppKey = sanitizeGwAppKey(process.env.BB_PIX_GW_APP_KEY || bbCfg.gwAppKey, true);

  // Saída Direta da Conta Individual do Cliente na Global Exchange (100% sem conta PJ Engecema / BB_PAG_*)
  const gxEndpointCfg = resolveGxWithdrawEndpointConfig();
  const gxApiKey = cleanEnvCredential(process.env.GX_API_KEY || '');
  const gxApiSecret = cleanEnvCredential(process.env.GX_API_SECRET || '');
  const gxApiToken = cleanEnvCredential(process.env.GX_API_TOKEN || '');
  const gxClientId = cleanEnvCredential(process.env.GX_CLIENT_ID || '');
  const gxClientSecret = cleanEnvCredential(process.env.GX_CLIENT_SECRET || '');
  const gxOAuthUrl = cleanEnvString(process.env.GX_OAUTH_URL || '');
  const hasGxApiCredentials = Boolean(
    gxApiToken ||
    gxApiKey ||
    gxApiSecret ||
    (gxClientId && gxClientSecret)
  );
  const gxReady = Boolean(gxEndpointCfg.hasGxApiUrl && !gxEndpointCfg.gxEndpointError && hasGxApiCredentials);

  const mtlsDiag = getMtlsDiagnostics ? getMtlsDiagnostics({ environment }) : null;
  const hasMtlsCert = !isHomolog && Boolean(mtlsDiag?.hasClientCert || mtlsDiag?.loadedInAgent || cleanEnvString(process.env.BB_MTLS_CERT));
  const hasMtlsKey = !isHomolog && Boolean(mtlsDiag?.hasClientKey || mtlsDiag?.loadedInAgent || cleanEnvString(process.env.BB_MTLS_KEY));
  const mtlsReady = isHomolog || Boolean(mtlsDiag?.loadedInAgent && !mtlsDiag?.certExpired);

  return {
    architecture: 'DIRECT_GLOBAL_EXCHANGE_TO_CLIENT_PIX_WITH_BB_PIX_V2_E2E_VERIFICATION',
    applicationId: BB_PAG_APPLICATION_ID,
    applicationName: BB_PAG_APPLICATION_NAME,
    pixApplicationId: bbCfg.applicationId || BB_PIX_APPLICATION_ID,
    pixApplicationName: bbCfg.applicationName || BB_PIX_APPLICATION_NAME,
    operatorName: GX_OPERATOR_NAME,
    apiName: BB_PAG_API_NAME,
    environment,
    isHomolog,
    oauthUrl,

    // Global Exchange Direct Payout (Único trilho de saída financeira)
    gxWithdrawEndpoint: gxEndpointCfg.gxWithdrawEndpoint,
    gxOAuthUrl,
    gxApiKey,
    gxApiSecret,
    gxApiToken,
    gxClientId,
    gxClientSecret,
    hasGxApiUrl: gxEndpointCfg.hasGxApiUrl,
    hasGxApiKey: Boolean(gxApiKey),
    hasGxApiSecret: Boolean(gxApiSecret),
    hasGxApiToken: Boolean(gxApiToken),
    hasGxClientId: Boolean(gxClientId),
    hasGxClientSecret: Boolean(gxClientSecret),
    hasGxApiCredentials,
    gxEndpointError: gxEndpointCfg.gxEndpointError,
    gxReady,

    // Campos legados BB_PAG_* explicitamente desvinculados (nunca lidos nem enviados)
    transferEndpoint: gxEndpointCfg.gxWithdrawEndpoint,
    hasPagClientId: false,
    hasPagClientSecret: false,
    hasPagGwAppKey: false,
    hasPagCredentials: false,
    hasPagAccountData: false,
    pagReady: false,
    bbPagUnlinked: true,
    engecemaAccountIsolated: true,
    isolationMode: 'DIRECT_GLOBAL_EXCHANGE_TO_CLIENT_PIX_NO_ENGECEMA_PJ_ESCROW',

    // App 306867 (Pix V2 · Confirmação E2E + Webhook)
    pixBaseUrl,
    e2eEndpointTemplate: `${pixBaseUrl}/pix/{e2eid}`,
    pixScope: bbCfg.scope || 'cob.write cob.read pix.write pix.read',
    scope: bbCfg.scope || 'cob.write cob.read pix.write pix.read',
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
    architecture: cfg.architecture,
    applicationId: cfg.applicationId,
    applicationName: cfg.applicationName,
    pixApplicationId: cfg.pixApplicationId,
    pixApplicationName: cfg.pixApplicationName,
    operatorName: GX_OPERATOR_NAME,
    apiName: cfg.apiName,
    environment: cfg.environment,
    scope: cfg.pixScope,
    oauthUrl: cfg.oauthUrl,
    transferEndpoint: cfg.gxWithdrawEndpoint || '',
    gxWithdrawEndpoint: cfg.gxWithdrawEndpoint || '',
    pixE2eQueryEndpoint: cfg.e2eEndpointTemplate,
    webhookPath: '/api/webhook/pix',

    // Status Global Exchange Direct API
    hasGxApiUrl: cfg.hasGxApiUrl,
    hasGxApiKey: cfg.hasGxApiKey,
    hasGxApiToken: cfg.hasGxApiToken,
    hasGxClientId: cfg.hasGxClientId,
    hasGxClientSecret: cfg.hasGxClientSecret,
    hasGxApiCredentials: cfg.hasGxApiCredentials,
    gxEndpointError: cfg.gxEndpointError,
    gxReady: cfg.gxReady,

    // Conta PJ Engecema / BB_PAG 100% desvinculada
    hasPagClientId: false,
    hasPagClientSecret: false,
    hasPagGwAppKey: false,
    hasPagCredentials: false,
    hasPagAccountData: false,
    pagContratoConfigured: false,
    pagAgenciaConfigured: false,
    pagContaConfigured: false,
    pagReady: false,
    bbPagUnlinked: true,
    engecemaAccountIsolated: true,
    isolationMode: cfg.isolationMode,

    // App 306867 (Pix V2 · Confirmação E2E & Webhook)
    hasClientId: cfg.hasClientId,
    hasClientSecret: cfg.hasClientSecret,
    hasGwAppKey: cfg.hasGwAppKey,
    hasPixGwAppKey: cfg.hasPixGwAppKey,
    hasMtlsCert: Boolean(cfg.hasMtlsCert),
    hasMtlsKey: Boolean(cfg.hasMtlsKey),
    mtlsLoadedInAgent,
    mtlsKeypairValid,
    mtlsStatus: cfg.mtls?.eCnpjA1Status || (cfg.isHomolog ? 'IGNORED_IN_HOMOLOGATION' : 'MISSING'),
    mtlsChainCertCount: Number(cfg.mtls?.chainCertCount || 0),
    mtlsReorderedLeafFirst: Boolean(cfg.mtls?.reorderedLeafFirst),
    mtlsTlsError: cfg.isHomolog ? null : (cfg.mtls?.tlsError || null),
    mtlsTlsErrorCode: cfg.isHomolog ? null : (cfg.mtls?.tlsErrorCode || null),
    bbQueryReady,
    ready: Boolean(cfg.gxReady),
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
 * Verificação de conectividade para o fluxo direto (sem conta PJ Engecema):
 * Testa OAuth2/mTLS somente leitura do App 306867 (BB Pix V2 para consulta E2E)
 * e reporta prontidão da API Global Exchange (GX_API_*).
 */
async function requestPagamentosOAuthToken(customScope) {
  const cfg = getPagamentosConfig();
  const targetScope =
    typeof customScope === 'string' && customScope.trim()
      ? customScope.trim()
      : (cfg.pixScope || 'pix.read');

  if (!cfg.hasClientId || !cfg.hasClientSecret || !cfg.hasGwAppKey) {
    return {
      success: cfg.gxReady,
      statusCode: cfg.gxReady ? 200 : 503,
      httpStatus: cfg.gxReady ? 200 : 503,
      access_token: '',
      hasAccessToken: false,
      token_type: 'Bearer',
      expires_in: null,
      applicationId: cfg.pixApplicationId,
      applicationName: cfg.pixApplicationName,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      oauthUrl: cfg.oauthUrl,
      scope: targetScope,
      bbPagUnlinked: true,
      engecemaAccountIsolated: true,
      gxReady: cfg.gxReady,
      bbResponse: {
        isolationMode: cfg.isolationMode,
        bbPagUnlinked: true,
        engecemaAccountIsolated: true,
        gxReady: cfg.gxReady,
        gxWithdrawEndpoint: cfg.gxWithdrawEndpoint || null,
        gxEndpointError: cfg.gxEndpointError || null,
        bbPixReadCredentialsConfigured: false,
      },
      message: cfg.gxReady
        ? 'API Direta Global Exchange pronta (conta PJ Engecema 100% desvinculada). Configure BB_PIX_* se desejar consulta E2E automática no BB Pix v2.'
        : 'Conta PJ Engecema (BB_PAG_AGENCIA / BB_PAG_CONTA) desvinculada. Configure GX_API_URL/GX_PIX_WITHDRAW_URL e credenciais GX_API_* para saída direta.',
    };
  }

  const oauthRes = await requestBBOAuthTokenDetailed(targetScope, { environment: cfg.environment });
  return {
    success: Boolean(oauthRes?.success),
    statusCode: Number(oauthRes?.statusCode || oauthRes?.httpStatus || (oauthRes?.success ? 200 : 401)),
    httpStatus: Number(oauthRes?.httpStatus || oauthRes?.statusCode || (oauthRes?.success ? 200 : 401)),
    access_token: oauthRes?.access_token || '',
    hasAccessToken: Boolean(oauthRes?.access_token),
    token_type: oauthRes?.token_type || 'Bearer',
    expires_in: oauthRes?.expires_in ?? null,
    applicationId: cfg.pixApplicationId,
    applicationName: cfg.pixApplicationName,
    operatorName: GX_OPERATOR_NAME,
    apiName: BB_PAG_API_NAME,
    oauthUrl: oauthRes?.oauthUrl || cfg.oauthUrl,
    scope: oauthRes?.scope || targetScope,
    bbPagUnlinked: true,
    engecemaAccountIsolated: true,
    gxReady: cfg.gxReady,
    bbResponse: sanitizeOAuthResponseForClient({
      ...(oauthRes?.bbResponse && typeof oauthRes.bbResponse === 'object' ? oauthRes.bbResponse : {}),
      bbPagUnlinked: true,
      engecemaAccountIsolated: true,
      gxReady: cfg.gxReady,
      gxWithdrawEndpoint: cfg.gxWithdrawEndpoint || null,
      gxEndpointError: cfg.gxEndpointError || null,
    }),
    raw: oauthRes?.raw || '',
    message: oauthRes?.success
      ? `Consulta E2E BB Pix V2 (App ${cfg.pixApplicationId}) autenticada com sucesso! Conta PJ Engecema 100% desvinculada do envio.${cfg.gxReady ? ' Saída Direta Global Exchange: ATIVA.' : ' Atenção: configure GX_API_URL / GX_PIX_WITHDRAW_URL e GX_API_* no servidor para disparo direto.'}`
      : oauthRes?.message || `Falha OAuth2 na consulta E2E BB Pix V2 (App ${cfg.pixApplicationId}).`,
  };
}

/**
 * Estorno atômico e idempotente de saque rejeitado ou cancelado.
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
  const cleanReason = String(reason || 'Saque não concluído ou rejeitado na liquidação direta.').trim();

  if (!cleanTxid && !cleanReq) {
    return { success: false, refunded: false, error: 'TXID obrigatório para estorno.' };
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
      `ESTORNADO · Saque direto cancelado/rejeitado (${cleanReason}). Saldo restituído ao cliente na Global Exchange.`;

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
      description: `Estorno Automático Global Exchange: R$ ${refundAmt.toFixed(2)} devolvidos ao saldo (Ref: ${(mov.txid || mov.id).slice(0, 14)}) · Motivo: ${cleanReason}`,
      value: refundAmt,
      currency: 'BRL',
      status: 'CONFIRMADO',
      createdAt: nowIso,
      note: finalStateDetail,
    });

    const ledgerEntry = data.ledger.find((l) => l.txid === mov.txid || l.txid === mov.id);
    if (ledgerEntry) {
      ledgerEntry.status = `Estornado · Global Exchange (${cleanReason})`;
    }

    data.ledger.unshift({
      id: `LEDGER-ESTORNO-${Date.now()}`,
      type: 'Estorno Automático de Saque',
      counterparty: `Global Exchange -> Saldo Individual Cliente ${mov.clientName || em}`,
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

function buildDirectDestinationPayload({
  destinationType,
  pixKey,
  pixKeyType,
  bankAgency,
  bankAccount,
  accountDigit,
  clientDocument,
  clientName,
}) {
  if (destinationType === 'bb_account' && !pixKey) {
    if (!bankAgency || !bankAccount) {
      return { valid: false, error: 'Informe a Agência e Conta Corrente do Banco do Brasil de destino.' };
    }
    const cleanAgency = String(bankAgency).replace(/\D/g, '');
    const cleanAccount = String(bankAccount).replace(/\D/g, '');
    const cleanDigit = String(accountDigit || '0').trim().slice(0, 2);
    return {
      valid: true,
      destination: {
        type: 'bb_account',
        bankCode: '001',
        bankAgency: cleanAgency,
        bankAccount: cleanAccount,
        accountDigit: cleanDigit,
        recipientName: clientName || undefined,
        recipientDocument: String(clientDocument || '').replace(/\D/g, '') || undefined,
      },
      destinoEscolhido: `Conta Banco do Brasil Ag ${cleanAgency} · Cc ${cleanAccount}${cleanDigit ? `-${cleanDigit}` : ''}`,
    };
  }

  const keyInfo = inferPixKeyDescriptor(pixKey, pixKeyType);
  if (!keyInfo.valid) {
    return { valid: false, error: keyInfo.error };
  }

  return {
    valid: true,
    destination: {
      type: 'pix',
      pixKey: keyInfo.normalizedKey,
      pixKeyType: keyInfo.keyType,
      recipientName: clientName || undefined,
      recipientDocument: String(clientDocument || '').replace(/\D/g, '') || undefined,
    },
    destinoEscolhido: `Chave Pix ${keyInfo.keyType}: ${keyInfo.normalizedKey}`,
  };
}

function classifyDirectProviderStatus(rawStatus, httpStatus) {
  const upper = String(rawStatus || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase();

  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 422) {
    return 'REJECTED';
  }
  if (httpStatus < 200 || httpStatus >= 300) {
    return 'ERROR';
  }

  if (
    upper.includes('REJEIT') ||
    upper.includes('REJECT') ||
    upper.includes('FAIL') ||
    upper.includes('FALH') ||
    upper.includes('CANCEL') ||
    upper.includes('DEVOLV') ||
    upper.includes('RECUS') ||
    upper.includes('ESTORN') ||
    upper === 'ERROR' ||
    upper === 'ERRO'
  ) {
    return 'REJECTED';
  }

  if (
    upper === 'CONCLUIDO' ||
    upper === 'COMPLETED' ||
    upper === 'SETTLED' ||
    upper === 'PAID' ||
    upper === 'PAGO' ||
    upper === 'EFETIVADO' ||
    upper === 'LIQUIDADO' ||
    upper === 'SUCCESS'
  ) {
    return 'SETTLED';
  }

  return 'PROCESSING';
}

async function resolveGxAuthorizationHeader(cfg) {
  if (cfg.gxApiToken) {
    return { ok: true, authHeader: `Bearer ${cfg.gxApiToken}` };
  }

  if (cfg.gxOAuthUrl && cfg.gxClientId && cfg.gxClientSecret) {
    try {
      const credentials = Buffer.from(`${cfg.gxClientId}:${cfg.gxClientSecret}`).toString('base64');
      const body = 'grant_type=client_credentials';
      const tokenRes = await executeHttpOrHttpsRequest({
        url: cfg.gxOAuthUrl,
        method: 'POST',
        timeoutMs: 12000,
        headers: {
          Authorization: `Basic ${credentials}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
          Accept: 'application/json',
          'User-Agent': 'GlobalExchange-DirectPix/2.0',
        },
        body,
      });
      const token = tokenRes?.data?.access_token;
      if (tokenRes.statusCode >= 200 && tokenRes.statusCode < 300 && token) {
        return { ok: true, authHeader: `Bearer ${token}` };
      }
      return {
        ok: false,
        statusCode: tokenRes.statusCode || 401,
        message: `Falha OAuth Global Exchange (${cfg.gxOAuthUrl} · HTTP ${tokenRes.statusCode}): ${extractBBErrorDetail(tokenRes.data, tokenRes.raw, tokenRes.statusCode)}`,
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 502,
        message: `Erro ao autenticar OAuth na API Global Exchange: ${err?.message || 'falha de conexão'}`,
      };
    }
  }

  return { ok: true, authHeader: '' };
}

/**
 * SAQUE DIRETO DE PONTA A PONTA (100% DESVINCULADO DA CONTA PJ ENGECEMA / BB_PAG_*):
 * Envia diretamente da conta individual do cliente na Global Exchange (GX_API_URL / GX_PIX_WITHDRAW_URL)
 * para a Chave Pix / conta do cliente no Banco do Brasil, e acompanha chegada via E2E / Pix V2 (App 306867).
 */
async function executeGlobalExchangeDirectWithdraw(params = {}) {
  const cfg = getPagamentosConfig();
  const baseMov = params.movement && typeof params.movement === 'object' ? params.movement : null;
  const cleanTxid = String(params.txid || baseMov?.txid || baseMov?.id || '').trim();
  const forceDispatch = Boolean(params.forceDispatch);
  const refundOnDispatchFailure = Boolean(params.refundOnDispatchFailure);

  // Guarda atômica pré-disparo: impede envio duplicado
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
          message: 'Saque já concluído e liquidado no Banco do Brasil; reenvio bloqueado.',
          mov,
        };
      }

      if (st === 'ESTORNADO' || st === 'CANCELADO' || bst === 'ESTORNADO_CUSTODIA' || mov.refundedAt) {
        return {
          blocked: true,
          statusCode: 409,
          message: 'Saque já estornado para a custódia; reenvio bloqueado.',
          mov,
        };
      }

      if ((mov.gxTransferId || mov.endToEndId) && !forceDispatch) {
        return {
          blocked: true,
          alreadyDispatched: true,
          statusCode: 200,
          gxTransferId: mov.gxTransferId,
          endToEndId: mov.endToEndId,
          mov,
        };
      }
    }

    return { blocked: false, mov, clients: data.clients || [] };
  });

  if (preCheck.blocked) {
    if (preCheck.alreadyDispatched) {
      if (preCheck.endToEndId) {
        return queryBBPixV2ByEndToEndId({
          txid: cleanTxid,
          endToEndId: preCheck.endToEndId,
        });
      }
      return {
        success: true,
        alreadyDispatched: true,
        stage: 'gx_dispatch',
        status: preCheck.mov?.status || 'AGUARDANDO_COMPENSACAO_SPI',
        statusCode: 200,
        httpStatus: 200,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        txid: cleanTxid,
        gxTransferId: preCheck.gxTransferId || undefined,
        endToEndId: preCheck.endToEndId || '',
        origemConta: preCheck.mov?.origemConta,
        destinoEscolhido: preCheck.mov?.destinoEscolhido,
        engecemaAccountIsolated: true,
        bbPagUnlinked: true,
        isSettledInBB: false,
        isProcessingInBB: true,
        isRejectedInBB: false,
        bbResponse: preCheck.mov?.bbPagamentosResponse || {
          gxTransferId: preCheck.gxTransferId,
          status: preCheck.mov?.status || 'AGUARDANDO_COMPENSACAO_SPI',
        },
        message: `Saque direto já enviado pela Global Exchange (${preCheck.gxTransferId || cleanTxid}). Aguardando confirmação E2E.`,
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
      engecemaAccountIsolated: true,
      bbPagUnlinked: true,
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
      engecemaAccountIsolated: true,
      bbPagUnlinked: true,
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

  const builtDest = buildDirectDestinationPayload({
    destinationType,
    pixKey: effectivePixKey,
    pixKeyType: effectivePixKeyType,
    bankAgency,
    bankAccount,
    accountDigit,
    clientDocument: originMeta.clientDocument,
    clientName: originMeta.clientName,
  });

  if (!builtDest.valid) {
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
      engecemaAccountIsolated: true,
      bbPagUnlinked: true,
      bbResponse: { error: 'invalid_destination', message: builtDest.error },
      message: builtDest.error,
    };
  }

  // Verificação rigorosa das variáveis de ambiente da API Direta Global Exchange (nunca usa conta PJ Engecema / BB_PAG_*)
  const missingVars = [];
  if (!cfg.hasGxApiUrl) missingVars.push('GX_API_URL / GX_PIX_WITHDRAW_URL');
  if (!cfg.hasGxApiCredentials) missingVars.push('GX_API_TOKEN ou GX_API_KEY / GX_API_SECRET ou GX_CLIENT_ID / GX_CLIENT_SECRET');

  if (cfg.gxEndpointError || missingVars.length > 0) {
    const configMsg = cfg.gxEndpointError
      ? cfg.gxEndpointError
      : `Configuração pendente para envio direto Global Exchange (sem conta PJ Engecema): defina ${missingVars.join(' e ')} nas variáveis de ambiente do servidor.`;

    if (refundOnDispatchFailure) {
      await refundWithdrawalAtomic({
        txid: effectiveTxid,
        reason: configMsg,
        httpStatus: 503,
        bbResponse: { error: 'missing_gx_direct_payout_config', missingVars, message: configMsg },
        bbStateDetail: configMsg,
      });
    } else {
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          const mov = (data.movements || []).find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
          if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
            mov.status = 'ERRO_GLOBAL_EXCHANGE';
            mov.bankStatus = 'ERRO_CONFIGURACAO_GX';
            mov.bbPagamentosHttpStatus = 503;
            mov.bbPagamentosResponse = { error: 'missing_gx_direct_payout_config', missingVars, message: configMsg };
            mov.errorDetail = configMsg;
            mov.bbStateDetail = configMsg;
            mov.note = configMsg;
            mov.updatedAt = new Date().toISOString();
            writeGxDataAtomic(data);
          }
        } catch {}
      });
    }

    return {
      success: false,
      stage: 'gx_configuration',
      status: refundOnDispatchFailure ? 'ESTORNADO' : 'ERRO_GLOBAL_EXCHANGE',
      statusCode: 503,
      httpStatus: 503,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      endpoint: cfg.gxWithdrawEndpoint || undefined,
      txid: effectiveTxid,
      origemConta: originMeta.origemConta,
      destinoEscolhido: builtDest.destinoEscolhido,
      engecemaAccountIsolated: true,
      bbPagUnlinked: true,
      isRefunded: refundOnDispatchFailure,
      bbResponse: {
        error: 'missing_gx_direct_payout_config',
        message: configMsg,
        missingVars,
        bbPagUnlinked: true,
        engecemaAccountIsolated: true,
      },
      message: configMsg,
    };
  }

  const gxAuth = await resolveGxAuthorizationHeader(cfg);
  if (!gxAuth.ok) {
    if (refundOnDispatchFailure) {
      await refundWithdrawalAtomic({
        txid: effectiveTxid,
        reason: gxAuth.message,
        httpStatus: gxAuth.statusCode || 401,
        bbResponse: { error: 'gx_oauth_error', message: gxAuth.message },
        bbStateDetail: gxAuth.message,
      });
    } else {
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          const mov = (data.movements || []).find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
          if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
            mov.status = 'ERRO_GLOBAL_EXCHANGE';
            mov.bankStatus = 'ERRO_AUTENTICACAO_GX';
            mov.bbPagamentosHttpStatus = gxAuth.statusCode || 401;
            mov.errorDetail = gxAuth.message;
            mov.bbStateDetail = gxAuth.message;
            mov.note = gxAuth.message;
            mov.updatedAt = new Date().toISOString();
            writeGxDataAtomic(data);
          }
        } catch {}
      });
    }

    return {
      success: false,
      stage: 'gx_auth',
      status: refundOnDispatchFailure ? 'ESTORNADO' : 'ERRO_GLOBAL_EXCHANGE',
      statusCode: gxAuth.statusCode || 401,
      httpStatus: gxAuth.statusCode || 401,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      endpoint: cfg.gxWithdrawEndpoint,
      txid: effectiveTxid,
      engecemaAccountIsolated: true,
      bbPagUnlinked: true,
      isRefunded: refundOnDispatchFailure,
      bbResponse: { error: 'gx_oauth_error', message: gxAuth.message },
      message: gxAuth.message,
    };
  }

  // Payload 100% desvinculado da conta PJ Engecema / BB_PAG_*
  const requestPayload = {
    txid: effectiveTxid,
    externalId: effectiveTxid,
    amount: numAmount,
    currency: 'BRL',
    origin: {
      institution: 'Global Exchange',
      accountType: originMeta.accountType,
      clientId: originMeta.clientId,
      clientEmail: originMeta.clientEmail,
      clientName: originMeta.clientName,
      clientDocument: originMeta.clientDocument || undefined,
      accountLabel: originMeta.origemConta,
    },
    destination: builtDest.destination,
    description: sanitizeText(params.description || existingMov?.description || `Saque Global Exchange ${originMeta.clientName}`, 80),
    engecemaPjAccountUnlinked: true,
  };

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'GlobalExchange-DirectPix/2.0',
  };
  if (gxAuth.authHeader) headers['Authorization'] = gxAuth.authHeader;
  if (cfg.gxApiKey) headers['X-API-Key'] = cfg.gxApiKey;
  if (cfg.gxApiSecret) headers['X-API-Secret'] = cfg.gxApiSecret;
  if (cfg.gxClientId) headers['X-Client-Id'] = cfg.gxClientId;
  if (cfg.gxClientSecret && !cfg.gxOAuthUrl) headers['X-Client-Secret'] = cfg.gxClientSecret;

  const nowIso = new Date().toISOString();
  const safeDisplayUrl = maskGwAppKeyInUrl(cfg.gxWithdrawEndpoint);

  try {
    const httpRes = await executeHttpOrHttpsRequest({
      url: cfg.gxWithdrawEndpoint,
      method: 'POST',
      timeoutMs: 15000,
      headers,
      body: JSON.stringify(requestPayload),
    });

    const httpStatus = Number(httpRes.statusCode) || 502;
    const rawData = httpRes.data && typeof httpRes.data === 'object' ? httpRes.data : null;
    const extractedE2E = extractEndToEndId(rawData);
    const gxTransferId = String(
      rawData?.transferId ||
      rawData?.payoutId ||
      rawData?.transactionId ||
      rawData?.protocol ||
      rawData?.id ||
      ''
    ).trim();
    const providerStatus = String(
      rawData?.status || rawData?.state || rawData?.situacao || rawData?.estado || ''
    ).trim();
    const statusClass = classifyDirectProviderStatus(providerStatus, httpStatus);

    if (statusClass === 'REJECTED' || (statusClass === 'ERROR' && refundOnDispatchFailure)) {
      const errDetail = extractBBErrorDetail(rawData, httpRes.raw, httpStatus);
      const fullErr = `Global Exchange recusou o envio direto (HTTP ${httpStatus}): ${errDetail}`;
      const refundRes = await refundWithdrawalAtomic({
        txid: effectiveTxid,
        reason: errDetail,
        httpStatus,
        bbResponse: rawData || { httpStatus, raw: httpRes.raw },
        bbStateDetail: fullErr,
      });

      return {
        success: false,
        stage: 'gx_dispatch',
        status: refundRes?.refunded || refundRes?.alreadyRefunded ? 'ESTORNADO' : 'ERRO_GLOBAL_EXCHANGE',
        statusCode: httpStatus >= 400 ? httpStatus : 422,
        httpStatus,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        endpoint: safeDisplayUrl,
        respondingUrl: safeDisplayUrl,
        txid: effectiveTxid,
        gxTransferId: gxTransferId || undefined,
        origemConta: originMeta.origemConta,
        destinoEscolhido: builtDest.destinoEscolhido,
        engecemaAccountIsolated: true,
        bbPagUnlinked: true,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: true,
        isRefunded: Boolean(refundRes?.refunded || refundRes?.alreadyRefunded),
        rejectionReason: errDetail,
        bbResponse: rawData || { httpStatus, raw: httpRes.raw },
        raw: httpRes.raw || '',
        message: `${fullErr}${refundRes?.refunded ? ' Saldo restituído ao cliente.' : ''}`,
      };
    }

    if (httpStatus < 200 || httpStatus >= 300) {
      const errDetail = extractBBErrorDetail(rawData, httpRes.raw, httpStatus);
      const fullErr = `API Global Exchange retornou HTTP ${httpStatus}: ${errDetail}`;
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          const mov = (data.movements || []).find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
          if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
            mov.status = 'ERRO_GLOBAL_EXCHANGE';
            mov.bankStatus = 'ERRO_GLOBAL_EXCHANGE';
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = rawData || { httpStatus, raw: httpRes.raw };
            mov.bbPagamentosRespondingUrl = safeDisplayUrl;
            mov.errorDetail = fullErr;
            mov.bbStateDetail = fullErr;
            mov.note = fullErr;
            mov.updatedAt = nowIso;
            writeGxDataAtomic(data);
          }
        } catch {}
      });
      return {
        success: false,
        stage: 'gx_dispatch',
        status: 'ERRO_GLOBAL_EXCHANGE',
        statusCode: httpStatus,
        httpStatus,
        applicationId: BB_PAG_APPLICATION_ID,
        applicationName: BB_PAG_APPLICATION_NAME,
        operatorName: GX_OPERATOR_NAME,
        apiName: BB_PAG_API_NAME,
        endpoint: safeDisplayUrl,
        txid: effectiveTxid,
        origemConta: originMeta.origemConta,
        destinoEscolhido: builtDest.destinoEscolhido,
        engecemaAccountIsolated: true,
        bbPagUnlinked: true,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: false,
        bbResponse: rawData || { httpStatus, raw: httpRes.raw },
        raw: httpRes.raw || '',
        message: fullErr,
      };
    }

    // HTTP 2xx da Global Exchange -> atualiza movimento removendo qualquer legado BB_PAG_*
    const isSyncSettled = statusClass === 'SETTLED' && Boolean(extractedE2E);
    const initialDetail = isSyncSettled
      ? `CONCLUIDO · Saque direto liquidado pela Global Exchange (E2E ${extractedE2E})`
      : extractedE2E
        ? `AGUARDANDO_COMPENSACAO_SPI · Saque enviado pela Global Exchange (E2E ${extractedE2E}). Verificando chegada no Banco do Brasil...`
        : `AGUARDANDO_COMPENSACAO_SPI · Saque enviado diretamente pela Global Exchange (${gxTransferId || effectiveTxid}). Aguardando E2E / liquidação no Banco do Brasil.`;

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
          mov.destinoEscolhido = builtDest.destinoEscolhido;
          mov.numeroRequisicao = undefined;
          mov.bbPagamentosProtocol = undefined;
          mov.identificadorPagamento = undefined;
          mov.bbPagamentosIdentificador = undefined;
          mov.bbPagamentosContrato = undefined;
          mov.loteDispatchState = 'DIRECT_GX_DISPATCHED';
          if (gxTransferId) mov.gxTransferId = gxTransferId;
          if (extractedE2E) mov.endToEndId = extractedE2E;
          mov.bbPagamentosHttpStatus = httpStatus;
          mov.bbPagamentosResponse = rawData || { httpStatus, gxTransferId, endToEndId: extractedE2E || undefined };
          mov.bbPagamentosRespondingUrl = safeDisplayUrl;
          mov.updatedAt = nowIso;
          mov.errorDetail = undefined;
          mov.bbStateDetail = initialDetail;
          mov.note = initialDetail;

          if (isSyncSettled) {
            mov.status = 'CONCLUIDO';
            mov.bankStatus = 'CONCLUIDO';
            mov.settledAt = nowIso;
          } else {
            mov.status = 'AGUARDANDO_COMPENSACAO_SPI';
            mov.bankStatus = extractedE2E ? 'AGUARDANDO_COMPENSACAO_SPI' : 'AGUARDANDO_E2E_GLOBAL_EXCHANGE';
            mov.settledAt = undefined;
          }

          const ledgerEntry = data.ledger.find((l) => l.txid === effectiveTxid);
          if (ledgerEntry) {
            ledgerEntry.status = isSyncSettled
              ? `Concluído · Saída Direta GX (E2E ${extractedE2E})`
              : `Enviado Direto GX · Aguardando Chegada Pix (${extractedE2E || gxTransferId || effectiveTxid})`;
          }

          writeGxDataAtomic(data);
        }
      } catch (persistErr) {
        console.error('[Global Exchange Direct Pix] Erro ao persistir envio direto:', persistErr?.message);
      }
    });

    // Se a Global Exchange já devolveu E2E e não veio marcado como liquidado, confirma ponta a ponta no BB Pix v2 (GET /pix/{e2eid})
    if (extractedE2E && !isSyncSettled) {
      const e2eCheck = await queryBBPixV2ByEndToEndId({
        txid: effectiveTxid,
        endToEndId: extractedE2E,
      });
      if (e2eCheck?.isSettledInBB) {
        return {
          ...e2eCheck,
          gxTransferId: gxTransferId || undefined,
          origemConta: originMeta.origemConta,
          destinoEscolhido: builtDest.destinoEscolhido,
          engecemaAccountIsolated: true,
          bbPagUnlinked: true,
          liquidationMode: 'DIRECT_GLOBAL_EXCHANGE_TO_CLIENT_PIX_VERIFIED_E2E',
        };
      }
      if (e2eCheck?.httpStatus === 404 || e2eCheck?.status === 'AGUARDANDO_COMPENSACAO_SPI') {
        scheduleDirectPixE2EPolling({ txid: effectiveTxid, endToEndId: extractedE2E });
        return {
          ...e2eCheck,
          gxTransferId: gxTransferId || undefined,
          origemConta: originMeta.origemConta,
          destinoEscolhido: builtDest.destinoEscolhido,
          engecemaAccountIsolated: true,
          bbPagUnlinked: true,
          autoTrackingScheduled: true,
          autoTrackingDelayMs: 3000,
          liquidationMode: 'DIRECT_GLOBAL_EXCHANGE_TO_CLIENT_PIX_SPI_TRANSIT',
        };
      }
    }

    return {
      success: true,
      stage: 'gx_dispatch',
      status: isSyncSettled ? 'CONCLUIDO' : 'AGUARDANDO_COMPENSACAO_SPI',
      statusCode: httpStatus,
      httpStatus,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      endpoint: safeDisplayUrl,
      respondingUrl: safeDisplayUrl,
      respondingUrls: [{ tipo: 'GLOBAL_EXCHANGE_PAYOUT', url: safeDisplayUrl, httpStatus }],
      queriedEndpoints: [{ tipo: 'GLOBAL_EXCHANGE_PAYOUT', url: safeDisplayUrl, httpStatus, matched200: true, bbResponse: rawData || { httpStatus } }],
      txid: effectiveTxid,
      gxTransferId: gxTransferId || undefined,
      endToEndId: extractedE2E || '',
      estadoPagamento: isSyncSettled ? 'CONCLUIDO' : 'AGUARDANDO_COMPENSACAO_SPI',
      bbStateDetail: initialDetail,
      isSettledInBB: isSyncSettled,
      isProcessingInBB: !isSyncSettled,
      isRejectedInBB: false,
      origemConta: originMeta.origemConta,
      destinoEscolhido: builtDest.destinoEscolhido,
      engecemaAccountIsolated: true,
      bbPagUnlinked: true,
      liquidationMode: 'DIRECT_GLOBAL_EXCHANGE_TO_CLIENT_PIX',
      autoTrackingScheduled: Boolean(extractedE2E && !isSyncSettled),
      autoTrackingDelayMs: 3000,
      bbResponse: rawData || { httpStatus, gxTransferId: gxTransferId || undefined, endToEndId: extractedE2E || undefined },
      raw: httpRes.raw || '',
      message: initialDetail,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errMsg = err?.message || 'Erro de comunicação ao acionar saída direta na Global Exchange.';

    if (refundOnDispatchFailure) {
      await refundWithdrawalAtomic({
        txid: effectiveTxid,
        reason: errMsg,
        httpStatus: statusCode,
        bbResponse: { error: err?.code || 'gx_network_error', message: errMsg, httpStatus: statusCode },
        bbStateDetail: errMsg,
      });
    } else {
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          const mov = (data.movements || []).find((m) => m.txid === effectiveTxid || m.id === effectiveTxid);
          if (mov && mov.status !== 'CONCLUIDO' && mov.status !== 'ESTORNADO') {
            mov.bbPagamentosHttpStatus = statusCode;
            mov.bbPagamentosResponse = { error: err?.code || 'gx_network_error', message: errMsg, httpStatus: statusCode };
            mov.bbPagamentosRespondingUrl = safeDisplayUrl;
            mov.updatedAt = nowIso;
            mov.status = 'ERRO_GLOBAL_EXCHANGE';
            mov.bankStatus = 'ERRO_COMUNICACAO_GX';
            mov.errorDetail = errMsg;
            mov.bbStateDetail = errMsg;
            mov.note = errMsg;
            writeGxDataAtomic(data);
          }
        } catch {}
      });
    }

    return {
      success: false,
      stage: 'gx_dispatch',
      status: refundOnDispatchFailure ? 'ESTORNADO' : 'ERRO_GLOBAL_EXCHANGE',
      statusCode,
      httpStatus: statusCode,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      endpoint: safeDisplayUrl,
      txid: effectiveTxid,
      origemConta: originMeta.origemConta,
      destinoEscolhido: builtDest.destinoEscolhido,
      engecemaAccountIsolated: true,
      bbPagUnlinked: true,
      isRefunded: refundOnDispatchFailure,
      bbResponse: { error: err?.code || 'gx_network_error', message: errMsg, httpStatus: statusCode },
      raw: errMsg,
      message: `Erro ao comunicar com API Global Exchange: ${errMsg}`,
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
        message: 'Informe o endToEndId (E2E) para consultar a chegada ponta a ponta no Banco do Brasil.',
      },
      message: 'endToEndId (E2E) obrigatório para consulta direta no BB Pix V2.',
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
 * Consulta unificada de chegada ponta a ponta (100% desvinculada de BB_PAG_AGENCIA / BB_PAG_CONTA):
 * 1) Prioriza endToEndId na API BB Pix V2 (GET /pix/v2/pix/{e2eid} · App 306867 somente leitura)
 * 2) Para ordens sem E2E (inclusive ordens antigas com numeroRequisicao legado), retorna orientação clara para
 *    disparo direto Global Exchange, consulta por E2E, conclusão pela Mesa GX ou estorno — sem nunca acionar a conta PJ Engecema.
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

  const resolvedE2E = explicitE2E || String(existingMov?.endToEndId || '').trim();
  if (resolvedE2E) {
    return queryBBPixV2ByEndToEndId({
      txid: cleanTxid || existingMov?.txid,
      endToEndId: resolvedE2E,
    });
  }

  const legacyReq = explicitReq || String(existingMov?.numeroRequisicao || existingMov?.bbPagamentosProtocol || '').trim();
  if (legacyReq) {
    const legacyMsg = `Ordem vinculada anteriormente ao lote legado #${legacyReq} (conta PJ Engecema desvinculada). Dispare diretamente pela conta do cliente na Global Exchange ("Disparar Saque Direto GX"), consulte informando o EndToEnd ID (E2E) no BB Pix v2, conclua pela Mesa GX ou estorne o saldo.`;
    return {
      success: true,
      stage: 'legacy_bb_pag_unlinked',
      status: existingMov?.status || 'AGUARDANDO_COMPENSACAO_SPI',
      statusCode: 200,
      httpStatus: 200,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      txid: cleanTxid || existingMov?.txid || undefined,
      numeroRequisicao: legacyReq,
      bbPagUnlinked: true,
      engecemaAccountIsolated: true,
      isSettledInBB: false,
      isProcessingInBB: true,
      isRejectedInBB: false,
      bbStateDetail: legacyMsg,
      bbResponse: {
        bbPagUnlinked: true,
        engecemaAccountIsolated: true,
        legacyNumeroRequisicao: legacyReq,
        message: legacyMsg,
      },
      message: legacyMsg,
    };
  }

  if (existingMov) {
    const msg = existingMov.gxTransferId
      ? `Saque enviado diretamente pela Global Exchange (${existingMov.gxTransferId}). Aguardando atribuição de EndToEnd ID (E2E) para confirmação no Banco do Brasil Pix v2.`
      : 'Ordem aguardando disparo direto pela Global Exchange (conta individual do cliente -> chave Pix destino, sem vínculo com conta PJ Engecema).';
    return {
      success: true,
      stage: existingMov.gxTransferId ? 'awaiting_e2e_from_gx' : 'awaiting_gx_dispatch',
      status: existingMov.status || 'AGUARDANDO_COMPENSACAO_SPI',
      statusCode: 200,
      httpStatus: 200,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: GX_OPERATOR_NAME,
      apiName: BB_PAG_API_NAME,
      txid: existingMov.txid || existingMov.id,
      gxTransferId: existingMov.gxTransferId || undefined,
      bbPagUnlinked: true,
      engecemaAccountIsolated: true,
      isSettledInBB: false,
      isProcessingInBB: true,
      isRejectedInBB: false,
      bbStateDetail: msg,
      bbResponse: existingMov.bbPagamentosResponse || {
        status: existingMov.status,
        bankStatus: existingMov.bankStatus,
        gxTransferId: existingMov.gxTransferId,
        bbPagUnlinked: true,
      },
      message: msg,
    };
  }

  return queryBBPixV2ByEndToEndId(params);
}

/**
 * Processa notificação de liquidação enviada em Webhook (por E2E, TXID ou gxTransferId)
 * sem qualquer vínculo com a conta PJ Engecema.
 */
async function processPagamentosLoteWebhookItem(item = {}, parentPayload = {}) {
  if (!item || typeof item !== 'object') return null;

  const finalE2E = extractEndToEndId(item) || extractEndToEndId(parentPayload);
  const txidRef = String(item.txid || item.externalId || parentPayload?.txid || '').trim();
  const gxTransferRef = String(item.transferId || item.payoutId || item.id || '').trim();
  const numReq = String(
    item.numeroRequisiçãoPagamento ??
      item.numeroRequisicaoPagamento ??
      item.numeroRequisicao ??
      parentPayload?.numeroRequisicao ??
      ''
  ).trim();
  const rawState = String(
    item.estadoPagamento ??
      item.textoEstado ??
      item.status ??
      parentPayload?.estadoRequisicao ??
      item.estado ??
      ''
  ).trim();
  const stateClass = classifyDirectProviderStatus(rawState, 200);
  const paidAt = item.dataPagamento || item.horario || new Date().toISOString();

  if (stateClass === 'SETTLED' || finalE2E) {
    await withGxDataLock(async () => {
      const data = readGxData();
      if (!Array.isArray(data.movements)) return;
      const mov = data.movements.find((m) =>
        (txidRef && (m.txid === txidRef || m.id === txidRef || m.externalTxid === txidRef)) ||
        (gxTransferRef && String(m.gxTransferId || '') === gxTransferRef) ||
        (finalE2E && m.endToEndId && String(m.endToEndId).trim().toLowerCase() === finalE2E.toLowerCase()) ||
        (numReq && (String(m.numeroRequisicao || '') === numReq || String(m.bbPagamentosProtocol || '') === numReq))
      );
      if (mov && mov.status !== 'ESTORNADO' && mov.status !== 'CANCELADO' && mov.bankStatus !== 'ESTORNADO_CUSTODIA') {
        if (finalE2E) mov.endToEndId = finalE2E;
        mov.status = 'CONCLUIDO';
        mov.bankStatus = 'CONCLUIDO';
        mov.settledAt = mov.settledAt || paidAt;
        mov.updatedAt = new Date().toISOString();
        mov.errorDetail = undefined;
        mov.bbPagamentosResponse = item;
        mov.bbStateDetail = `CONCLUIDO · Saque direto liquidado e confirmado via Webhook (${finalE2E ? `E2E ${finalE2E}` : mov.txid})`;
        mov.note = mov.bbStateDetail;

        if (Array.isArray(data.ledger)) {
          const ledgerEntry = data.ledger.find((l) => l.txid === mov.txid || l.txid === mov.id);
          if (ledgerEntry) {
            ledgerEntry.status = `Concluído · Confirmado Webhook (${finalE2E || mov.txid})`;
          }
        }
        writeGxDataAtomic(data);
      }
    });
    return { action: 'SETTLED', txid: txidRef, endToEndId: finalE2E };
  }

  if (stateClass === 'REJECTED') {
    const data = readGxData();
    const mov = (data.movements || []).find((m) =>
      (txidRef && (m.txid === txidRef || m.id === txidRef || m.externalTxid === txidRef)) ||
      (gxTransferRef && String(m.gxTransferId || '') === gxTransferRef) ||
      (numReq && (String(m.numeroRequisicao || '') === numReq || String(m.bbPagamentosProtocol || '') === numReq))
    );
    if (mov) {
      const reason = extractBBErrorDetail(item, '', 422);
      const refundRes = await refundWithdrawalAtomic({
        txid: mov.txid || mov.id,
        reason,
        httpStatus: 422,
        bbResponse: item,
      });
      return { action: 'REFUNDED', txid: mov.txid || mov.id, refundRes };
    }
  }

  return { action: 'IGNORED_PROCESSING', txid: txidRef };
}

const activeSettlementPollers = new Map();

function scheduleDirectPixE2EPolling(params = {}) {
  const txid = String(params.txid || '').trim();
  const endToEndId = String(params.endToEndId || '').trim();
  const key = txid || endToEndId;
  if (!key || !endToEndId) return false;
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
        const res = await queryBBPixV2ByEndToEndId({
          txid: txid || undefined,
          endToEndId,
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
        console.warn(`[Direct Pix E2E Auto-Poll] Aviso ao consultar E2E ${endToEndId}:`, err?.message || err);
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
        bst === 'AGUARDANDO_COMPENSACAO_SPI';
      return isPending && Boolean(m?.endToEndId);
    });

    for (const m of pending.slice(0, 10)) {
      const txid = String(m.txid || m.id || '').trim();
      const e2e = String(m.endToEndId || '').trim();
      if (!e2e) continue;
      try {
        await queryBBPixV2ByEndToEndId({
          txid: txid || undefined,
          endToEndId: e2e,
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
  executeGlobalExchangeDirectWithdraw,
  dispatchPagamentosLotePixTransfer: executeGlobalExchangeDirectWithdraw,
  executeGlobalExchangePixWithdraw: executeGlobalExchangeDirectWithdraw,
  queryBBPixV2ByEndToEndId,
  queryPagamentosBatchStatus,
  queryDirectWithdrawalStatus: queryPagamentosBatchStatus,
  processPagamentosLoteWebhookItem,
  scheduleDirectPixE2EPolling,
  schedulePagamentosSettlementPolling: scheduleDirectPixE2EPolling,
  resumePendingPagamentosSettlements,
};
