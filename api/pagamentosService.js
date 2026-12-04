const https = require('https');
const fs = require('fs');
const path = require('path');

// Carrega variáveis de ambiente caso ainda não carregadas
try {
  require('dotenv').config();
  require('dotenv').config({ path: path.resolve(process.cwd(), '.env') });
  require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
} catch {}

// Reutiliza exclusivamente o agente mTLS (BB_MTLS_CERT / BB_MTLS_KEY) e utilitários de lock/arquivo
// sem alterar em nada a integração GX PIX28 I99069 (recebimentos e webhooks) em ./pixService.
const pixService = require('./pixService');
const { createBBAgent, getMtlsDiagnostics, sanitizeGwAppKey, withGxDataLock } = pixService;

const BB_PAG_APPLICATION_ID = '300132';
const BB_PAG_APPLICATION_NAME = 'GX PAGAMENTOS';
const BB_PAG_OPERATOR_NAME = 'Global Exchange';
const BB_PAG_DEFAULT_CONTRATO = '29076';
const BB_PAG_LINKED_API_NAME = 'Pagamentos em Lote (v1)';
const BB_PAG_PROD_OAUTH_URL = 'https://oauth.bb.com.br/oauth/token';
const BB_PAG_PROD_TRANSFER_ENDPOINT = 'https://api-ip.bb.com.br/pagamentos-lote/v1/lotes-transferencias-pix';

const ALLOWED_BB_PAG_OAUTH_HOSTS = new Set([
  'oauth.bb.com.br',
  'oauth.hm.bb.com.br',
]);

const ALLOWED_BB_PAG_API_HOSTS = new Set([
  'api-ip.bb.com.br',
  'api.bb.com.br',
  'pagamentos-lote.mtls.api.bb.com.br',
  'api.hm.bb.com.br',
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

function cleanPagGwAppKey(val) {
  const cleaned = cleanEnvCredential(val);
  if (!cleaned) return '';
  if (!/^[a-z0-9_-]{8,256}$/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function buildSafeCredentialHint(val) {
  const s = String(val || '');
  if (!s) return null;
  if (s.length <= 8) return `(${s.length} chars)`;
  return `${s.slice(0, 4)}...${s.slice(-4)} (${s.length} chars)`;
}

function resolvePagamentosOAuthUrl() {
  const raw = cleanEnvString(process.env.BB_PAG_OAUTH_URL);
  if (!raw) return BB_PAG_PROD_OAUTH_URL;
  try {
    const cleaned = raw.replace(/^(https?:\/\/)+/i, 'https://');
    const parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return BB_PAG_PROD_OAUTH_URL;
    }
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_BB_PAG_OAUTH_HOSTS.has(host)) {
      return BB_PAG_PROD_OAUTH_URL;
    }
    const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '/oauth/token';
    return `https://${host}${pathname}`;
  } catch {
    return BB_PAG_PROD_OAUTH_URL;
  }
}

function resolvePagamentosTransferEndpoint() {
  const raw = cleanEnvString(process.env.BB_PAG_API_URL);
  if (!raw) return BB_PAG_PROD_TRANSFER_ENDPOINT;
  try {
    const cleaned = raw.replace(/^(https?:\/\/)+/i, 'https://');
    const parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return BB_PAG_PROD_TRANSFER_ENDPOINT;
    }
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_BB_PAG_API_HOSTS.has(host)) {
      return BB_PAG_PROD_TRANSFER_ENDPOINT;
    }
    let cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/') {
      cleanPath = '/pagamentos-lote/v1/lotes-transferencias-pix';
    } else if (/^\/pagamentos-lote\/v1$/i.test(cleanPath)) {
      cleanPath = '/pagamentos-lote/v1/lotes-transferencias-pix';
    }
    return `https://${host}${cleanPath}`;
  } catch {
    return BB_PAG_PROD_TRANSFER_ENDPOINT;
  }
}

function normalizePagamentosContrato(rawValue) {
  const digits = cleanEnvString(rawValue).replace(/\D/g, '');
  if (!digits || ['99069', '29067', '300132', '306878'].includes(digits) || /^3906\d{3}$/.test(digits)) {
    return BB_PAG_DEFAULT_CONTRATO;
  }
  return digits;
}

function resolvePagamentosOAuthScopeInfo() {
  const rawPagScope = cleanEnvString(process.env.BB_PAG_SCOPE);
  if (rawPagScope) {
    return { scope: rawPagScope, scopeSource: 'BB_PAG_SCOPE' };
  }
  const rawPagOauthScope = cleanEnvString(process.env.BB_PAG_OAUTH_SCOPE);
  if (rawPagOauthScope) {
    return { scope: rawPagOauthScope, scopeSource: 'BB_PAG_OAUTH_SCOPE' };
  }
  return { scope: '', scopeSource: 'OMITTED' };
}

function resolvePagamentosOAuthScope() {
  return resolvePagamentosOAuthScopeInfo().scope;
}

function buildMaskedAccountHint(rawVal) {
  const digits = String(rawVal || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length <= 3) return `${digits[0] || '*'}**`;
  return `***${digits.slice(-3)}`;
}

function getPagamentosConfig() {
  const clientId = cleanEnvCredential(process.env.BB_PAG_CLIENT_ID);
  const clientSecret = cleanEnvCredential(process.env.BB_PAG_CLIENT_SECRET);
  const gwAppKey = cleanPagGwAppKey(process.env.BB_PAG_GW_APP_KEY);

  // Contrato oficial exclusivo da Global Exchange · GX PAGAMENTOS (App 300132): 29076
  const contrato = normalizePagamentosContrato(process.env.BB_PAG_CONTRATO || BB_PAG_DEFAULT_CONTRATO);

  const agenciaDebitoRaw = cleanEnvString(process.env.BB_PAG_AGENCIA).replace(/\D/g, '');
  const contaDebitoRaw = cleanEnvString(process.env.BB_PAG_CONTA).replace(/\D/g, '');
  const contaDvRaw = cleanEnvString(process.env.BB_PAG_CONTA_DV)
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .slice(0, 1);

  const agenciaDebito = agenciaDebitoRaw ? parseInt(agenciaDebitoRaw, 10) : null;
  const contaCorrenteDebito = contaDebitoRaw ? parseInt(contaDebitoRaw, 10) : null;
  const digitoVerificadorContaCorrente = contaDvRaw || '';

  const hasAgencia = Boolean(agenciaDebito && Number.isFinite(agenciaDebito) && agenciaDebito > 0);
  const hasConta = Boolean(contaCorrenteDebito && Number.isFinite(contaCorrenteDebito) && contaCorrenteDebito > 0);
  const hasContaDv = Boolean(digitoVerificadorContaCorrente);
  const hasDebitAccountConfig = Boolean(contrato && hasAgencia && hasConta && hasContaDv);

  const tipoPagamentoNum = parseInt(cleanEnvString(process.env.BB_PAG_TIPO_PAGAMENTO || '128'), 10);
  const tipoPagamento = Number.isFinite(tipoPagamentoNum) && tipoPagamentoNum > 0 ? tipoPagamentoNum : 128;

  const oauthUrl = resolvePagamentosOAuthUrl();
  const transferEndpoint = resolvePagamentosTransferEndpoint();
  const isHomolog = oauthUrl.includes('.hm.bb.com.br');
  const { scope, scopeSource } = resolvePagamentosOAuthScopeInfo();
  const mtlsDiag = getMtlsDiagnostics
    ? getMtlsDiagnostics({ environment: isHomolog ? 'homologation' : 'production' })
    : null;

  const hasMtlsCert = !isHomolog && Boolean(
    mtlsDiag?.hasClientCert ||
    mtlsDiag?.loadedInAgent ||
    cleanEnvString(process.env.BB_MTLS_CERT)
  );
  const hasMtlsKey = !isHomolog && Boolean(
    mtlsDiag?.hasClientKey ||
    mtlsDiag?.loadedInAgent ||
    cleanEnvString(process.env.BB_MTLS_KEY)
  );

  return {
    applicationId: BB_PAG_APPLICATION_ID,
    applicationName: BB_PAG_APPLICATION_NAME,
    operatorName: BB_PAG_OPERATOR_NAME,
    apiName: BB_PAG_LINKED_API_NAME,
    linkedApiLabel: `API Vinculada / Escopo OAuth 2.0: ${BB_PAG_LINKED_API_NAME}`,
    environment: isHomolog ? 'homologation' : 'production',
    isHomolog,
    scope,
    scopeSource,
    scopeOmitted: !scope,
    contrato,
    numeroContratoPagamento: parseInt(contrato, 10) || 29076,
    agenciaDebito: hasAgencia ? agenciaDebito : null,
    contaCorrenteDebito: hasConta ? contaCorrenteDebito : null,
    digitoVerificadorContaCorrente,
    hasAgencia,
    hasConta,
    hasContaDv,
    hasDebitAccountConfig,
    agenciaMasked: hasAgencia ? agenciaDebitoRaw : null,
    contaMasked: hasConta ? buildMaskedAccountHint(contaDebitoRaw) : null,
    clientId,
    clientSecret,
    gwAppKey,
    hasClientId: Boolean(clientId),
    hasClientSecret: Boolean(clientSecret),
    hasGwAppKey: Boolean(gwAppKey),
    hasMtlsCert,
    hasMtlsKey,
    tipoPagamento,
    oauthUrl,
    transferEndpoint,
    mtls: mtlsDiag,
  };
}

function buildPagamentosForensicSnapshot(cfg = getPagamentosConfig()) {
  let cobClientId = '';
  let cobGwAppKey = '';
  try {
    const cobCfg = typeof pixService.getBBConfig === 'function' ? pixService.getBBConfig() : null;
    cobClientId = cleanEnvCredential(cobCfg?.clientId || '');
    cobGwAppKey = cleanEnvCredential(cobCfg?.gwAppKey || '');
  } catch {}

  let oauthHost = 'oauth.bb.com.br';
  try { oauthHost = new URL(cfg.oauthUrl).hostname; } catch {}

  const mtlsCertSubject = cfg.mtls?.certSubject || null;

  return {
    applicationId: cfg.applicationId,
    applicationName: cfg.applicationName,
    operatorName: cfg.operatorName,
    apiName: cfg.apiName,
    contrato: cfg.contrato,
    hasAgencia: cfg.hasAgencia,
    hasConta: cfg.hasConta,
    hasContaDv: cfg.hasContaDv,
    hasDebitAccountConfig: cfg.hasDebitAccountConfig,
    environment: cfg.environment,
    oauthUrl: cfg.oauthUrl,
    oauthHost,
    transferEndpoint: cfg.transferEndpoint,
    clientIdConfigured: cfg.hasClientId,
    clientIdHint: buildSafeCredentialHint(cfg.clientId),
    clientIdLength: cfg.clientId ? cfg.clientId.length : 0,
    clientIdIsEmail: Boolean(cfg.clientId && cfg.clientId.includes('@')),
    clientIdEqualsCobranca: Boolean(cfg.clientId && cobClientId && cfg.clientId === cobClientId),
    clientSecretConfigured: cfg.hasClientSecret,
    clientSecretLength: cfg.clientSecret ? cfg.clientSecret.length : 0,
    gwAppKeyConfigured: cfg.hasGwAppKey,
    gwAppKeyHint: buildSafeCredentialHint(cfg.gwAppKey),
    gwAppKeyEqualsCobranca: Boolean(cfg.gwAppKey && cobGwAppKey && cfg.gwAppKey.toLowerCase() === cobGwAppKey.toLowerCase()),
    scopeSource: cfg.scopeSource,
    scopeConfigured: cfg.scope || '',
    scopeOmitted: cfg.scopeOmitted,
    mtlsRequired: !cfg.isHomolog,
    mtlsLoadedInAgent: Boolean(cfg.mtls?.loadedInAgent),
    mtlsKeypairValid: Boolean(cfg.mtls?.keypairValid),
    mtlsCertExpired: Boolean(cfg.mtls?.certExpired),
    mtlsCertValidTo: cfg.mtls?.certValidTo || null,
    mtlsCertSubject,
    mtlsChainCertCount: Number(cfg.mtls?.chainCertCount || 0),
    mtlsReorderedLeafFirst: Boolean(cfg.mtls?.reorderedLeafFirst),
    mtlsTlsError: cfg.isHomolog ? null : (cfg.mtls?.tlsError || null),
    mtlsTlsErrorCode: cfg.isHomolog ? null : (cfg.mtls?.tlsErrorCode || null),
    mtlsSource: cfg.mtls?.source || null,
    mtlsStatus: cfg.mtls?.eCnpjA1Status || (cfg.isHomolog ? 'IGNORED_IN_HOMOLOGATION' : 'MISSING'),
    authHeaderFormat: 'Basic base64(BB_PAG_CLIENT_ID:BB_PAG_CLIENT_SECRET) + query/header gw-dev-app-key',
  };
}

function getPublicPagamentosStatus() {
  const cfg = getPagamentosConfig();
  const mtlsLoadedInAgent = !cfg.isHomolog && Boolean(cfg.mtls?.loadedInAgent);
  const mtlsKeypairValid = !cfg.isHomolog && Boolean(cfg.mtls?.keypairValid);
  const mtlsReady = cfg.isHomolog || Boolean(mtlsLoadedInAgent && !cfg.mtls?.certExpired);
  return {
    success: true,
    applicationId: cfg.applicationId,
    applicationName: cfg.applicationName,
    operatorName: cfg.operatorName,
    apiName: cfg.apiName,
    linkedApiLabel: cfg.linkedApiLabel,
    environment: cfg.environment,
    scope: cfg.scope,
    scopeSource: cfg.scopeSource,
    scopeOmitted: cfg.scopeOmitted,
    contrato: cfg.contrato,
    numeroContratoPagamento: cfg.numeroContratoPagamento,
    hasAgencia: cfg.hasAgencia,
    hasConta: cfg.hasConta,
    hasContaDv: cfg.hasContaDv,
    hasDebitAccountConfig: cfg.hasDebitAccountConfig,
    agenciaMasked: cfg.agenciaMasked,
    contaMasked: cfg.contaMasked,
    oauthUrl: cfg.oauthUrl,
    transferEndpoint: cfg.transferEndpoint,
    tipoPagamento: cfg.tipoPagamento,
    hasClientId: cfg.hasClientId,
    hasClientSecret: cfg.hasClientSecret,
    hasGwAppKey: cfg.hasGwAppKey,
    hasMtlsCert: cfg.hasMtlsCert,
    hasMtlsKey: cfg.hasMtlsKey,
    mtlsLoadedInAgent,
    mtlsKeypairValid,
    mtlsStatus: cfg.mtls?.eCnpjA1Status || (cfg.isHomolog ? 'IGNORED_IN_HOMOLOGATION' : 'MISSING'),
    mtlsChainCertCount: Number(cfg.mtls?.chainCertCount || 0),
    mtlsReorderedLeafFirst: Boolean(cfg.mtls?.reorderedLeafFirst),
    mtlsTlsError: cfg.isHomolog ? null : (cfg.mtls?.tlsError || null),
    mtlsTlsErrorCode: cfg.isHomolog ? null : (cfg.mtls?.tlsErrorCode || null),
    ready: Boolean(cfg.hasClientId && cfg.hasClientSecret && cfg.hasGwAppKey && mtlsReady),
    debitAccountReady: cfg.hasDebitAccountConfig,
    engecemaAccountIsolated: true,
    isolationMode: 'GLOBAL_EXCHANGE_INDEPENDENT_RAIL',
    documentoDebitoDefault: 0,
    documentoCreditoDefault: 0,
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
    console.error('[GX Pagamentos V1] Erro ao ler gx-data.json:', e?.message);
  }
  return { clients: [], movements: [], financialTransactions: [] };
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

function formatBBDataInt(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(date);

  const day = parts.find((p) => p.type === 'day')?.value || '01';
  const month = parts.find((p) => p.type === 'month')?.value || '01';
  const year = parts.find((p) => p.type === 'year')?.value || '2026';
  return parseInt(`${day}${month}${year}`, 10);
}

function sanitizeTextForBB(val, maxLen = 40) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 .,:;_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function inferPixKeyDescriptor(rawKey, declaredType) {
  const key = String(rawKey || '').trim();
  const declared = String(declaredType || '').trim().toLowerCase();

  if (!key) {
    return { valid: false, error: 'Chave Pix do favorecido é obrigatória para transferência via Pagamento em Lote (v1).' };
  }

  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (declared === 'random' || declared === 'evp' || declared === 'aleatoria' || uuidRegex.test(key)) {
    return {
      valid: true,
      keyType: 'EVP',
      formaIdentificacao: 4,
      fields: {
        formaIdentificacao: 4,
        identificacaoAleatoria: key,
      },
      normalizedKey: key,
    };
  }

  if (declared === 'email' || key.includes('@')) {
    const cleanEmail = key.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return { valid: false, error: 'Chave Pix de e-mail em formato inválido.' };
    }
    return {
      valid: true,
      keyType: 'EMAIL',
      formaIdentificacao: 2,
      fields: {
        formaIdentificacao: 2,
        email: cleanEmail,
      },
      normalizedKey: cleanEmail,
    };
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
    const ddd = parseInt(nationalDigits.slice(0, 2), 10);
    const phoneNum = parseInt(nationalDigits.slice(2), 10);
    return {
      valid: true,
      keyType: 'TELEFONE',
      formaIdentificacao: 1,
      fields: {
        formaIdentificacao: 1,
        dddTelefone: ddd,
        telefone: phoneNum,
      },
      normalizedKey: `+55${nationalDigits}`,
    };
  }

  if (declared === 'cnpj' || digits.length === 14) {
    if (digits.length !== 14) {
      return { valid: false, error: 'Chave Pix CNPJ deve conter 14 dígitos.' };
    }
    return {
      valid: true,
      keyType: 'CNPJ',
      formaIdentificacao: 3,
      fields: {
        formaIdentificacao: 3,
        cnpj: Number(digits),
      },
      normalizedKey: digits,
    };
  }

  if (declared === 'cpf' || digits.length === 11) {
    if (digits.length !== 11) {
      return { valid: false, error: 'Chave Pix CPF deve conter 11 dígitos.' };
    }
    return {
      valid: true,
      keyType: 'CPF',
      formaIdentificacao: 3,
      fields: {
        formaIdentificacao: 3,
        cpf: Number(digits),
      },
      normalizedKey: digits,
    };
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

function buildPixBatchTransferPayload(params = {}, config = getPagamentosConfig()) {
  const missingDebitParams = [];
  if (!config.contrato) missingDebitParams.push('BB_PAG_CONTRATO');
  if (!config.hasAgencia) missingDebitParams.push('BB_PAG_AGENCIA');
  if (!config.hasConta) missingDebitParams.push('BB_PAG_CONTA');
  if (!config.hasContaDv) missingDebitParams.push('BB_PAG_CONTA_DV');

  if (missingDebitParams.length > 0) {
    return {
      valid: false,
      missingParams: missingDebitParams,
      error: `Parâmetros técnicos da conta operacional da Global Exchange ausentes ou inválidos: ${missingDebitParams.join(', ')}. Configure BB_PAG_CONTRATO=29076, BB_PAG_AGENCIA, BB_PAG_CONTA e BB_PAG_CONTA_DV exclusivos da Global Exchange (100% isolados da conta corrente PJ da Engecema) antes de disparar o lote Pix.`,
    };
  }

  const numAmount = Number(Number(params.amount).toFixed(2));
  if (!Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000000) {
    return { valid: false, error: 'Valor da transferência Pix inválido (deve ser maior que R$ 0,00).' };
  }

  const keyInfo = inferPixKeyDescriptor(params.pixKey, params.pixKeyType);
  if (!keyInfo.valid) {
    return { valid: false, error: keyInfo.error };
  }

  const contratoStr = normalizePagamentosContrato(config.contrato || BB_PAG_DEFAULT_CONTRATO);
  const contratoInt = parseInt(contratoStr, 10) || 29076;

  const rawNumReq = params.numeroRequisicao
    ? parseInt(String(params.numeroRequisicao).replace(/\D/g, ''), 10)
    : (1000000 + (Date.now() % 8999999));
  const numeroRequisicao = Number.isFinite(rawNumReq) && rawNumReq >= 1 && rawNumReq <= 9999999
    ? rawNumReq
    : (1000000 + (Math.floor(Math.random() * 8999999)));

  const originMeta = params.originMeta || resolveClientOriginMetadata(params);
  const recipientSafe = sanitizeTextForBB(originMeta.clientName || 'Cliente Global Exchange', 35);
  const destinoEscolhido = `Chave Pix ${keyInfo.keyType}: ${keyInfo.normalizedKey}`;
  const directWithdrawalDescription = `Saque Direto Conta Global Exchange (${originMeta.accountType} - ${originMeta.holderLabel}) -> Destino escolhido pelo cliente (${destinoEscolhido})`;
  const descInstantaneo = sanitizeTextForBB(directWithdrawalDescription, 140);

  // Especificação BB Pagamentos em Lote (v1) para transferência por Chave Pix (formaIdentificacao 1, 2, 3 ou 4):
  // Utiliza exclusivamente a conta operacional Global Exchange (BB_PAG_CONTRATO, BB_PAG_AGENCIA, BB_PAG_CONTA, BB_PAG_CONTA_DV),
  // com documentoDebito=0 e documentoCredito=0 para isolamento total do CNPJ da Engecema, e sem campos bancários zerados.
  const transferItem = {
    data: formatBBDataInt(new Date()),
    valor: numAmount,
    documentoDebito: 0,
    documentoCredito: 0,
    descricaoPagamento: sanitizeTextForBB(`Saque GX ${originMeta.accountType} ${recipientSafe}`, 40),
    descricaoPagamentoInstantaneo: descInstantaneo,
    ...keyInfo.fields,
  };

  const disallowedBankFields = [
    'agencia',
    'conta',
    'digitoVerificadorConta',
    'tipoConta',
    'numeroCOMPE',
    'numeroISPB',
    'contaPagamento',
    'cpfDebito',
    'cnpjDebito',
    'cnpjPagador',
    'cnpjEmpresa',
    'documentoPagador',
  ];
  for (const bankField of disallowedBankFields) {
    if (Object.prototype.hasOwnProperty.call(transferItem, bankField)) {
      delete transferItem[bankField];
    }
  }

  const payload = {
    numeroRequisicao,
    numeroContratoPagamento: contratoInt,
    agenciaDebito: config.agenciaDebito,
    contaCorrenteDebito: config.contaCorrenteDebito,
    digitoVerificadorContaCorrente: config.digitoVerificadorContaCorrente,
    tipoPagamento: config.tipoPagamento || 128,
    listaTransferencias: [transferItem],
  };

  return {
    valid: true,
    payload,
    keyInfo,
    numeroRequisicao,
    contrato: String(contratoInt),
    numeroContratoPagamento: contratoInt,
    operatorName: BB_PAG_OPERATOR_NAME,
    originMeta,
    origemConta: originMeta.origemConta,
    destinoEscolhido,
    directWithdrawalDescription,
    documentoDebito: 0,
    documentoCredito: 0,
    engecemaAccountIsolated: true,
  };
}

function executeHttpsJsonOrFormRequest({ url, method, headers, body, agent, timeoutMs = 15000 }) {
  const parsedUrl = new URL(url);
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
      req = https.request(
        {
          hostname: parsedUrl.hostname,
          port: 443,
          path: requestPath,
          method: method || 'POST',
          agent,
          headers,
        },
        (res) => {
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
        }
      );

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

async function executeSinglePagamentosOAuthRequest({ config, scopeValue, timeoutMs = 15000 }) {
  const { clientId, clientSecret, gwAppKey, oauthUrl, isHomolog } = config;
  const agent = createBBAgent({
    useMtls: !isHomolog,
    environment: isHomolog ? 'homologation' : 'production',
  });
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const formParams = new URLSearchParams();
  formParams.set('grant_type', 'client_credentials');
  const trimmedScope = cleanEnvString(scopeValue);
  if (trimmedScope) {
    formParams.set('scope', trimmedScope);
  }
  const formBody = formParams.toString();

  const parsedOAuth = new URL(oauthUrl);
  parsedOAuth.searchParams.set('gw-dev-app-key', gwAppKey);

  const bbRes = await executeHttpsJsonOrFormRequest({
    url: parsedOAuth.toString(),
    method: 'POST',
    agent,
    body: formBody,
    timeoutMs,
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(formBody),
      'gw-dev-app-key': gwAppKey,
      Accept: 'application/json',
      'User-Agent': 'GlobalExchange-GXPagamentos-V1/1.0',
    },
  });

  const ok = bbRes.statusCode >= 200 && bbRes.statusCode < 300 && Boolean(bbRes.data?.access_token);
  const exactPayload = bbRes.data !== null
    ? bbRes.data
    : {
        httpStatus: bbRes.statusCode,
        rawPreview: bbRes.raw ? String(bbRes.raw).slice(0, 800) : `HTTP ${bbRes.statusCode}`,
      };

  return {
    ok,
    statusCode: bbRes.statusCode,
    access_token: ok ? String(bbRes.data.access_token) : '',
    token_type: bbRes.data?.token_type || 'Bearer',
    expires_in: bbRes.data?.expires_in ?? null,
    grantedScope: bbRes.data?.scope || trimmedScope || '',
    exactPayload,
    raw: bbRes.raw,
    errorCode: bbRes.data?.error || '',
    errorDescription: bbRes.data?.error_description || bbRes.data?.message || '',
  };
}

/**
 * Autenticação OAuth 2.0 exclusiva da aplicação GX PAGAMENTOS (ID: 300132)
 * API Vinculada: Pagamentos em Lote (v1)
 * O parâmetro scope é obtido dinamicamente via BB_PAG_SCOPE; quando não definido,
 * é omitido da requisição client_credentials para evitar erro invalid_scope.
 * Quando options.includeForensicProbes === true e o BB retornar HTTP 400 invalid_scope,
 * executa sondagens controladas e não-destrutivas para identificar a causa exata.
 */
async function requestPagamentosOAuthToken(options = {}) {
  const config = getPagamentosConfig();
  const { clientId, clientSecret, gwAppKey, oauthUrl, scope, apiName } = config;
  const includeForensicProbes = Boolean(options && options.includeForensicProbes);
  const forensicSnapshot = buildPagamentosForensicSnapshot(config);

  if (!clientId || !clientSecret || !gwAppKey) {
    const missing = [];
    if (!clientId) missing.push('BB_PAG_CLIENT_ID');
    if (!clientSecret) missing.push('BB_PAG_CLIENT_SECRET');
    if (!gwAppKey) missing.push('BB_PAG_GW_APP_KEY');
    const errMsg = `Credenciais exclusivas de pagamento não configuradas no servidor: ${missing.join(', ')}.`;
    return {
      success: false,
      statusCode: 400,
      httpStatus: 400,
      access_token: '',
      apiName,
      oauthUrl,
      scope: scope || '',
      scopeOmitted: !scope,
      bbResponse: { error: 'missing_pagamentos_credentials', error_description: errMsg, missing },
      raw: errMsg,
      forensic: {
        ...forensicSnapshot,
        invalidScopeDetected: false,
        diagnosisSummary: `Credenciais ausentes no Render: ${missing.join(', ')}.`,
        probes: [],
        workingScopeFound: null,
      },
      message: errMsg,
    };
  }

  try {
    const primary = await executeSinglePagamentosOAuthRequest({
      config,
      scopeValue: scope,
      timeoutMs: 15000,
    });

    const isInvalidScope =
      !primary.ok &&
      primary.statusCode === 400 &&
      (String(primary.errorCode).toLowerCase() === 'invalid_scope' ||
        String(primary.errorDescription).toLowerCase().includes('escopo'));

    let probes = [];
    let workingScopeFound = null;

    if (includeForensicProbes && isInvalidScope) {
      const candidateScopes = [];
      if (scope) {
        candidateScopes.push('');
      }
      candidateScopes.push(
        'pagamentos-lote.lotes-requisicao',
        'pagamentos-lote.transferencias-pix-requisicao',
        'pagamentos-lote.lotes-info pagamentos-lote.lotes-requisicao',
        'pagamentos-lote.transferencias-pix-info pagamentos-lote.transferencias-pix-requisicao'
      );

      const seenScopes = new Set([scope || '']);
      for (const cand of candidateScopes) {
        if (seenScopes.has(cand)) continue;
        seenScopes.add(cand);
        try {
          const probeRes = await executeSinglePagamentosOAuthRequest({
            config,
            scopeValue: cand,
            timeoutMs: 8000,
          });
          probes.push({
            scopeTested: cand || '(omitido)',
            scopeOmitted: !cand,
            httpStatus: probeRes.statusCode,
            success: probeRes.ok,
            hasAccessToken: Boolean(probeRes.access_token),
            grantedScope: probeRes.grantedScope || '',
            error: probeRes.errorCode || (probeRes.ok ? null : `http_${probeRes.statusCode}`),
            errorDescription: probeRes.errorDescription || '',
          });
          if (probeRes.ok && !workingScopeFound) {
            workingScopeFound = cand || '(omitido)';
            break;
          }
        } catch (probeErr) {
          probes.push({
            scopeTested: cand || '(omitido)',
            scopeOmitted: !cand,
            httpStatus: Number(probeErr?.statusCode) || 502,
            success: false,
            hasAccessToken: false,
            grantedScope: '',
            error: probeErr?.code || 'probe_error',
            errorDescription: probeErr?.message || 'Falha na sondagem de escopo.',
          });
        }
      }
    }

    let diagnosisSummary = '';
    if (primary.ok) {
      diagnosisSummary = 'Token OAuth 2.0 emitido com sucesso pelo Banco do Brasil.';
    } else if (forensicSnapshot.clientIdEqualsCobranca) {
      diagnosisSummary = 'COLISÃO DETECTADA: BB_PAG_CLIENT_ID no Render está idêntico ao BB_CLIENT_ID de Cobrança (App 306878). Substitua pelas credenciais exclusivas da App 300132 (GX PAGAMENTOS).';
    } else if (workingScopeFound) {
      diagnosisSummary = `Sondagem automática encontrou escopo aceito pelo BB: "${workingScopeFound}". Atualize BB_PAG_SCOPE no Render para corresponder.`;
    } else if (isInvalidScope) {
      diagnosisSummary = scope
        ? `Escopo configurado (${config.scopeSource}="${scope}") e sondagens oficiais v1 foram rejeitados pelo BB. Verifique no Gerenciador Financeiro BB PJ (aapj.bb.com.br) se a App 300132 está autorizada em Produção para o Contrato ${config.contrato} (Global Exchange) e remova/ajuste BB_PAG_SCOPE no Render.`
        : `Requisição sem scope e todas as sondagens v1 retornaram invalid_scope. Confirme no Gerenciador Financeiro BB PJ (aapj.bb.com.br > Segurança > API Banco do Brasil > Autorizar Aplicação) a vinculação da App 300132 ao Contrato ${config.contrato} (Global Exchange) e no Developers BB se Pagamentos em Lote (v1) está ativa em Produção.`;
    } else {
      diagnosisSummary = `OAuth retornou HTTP ${primary.statusCode}${primary.errorCode ? ` (${primary.errorCode})` : ''}.`;
    }

    return {
      success: primary.ok,
      statusCode: primary.statusCode,
      httpStatus: primary.statusCode,
      access_token: primary.access_token,
      hasAccessToken: Boolean(primary.access_token),
      token_type: primary.token_type,
      expires_in: primary.expires_in,
      apiName,
      scope: primary.grantedScope,
      scopeOmitted: !scope,
      oauthUrl,
      bbResponse: sanitizeOAuthResponseForClient(primary.exactPayload),
      raw: primary.ok ? '' : primary.raw,
      forensic: {
        ...forensicSnapshot,
        invalidScopeDetected: isInvalidScope,
        workingScopeFound,
        probes,
        diagnosisSummary,
      },
      message: primary.ok
        ? `Token OAuth 2.0 GX PAGAMENTOS (App ${BB_PAG_APPLICATION_ID} · ${apiName}) obtido com sucesso (HTTP ${primary.statusCode}).`
        : `Falha OAuth 2.0 GX PAGAMENTOS (HTTP ${primary.statusCode})${primary.errorCode ? ` [${primary.errorCode}]` : ''}.`,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errPayload = {
      error: err?.code || 'bb_pagamentos_oauth_error',
      message: err?.message || 'Falha de comunicação mTLS com OAuth Banco do Brasil.',
      httpStatus: statusCode,
    };
    return {
      success: false,
      statusCode,
      httpStatus: statusCode,
      access_token: '',
      hasAccessToken: false,
      apiName,
      oauthUrl,
      scope: scope || '',
      scopeOmitted: !scope,
      bbResponse: errPayload,
      raw: err?.message || '',
      forensic: {
        ...forensicSnapshot,
        invalidScopeDetected: false,
        workingScopeFound: null,
        probes: [],
        diagnosisSummary: errPayload.message,
      },
      message: errPayload.message,
    };
  }
}

function extractIdentificadorPagamento(data) {
  if (!data || typeof data !== 'object') return '';
  const candidates = [
    data.identificadorPagamento,
    data.codigoIdentificadorPagamento,
    data.listaTransferencias?.[0]?.identificadorPagamento,
    data.listaTransferencias?.[0]?.codigoIdentificadorPagamento,
    data.transferencias?.[0]?.identificadorPagamento,
    data.pagamentos?.[0]?.identificadorPagamento,
    data.listaPagamentos?.[0]?.identificadorPagamento,
    data.itens?.[0]?.identificadorPagamento,
    data.lote?.identificadorPagamento,
    data.lote?.listaTransferencias?.[0]?.identificadorPagamento,
    data.solicitacao?.identificadorPagamento,
    data.solicitacao?.listaTransferencias?.[0]?.identificadorPagamento,
    data.transferenciaPix?.identificadorPagamento,
    data.pagamentoPix?.identificadorPagamento,
  ];
  for (const cand of candidates) {
    const cleaned = String(cand || '').trim();
    if (cleaned) return cleaned;
  }
  return '';
}

function extractBBTransferErrors(data) {
  if (!data || typeof data !== 'object') return '';
  const messages = [];

  const collectFromList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item) continue;
      if (typeof item === 'string') {
        messages.push(item.trim());
        continue;
      }
      const code =
        item.codigo ||
        item.codigoErro ||
        item.codigoOcorrencia ||
        item.codigoDevolucao ||
        item.codigoMotivo ||
        item.codigoMotivoDevolucao ||
        item.codigoRejeicao ||
        item.codigoCritica ||
        '';
      const msg =
        item.mensagem ||
        item.mensagemErro ||
        item.texto ||
        item.textoErro ||
        item.descricao ||
        item.descricaoOcorrencia ||
        item.descricaoDevolucao ||
        item.descricaoRejeicao ||
        item.detalheOcorrencia ||
        item.motivo ||
        item.motivoDevolucao ||
        item.ocorrencia ||
        item.critica ||
        item.detalhe ||
        '';
      const combined = [code ? `[${code}]` : '', String(msg || '').trim()].filter(Boolean).join(' ').trim();
      if (combined) messages.push(combined);
    }
  };

  collectFromList(data.erros);
  collectFromList(data.listaErros);
  collectFromList(data.errors);
  collectFromList(data.ocorrencias);
  collectFromList(data.listaOcorrencias);
  collectFromList(data.listaOcorrencia);
  collectFromList(data.devolucoes);
  collectFromList(data.listaDevolucao);
  collectFromList(data.listaDevolucoes);
  collectFromList(data.criticas);
  collectFromList(data.listaCriticas);
  collectFromList(data.errosValidacao);

  const directCode =
    data.codigoDevolucao ||
    data.codigoMotivoDevolucao ||
    data.codigoOcorrencia ||
    data.codigoRejeicao ||
    data.codigoErro ||
    '';
  const directMsg =
    data.mensagemErro ||
    data.textoErro ||
    data.motivoRejeicao ||
    data.motivoDevolucao ||
    data.motivoInconsistencia ||
    data.descricaoOcorrencia ||
    data.descricaoDevolucao ||
    data.descricaoRejeicao ||
    data.detalheOcorrencia ||
    data.descricaoErro ||
    '';
  if (String(directMsg || '').trim()) {
    const code = directCode ? `[${directCode}] ` : '';
    messages.push(`${code}${String(directMsg).trim()}`);
  } else if (directCode) {
    messages.push(`Código ocorrência/devolução BB: ${directCode}`);
  }

  return Array.from(new Set(messages.filter(Boolean))).join(' | ');
}

function normalizeTextUpperNoAccents(val) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
}

function evaluatePagamentosStatus({ batchData, transferData, httpOk, httpStatus, stage }) {
  const firstTransfer =
    (Array.isArray(batchData?.listaTransferencias) ? batchData.listaTransferencias[0] : null) ||
    (Array.isArray(batchData?.pagamentos) ? batchData.pagamentos[0] : null) ||
    (Array.isArray(batchData?.listaPagamentos) ? batchData.listaPagamentos[0] : null) ||
    (Array.isArray(batchData?.transferencias) ? batchData.transferencias[0] : null) ||
    (Array.isArray(batchData?.itens) ? batchData.itens[0] : null) ||
    (Array.isArray(batchData?.solicitacao?.listaTransferencias) ? batchData.solicitacao.listaTransferencias[0] : null) ||
    null;

  const estadoRequisicaoRaw =
    batchData?.estadoRequisicao ??
    batchData?.codigoEstadoRequisicao ??
    batchData?.solicitacao?.estadoRequisicao ??
    transferData?.estadoRequisicao ??
    null;
  const estadoRequisicaoNum =
    estadoRequisicaoRaw !== null && estadoRequisicaoRaw !== undefined && String(estadoRequisicaoRaw).trim() !== ''
      ? Number(estadoRequisicaoRaw)
      : null;

  const codigoEstadoRaw =
    transferData?.codigoEstado ??
    transferData?.codigoEstadoPagamento ??
    firstTransfer?.codigoEstado ??
    firstTransfer?.codigoEstadoPagamento ??
    batchData?.codigoEstado ??
    null;

  const estadoPagamentoRaw = String(
    transferData?.estadoPagamento ||
      transferData?.nomeEstadoPagamento ||
      transferData?.textoEstado ||
      transferData?.descricaoEstado ||
      transferData?.situacao ||
      transferData?.estado ||
      (typeof transferData?.codigoEstado === 'string' ? transferData.codigoEstado : '') ||
      firstTransfer?.estadoPagamento ||
      firstTransfer?.nomeEstadoPagamento ||
      firstTransfer?.textoEstado ||
      firstTransfer?.descricaoEstado ||
      firstTransfer?.situacao ||
      firstTransfer?.estado ||
      (typeof firstTransfer?.codigoEstado === 'string' ? firstTransfer.codigoEstado : '') ||
      batchData?.estadoPagamento ||
      batchData?.nomeEstadoPagamento ||
      batchData?.textoEstado ||
      batchData?.descricaoEstado ||
      batchData?.situacao ||
      (typeof batchData?.codigoEstado === 'string' ? batchData.codigoEstado : '') ||
      ''
  ).trim();
  const estadoPagamentoNorm = normalizeTextUpperNoAccents(estadoPagamentoRaw);

  const bbErrorText =
    extractBBTransferErrors(transferData) ||
    extractBBTransferErrors(firstTransfer) ||
    extractBBTransferErrors(batchData);

  const officialE2E = String(
    transferData?.endToEndId ||
      transferData?.e2eId ||
      transferData?.idEndToEnd ||
      transferData?.codigoIdentificadorEndToEnd ||
      transferData?.autenticacaoBancaria ||
      transferData?.codigoAutenticacao ||
      firstTransfer?.endToEndId ||
      firstTransfer?.e2eId ||
      firstTransfer?.idEndToEnd ||
      firstTransfer?.autenticacaoBancaria ||
      batchData?.endToEndId ||
      batchData?.e2eId ||
      ''
  ).trim();

  // Etapa 2 (POST /lotes-transferencias-pix): HTTP 201 / recepção assíncrona -> OBRIGATORIAMENTE PROCESSANDO_LOTE_BB.
  // NUNCA marcar como concluído neste passo; a liquidação real só é confirmada via consulta GET até a conta destino.
  if (stage === 'transfer') {
    if (!httpOk) {
      const errReason = bbErrorText || batchData?.message || batchData?.error || `Banco do Brasil retornou HTTP ${httpStatus}`;
      return {
        estadoRequisicao: estadoRequisicaoRaw,
        codigoEstado: codigoEstadoRaw,
        estadoPagamento: estadoPagamentoRaw,
        officialE2E,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: true,
        rejectionReason: errReason,
        bbStateDetail: errReason,
      };
    }

    const isRejectedOnPost =
      (estadoRequisicaoNum !== null && [3, 7, 9].includes(estadoRequisicaoNum)) ||
      /\b(REJEITAD[OA]?|DEVOLVID[OA]?|CANCELAD[OA]?|INCONSISTENTE|RECUSAD[OA]?|ESTORNAD[OA]?|NAO[\s_]+(?:PAG[OA]?|EFETIVAD[OA]?|EFETUAD[OA]?)|IMPEDID[OA]?|FALH[OA]?|ERRO|BLOQUEAD[OA]?)\b/i.test(estadoPagamentoNorm) ||
      Boolean(bbErrorText);

    if (isRejectedOnPost) {
      const reason = bbErrorText || estadoPagamentoRaw || `Lote rejeitado pelo BB (estadoRequisicao: ${estadoRequisicaoRaw})`;
      return {
        estadoRequisicao: estadoRequisicaoRaw,
        codigoEstado: codigoEstadoRaw,
        estadoPagamento: estadoPagamentoRaw,
        officialE2E,
        isSettledInBB: false,
        isProcessingInBB: false,
        isRejectedInBB: true,
        rejectionReason: reason,
        bbStateDetail: reason,
      };
    }

    const detail =
      estadoRequisicaoNum === 4
        ? `Requisição processada pelo lote com pagamento não efetivado/rejeitado ou aguardando efetivação (estadoRequisicao: 4)${estadoPagamentoRaw ? ` · estadoPagamento: ${estadoPagamentoRaw}` : ''}`
        : `Processando Lote / Aguardando Liquidação Destino (estadoRequisicao: ${estadoRequisicaoRaw ?? '1'})`;

    return {
      estadoRequisicao: estadoRequisicaoRaw,
      codigoEstado: codigoEstadoRaw,
      estadoPagamento: estadoPagamentoRaw,
      officialE2E,
      isSettledInBB: false,
      isProcessingInBB: true,
      isRejectedInBB: false,
      rejectionReason: '',
      bbStateDetail: detail,
    };
  }

  // Etapa 3 (Consulta GET): só conclui quando confirmar liquidação real na conta destino
  const isRejectedKeyword =
    /\b(REJEITAD[OA]?|DEVOLVID[OA]?|CANCELAD[OA]?|INCONSISTENTE|RECUSAD[OA]?|ESTORNAD[OA]?|NAO[\s_]+(?:PAG[OA]?|EFETIVAD[OA]?|EFETUAD[OA]?)|IMPEDID[OA]?|FALH[OA]?|ERRO|BLOQUEAD[OA]?|INVALID[OA]?)\b/i.test(estadoPagamentoNorm);
  const isRejectedReqCode = estadoRequisicaoNum !== null && [3, 7, 9].includes(estadoRequisicaoNum);

  const isWaitingKeyword =
    /AGUARDAND|DEBITO|SALDO|PENDENT|PROCESSAND|AGENDAD|CONSISTENT|PREPARANDO|LIBERACAO|EM[\s_]+PROCESSAMENTO|NAO[\s_]+LIBERAD|INICIAD/i.test(estadoPagamentoNorm) &&
    !/\bDEBITAD[OA]\b/i.test(estadoPagamentoNorm);

  const isPaidKeyword =
    !/AGUARDAND|NAO[\s_]+PAG|NAO[\s_]+EFETIVAD|NAO[\s_]+EFETUAD|PENDENT/i.test(estadoPagamentoNorm) &&
    /\b(PAGO|PAGAMENTO[\s_]+EFETUAD[OA]?|EFETIVAD[OA]?|CREDITAD[OA]?|LIQUIDAD[OA]?|CONCLUID[OA]?)\b/i.test(estadoPagamentoNorm);

  const isRejectedInBB = isRejectedKeyword || isRejectedReqCode || Boolean(bbErrorText);

  const individualStateParts = [];
  if (estadoPagamentoRaw) individualStateParts.push(`estadoPagamento: ${estadoPagamentoRaw}`);
  if (codigoEstadoRaw !== null && codigoEstadoRaw !== undefined && String(codigoEstadoRaw).trim() !== '') {
    individualStateParts.push(`codigoEstado: ${codigoEstadoRaw}`);
  }
  const individualStateSummary = individualStateParts.join(' · ');

  if (isRejectedInBB) {
    const stateLabel = individualStateSummary || (estadoRequisicaoRaw !== null ? `estadoRequisicao ${estadoRequisicaoRaw}` : `HTTP ${httpStatus}`);
    const rejectionReason = bbErrorText
      ? `${stateLabel}${stateLabel ? ' · ' : ''}${bbErrorText}`
      : (individualStateSummary ||
          (estadoRequisicaoRaw !== null && estadoRequisicaoRaw !== undefined
            ? `Transferência rejeitada/devolvida pelo BB (estadoRequisicao: ${estadoRequisicaoRaw})`
            : `Erro na consulta BB (HTTP ${httpStatus})`));
    return {
      estadoRequisicao: estadoRequisicaoRaw,
      codigoEstado: codigoEstadoRaw,
      estadoPagamento: estadoPagamentoRaw,
      officialE2E,
      isSettledInBB: false,
      isProcessingInBB: false,
      isRejectedInBB: true,
      rejectionReason,
      bbStateDetail: `Rejeitado / Não Efetivado no BB: ${rejectionReason}`,
    };
  }

  const isSettledInBB =
    Boolean(httpOk) &&
    !isWaitingKeyword &&
    (isPaidKeyword || (estadoRequisicaoNum === 6 && Boolean(officialE2E)));

  let bbStateDetail = '';
  if (isSettledInBB) {
    bbStateDetail = `Transferência Concluída · Creditado na Conta Destino${individualStateSummary ? ` (${individualStateSummary})` : ''}${officialE2E ? ` · E2E ${officialE2E}` : ''}`;
  } else if (httpOk) {
    if (estadoRequisicaoNum === 4) {
      bbStateDetail = `Requisição processada pelo lote com pagamento não efetivado / rejeitado ou aguardando efetivação (estadoRequisicao: 4)${individualStateSummary ? ` · ${individualStateSummary}` : ''}`;
    } else if (isWaitingKeyword || individualStateSummary) {
      bbStateDetail = `Estado real BB: ${individualStateSummary || estadoPagamentoRaw}${estadoRequisicaoRaw !== null ? ` (estadoRequisicao: ${estadoRequisicaoRaw})` : ''} — Aguardando liquidação final na conta destino`;
    } else if (estadoRequisicaoRaw !== null) {
      bbStateDetail = `Processando Lote / Aguardando Liquidação Destino (estadoRequisicao: ${estadoRequisicaoRaw})`;
    } else {
      bbStateDetail = 'Processando Lote / Aguardando Liquidação Destino';
    }
  } else {
    bbStateDetail = `Consulta BB retornou HTTP ${httpStatus}`;
  }

  return {
    estadoRequisicao: estadoRequisicaoRaw,
    codigoEstado: codigoEstadoRaw,
    estadoPagamento: estadoPagamentoRaw,
    officialE2E,
    isSettledInBB,
    isProcessingInBB: Boolean(httpOk) && !isSettledInBB,
    isRejectedInBB: false,
    rejectionReason: '',
    bbStateDetail,
  };
}

/**
 * Dispara transferência Pix de saída via API Pagamento em Lote (v1) (Global Exchange · GX PAGAMENTOS · App 300132 · Contrato 29076)
 * Fluxo direto sem trânsito por conta escrow: Conta Individual Cliente Global Exchange (PF/PJ) -> Destino escolhido pelo cliente.
 * POST https://api-ip.bb.com.br/pagamentos-lote/v1/lotes-transferencias-pix?gw-dev-app-key=...
 */
async function executePagamentosPixBatchTransfer(params = {}) {
  const config = getPagamentosConfig();
  const cleanTxid = String(params.txid || '').trim();

  // Verifica estado em gx-data.json (se existir) para evitar envio duplicado ou de ordem estornada
  const dataSnapshot = readGxData();
  let existingMov = null;
  if (cleanTxid) {
    existingMov = (dataSnapshot.movements || []).find((m) => m.txid === cleanTxid || m.id === cleanTxid) || null;
    if (existingMov) {
      if (
        existingMov.status === 'CONCLUIDO_PAGO_BB' ||
        existingMov.status === 'CONFIRMADO' ||
        existingMov.bankStatus === 'CONCLUIDO_PAGO_BB' ||
        existingMov.bankStatus === 'LIQUIDADO_BANCO_DO_BRASIL'
      ) {
        return {
          success: false,
          statusCode: 409,
          httpStatus: 409,
          applicationId: BB_PAG_APPLICATION_ID,
          applicationName: BB_PAG_APPLICATION_NAME,
          operatorName: BB_PAG_OPERATOR_NAME,
          contrato: config.contrato,
          endpoint: config.transferEndpoint,
          bbResponse: { error: 'already_settled', message: 'Saque já liquidado no Banco do Brasil; envio bloqueado para evitar duplicidade.' },
          message: 'Saque já liquidado no Banco do Brasil; envio bloqueado para evitar duplicidade.',
        };
      }
      if (existingMov.status === 'ESTORNADO' || existingMov.status === 'CANCELADO' || existingMov.bankStatus === 'ESTORNADO_CUSTODIA') {
        return {
          success: false,
          statusCode: 409,
          httpStatus: 409,
          applicationId: BB_PAG_APPLICATION_ID,
          applicationName: BB_PAG_APPLICATION_NAME,
          operatorName: BB_PAG_OPERATOR_NAME,
          contrato: config.contrato,
          endpoint: config.transferEndpoint,
          bbResponse: { error: 'already_refunded', message: 'Saque já estornado para a custódia; transferência cancelada.' },
          message: 'Saque já estornado para a custódia; transferência cancelada.',
        };
      }
    }
  }

  const originMeta = resolveClientOriginMetadata(params, existingMov, dataSnapshot.clients || []);
  const effectiveAmount = params.amount !== undefined ? Number(params.amount) : Number(existingMov?.value);
  const effectivePixKey = params.pixKey || existingMov?.pixKey;
  const effectivePixKeyType = params.pixKeyType || existingMov?.pixKeyType;
  const effectiveDescription = params.description || existingMov?.description;

  const built = buildPixBatchTransferPayload(
    {
      txid: cleanTxid || `GX${Date.now()}`,
      amount: effectiveAmount,
      pixKey: effectivePixKey,
      pixKeyType: effectivePixKeyType,
      recipientName: originMeta.clientName,
      clientEmail: originMeta.clientEmail,
      clientId: originMeta.clientId,
      clientDocument: originMeta.clientDocument,
      accountType: originMeta.accountType,
      originMeta,
      description: effectiveDescription,
      numeroRequisicao: params.numeroRequisicao,
    },
    config
  );

  if (!built.valid) {
    return {
      success: false,
      stage: 'validation',
      statusCode: 400,
      httpStatus: 400,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: BB_PAG_OPERATOR_NAME,
      contrato: config.contrato,
      endpoint: config.transferEndpoint,
      missingParams: built.missingParams || undefined,
      bbResponse: {
        error: built.missingParams?.length ? 'missing_debit_account_env' : 'invalid_transfer_payload',
        missingParams: built.missingParams || undefined,
        message: built.error,
      },
      message: built.error,
    };
  }

  // 1. Autenticação OAuth 2.0 dedicada (App 300132)
  const oauthResult = await requestPagamentosOAuthToken();
  if (!oauthResult.success || !oauthResult.access_token) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: oauthResult.statusCode,
      httpStatus: oauthResult.httpStatus,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: BB_PAG_OPERATOR_NAME,
      contrato: config.contrato,
      oauthUrl: oauthResult.oauthUrl,
      endpoint: config.transferEndpoint,
      scope: config.scope,
      requestPayload: built.payload,
      origemConta: built.origemConta,
      destinoEscolhido: built.destinoEscolhido,
      liquidationMode: 'SAQUE_DIRETO_SEM_ESCROW',
      bbResponse: oauthResult.bbResponse,
      raw: oauthResult.raw,
      message: oauthResult.message,
    };
  }

  // 2. Envio POST oficial para Pagamentos em Lote V1 com mTLS + gw-dev-app-key
  const transferUrl = new URL(config.transferEndpoint);
  transferUrl.searchParams.set('gw-dev-app-key', config.gwAppKey);

  const sanitizedDisplayUrl = config.transferEndpoint;
  const jsonBody = JSON.stringify(built.payload);
  const agent = createBBAgent({
    useMtls: !config.isHomolog,
    environment: config.isHomolog ? 'homologation' : 'production',
  });

  try {
    const bbRes = await executeHttpsJsonOrFormRequest({
      url: transferUrl.toString(),
      method: 'POST',
      agent,
      body: jsonBody,
      timeoutMs: 15000,
      headers: {
        Authorization: `Bearer ${oauthResult.access_token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(jsonBody),
        'gw-dev-app-key': config.gwAppKey,
        Accept: 'application/json',
        'User-Agent': 'GlobalExchange-GXPagamentos-V1/1.0',
      },
    });

    const httpStatus = bbRes.statusCode;
    const ok = httpStatus >= 200 && httpStatus < 300;
    const exactBbJson = bbRes.data !== null
      ? bbRes.data
      : {
          httpStatus,
          rawPreview: bbRes.raw ? String(bbRes.raw).slice(0, 1200) : `HTTP ${httpStatus}`,
        };

    const protocolId = String(
      bbRes.data?.numeroRequisicao ||
      bbRes.data?.idProtocolo ||
      bbRes.data?.protocolo ||
      built.numeroRequisicao
    );

    const identificadorPagamento = extractIdentificadorPagamento(bbRes.data);
    const evalStatus = evaluatePagamentosStatus({
      batchData: bbRes.data,
      transferData: null,
      httpOk: ok,
      httpStatus,
      stage: 'transfer',
    });
    const officialE2E = evalStatus.officialE2E;

    // Atualiza gx-data.json sob mutex com o retorno exato do Banco do Brasil
    if (cleanTxid) {
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          if (!Array.isArray(data.movements)) data.movements = [];
          if (!Array.isArray(data.ledger)) data.ledger = [];

          const mov = data.movements.find((m) => m.txid === cleanTxid || m.id === cleanTxid);
          if (mov) {
            mov.clientDocument = originMeta.clientDocument || mov.clientDocument;
            mov.accountType = originMeta.accountType;
            mov.origemConta = built.origemConta;
            mov.destinoEscolhido = built.destinoEscolhido;
            mov.description = built.directWithdrawalDescription;
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = exactBbJson;
            mov.bbPagamentosContrato = built.contrato;
            mov.bbPagamentosProtocol = protocolId;
            if (identificadorPagamento) {
              mov.bbPagamentosIdentificador = identificadorPagamento;
            }
            mov.updatedAt = new Date().toISOString();

            if (ok && !evalStatus.isRejectedInBB) {
              // Etapa 2 (HTTP 201 com estadoRequisicao 1/2): OBRIGATORIAMENTE PROCESSANDO_LOTE_BB — NUNCA marcar como concluído neste passo
              mov.status = 'PROCESSANDO_LOTE_BB';
              mov.bankStatus = 'PROCESSANDO_LOTE_BB';
              mov.bbStateDetail = evalStatus.bbStateDetail;
              mov.settledAt = undefined;
              mov.errorDetail = undefined;
              mov.note = `Processando Lote / Aguardando Liquidação Destino (Global Exchange · App ${BB_PAG_APPLICATION_ID} · Contrato ${built.contrato} · Req ${protocolId}${identificadorPagamento ? ` · ID ${identificadorPagamento}` : ''} · estadoRequisicao: ${evalStatus.estadoRequisicao ?? '1'} · HTTP ${httpStatus})`;
            } else {
              mov.status = 'ERRO_BB';
              mov.bankStatus = 'ERRO_BANCO_DO_BRASIL';
              mov.bbStateDetail = evalStatus.bbStateDetail;
              mov.settledAt = undefined;
              mov.errorDetail = evalStatus.rejectionReason || `BB Pagamentos V1 HTTP ${httpStatus}`;
              mov.note = `Falha/Rejeição BB Pagamentos V1 (Contrato ${built.contrato} · Req ${protocolId} · HTTP ${httpStatus}): ${mov.errorDetail}`;
            }

            const ledgerEntry = data.ledger.find((l) => l.txid === cleanTxid);
            if (ledgerEntry && ok && !evalStatus.isRejectedInBB) {
              ledgerEntry.status = `Processando Lote / Aguardando Liquidação Destino (Contrato ${built.contrato} · Req ${protocolId})`;
            }

            writeGxDataAtomic(data);
          }
        } catch (persistErr) {
          console.error('[GX Pagamentos V1] Erro ao persistir resposta BB:', persistErr?.message);
        }
      });
    }

    const shouldScheduleAutoTrack = Boolean(
      ok && !evalStatus.isRejectedInBB && (protocolId || identificadorPagamento)
    );
    if (shouldScheduleAutoTrack) {
      const autoTimer = setTimeout(() => {
        queryPagamentosBatchStatus({
          txid: cleanTxid || undefined,
          numeroRequisicao: protocolId || undefined,
          identificadorPagamento: identificadorPagamento || undefined,
        }).catch((trackErr) => {
          console.warn('[GX Pagamentos V1 Auto-Tracking] Erro na consulta automática após 3s:', trackErr?.message);
        });
      }, 3000);
      if (typeof autoTimer.unref === 'function') {
        autoTimer.unref();
      }
    }

    return {
      success: ok && !evalStatus.isRejectedInBB,
      stage: 'transfer',
      statusCode: httpStatus,
      httpStatus,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: BB_PAG_OPERATOR_NAME,
      contrato: built.contrato,
      numeroContratoPagamento: built.numeroContratoPagamento,
      oauthUrl: oauthResult.oauthUrl,
      endpoint: sanitizedDisplayUrl,
      requestPayload: built.payload,
      txid: cleanTxid || undefined,
      protocolo: protocolId,
      identificadorPagamento: identificadorPagamento || undefined,
      estadoRequisicao: evalStatus.estadoRequisicao,
      codigoEstado: evalStatus.codigoEstado ?? undefined,
      estadoPagamento: evalStatus.estadoPagamento || undefined,
      bbStateDetail: evalStatus.bbStateDetail || undefined,
      isSettledInBB: false,
      isProcessingInBB: ok && !evalStatus.isRejectedInBB,
      isRejectedInBB: evalStatus.isRejectedInBB,
      rejectionReason: evalStatus.rejectionReason || undefined,
      endToEndId: officialE2E || undefined,
      origemConta: built.origemConta,
      destinoEscolhido: built.destinoEscolhido,
      directWithdrawalDescription: built.directWithdrawalDescription,
      liquidationMode: 'SAQUE_DIRETO_SEM_ESCROW',
      engecemaAccountIsolated: true,
      isolationMode: 'GLOBAL_EXCHANGE_INDEPENDENT_RAIL',
      documentoDebito: 0,
      documentoCredito: 0,
      autoTrackingScheduled: shouldScheduleAutoTrack,
      autoTrackingDelayMs: shouldScheduleAutoTrack ? 3000 : undefined,
      bbResponse: exactBbJson,
      raw: bbRes.raw,
      message: ok && !evalStatus.isRejectedInBB
        ? `Lote Pix enviado ao Banco do Brasil (HTTP ${httpStatus} · estadoRequisicao: ${evalStatus.estadoRequisicao ?? '1'} · Req ${protocolId}). Status: PROCESSANDO_LOTE_BB ("Processando Lote / Aguardando Liquidação Destino") — verificação automática GET agendada para 3s.`
        : `Banco do Brasil retornou ${evalStatus.rejectionReason || `HTTP ${httpStatus}`} (Global Exchange · App ${BB_PAG_APPLICATION_ID} · Contrato ${built.contrato}).`,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errPayload = {
      error: err?.code || 'bb_pagamentos_transfer_error',
      message: err?.message || 'Erro de comunicação mTLS ao enviar lote Pix para o Banco do Brasil.',
      httpStatus: statusCode,
    };

    return {
      success: false,
      stage: 'transfer',
      statusCode,
      httpStatus: statusCode,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: BB_PAG_OPERATOR_NAME,
      contrato: built.contrato,
      numeroContratoPagamento: built.numeroContratoPagamento,
      oauthUrl: oauthResult.oauthUrl,
      endpoint: sanitizedDisplayUrl,
      requestPayload: built.payload,
      txid: cleanTxid || undefined,
      origemConta: built.origemConta,
      destinoEscolhido: built.destinoEscolhido,
      liquidationMode: 'SAQUE_DIRETO_SEM_ESCROW',
      bbResponse: errPayload,
      raw: err?.message || '',
      message: errPayload.message,
    };
  }
}

async function executeResilientBBGetCandidates({ candidates, accessToken, gwAppKey, agent, queriedEndpoints }) {
  let winningResult = null;
  let lastResult = null;

  for (const candidate of candidates) {
    const reqUrl = new URL(candidate.url);
    reqUrl.searchParams.set('gw-dev-app-key', gwAppKey);

    const bbRes = await executeHttpsJsonOrFormRequest({
      url: reqUrl.toString(),
      method: 'GET',
      agent,
      timeoutMs: 15000,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'gw-dev-app-key': gwAppKey,
        Accept: 'application/json',
        'User-Agent': 'GlobalExchange-GXPagamentos-V1/1.0',
      },
    });

    const exactJson =
      bbRes.data !== null
        ? bbRes.data
        : {
            httpStatus: bbRes.statusCode,
            rawPreview: bbRes.raw ? String(bbRes.raw).slice(0, 1200) : `HTTP ${bbRes.statusCode}`,
          };

    const isHttp2xx = bbRes.statusCode >= 200 && bbRes.statusCode < 300;
    queriedEndpoints.push({
      tipo: candidate.tipo,
      url: candidate.url,
      httpStatus: bbRes.statusCode,
      matched200: isHttp2xx,
      bbResponse: exactJson,
    });

    const entry = {
      url: candidate.url,
      tipo: candidate.tipo,
      res: bbRes,
      exactJson,
      ok: isHttp2xx,
    };
    lastResult = entry;

    if (isHttp2xx) {
      winningResult = entry;
      break;
    }
  }

  return winningResult || lastResult;
}

/**
 * Consulta resiliente do status real do lote/solicitação e do pagamento individual até a conta destino
 * na API Pagamentos em Lote (v1) (Global Exchange · GX PAGAMENTOS · App 300132 · Contrato 29076):
 * 1) Lote / Solicitação:
 *    - Primária:  GET /pagamentos-lote/v1/lotes-transferencias-pix/{numeroRequisicao}/solicitacao
 *    - Fallback:  GET /pagamentos-lote/v1/solicitacoes-transferencias-pix/{numeroRequisicao}
 * 2) Pagamento individual até a conta destino (escopo pagamentos-lote.transferencias-pix-info):
 *    - Oficial:   GET https://api-ip.bb.com.br/pagamentos-lote/v1/transferencias-pix/{identificadorPagamento}
 */
async function queryPagamentosBatchStatus(params = {}) {
  const config = getPagamentosConfig();
  const cleanTxid = String(params.txid || '').trim();

  let existingMov = null;
  if (cleanTxid) {
    const dataSnapshot = readGxData();
    existingMov = (dataSnapshot.movements || []).find((m) => m.txid === cleanTxid || m.id === cleanTxid) || null;
  }

  let rawReqId = String(
    params.numeroRequisicao ||
      existingMov?.bbPagamentosProtocol ||
      existingMov?.bbPagamentosResponse?.numeroRequisicao ||
      existingMov?.bbPagamentosResponse?.lote?.numeroRequisicao ||
      ''
  ).replace(/\D/g, '');

  let rawIdentificador = String(
    params.identificadorPagamento ||
      existingMov?.bbPagamentosIdentificador ||
      extractIdentificadorPagamento(existingMov?.bbPagamentosResponse) ||
      ''
  ).replace(/\D/g, '');

  // Se o protocolo salvo tiver mais de 9 dígitos (ex.: identificadorPagamento de 17 dígitos), preserva como identificadorPagamento
  if (rawReqId.length > 9 && !rawIdentificador) {
    rawIdentificador = rawReqId;
    rawReqId = String(
      existingMov?.bbPagamentosResponse?.numeroRequisicao ||
        existingMov?.bbPagamentosResponse?.lote?.numeroRequisicao ||
        ''
    ).replace(/\D/g, '');
  }

  if (!rawReqId && !rawIdentificador) {
    return {
      success: false,
      statusCode: 400,
      httpStatus: 400,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: BB_PAG_OPERATOR_NAME,
      apiName: config.apiName,
      contrato: config.contrato,
      txid: cleanTxid || undefined,
      bbResponse: {
        error: 'missing_protocol',
        message: 'Esta ordem ainda não possui Número de Requisição/Lote nem Identificador de Pagamento no Banco do Brasil. Envie o lote primeiro ou informe o número da requisição para consultar no BB.',
      },
      message: 'Ordem ainda não enviada ao lote do Banco do Brasil (sem número de requisição).',
    };
  }

  const oauthResult = await requestPagamentosOAuthToken();
  if (!oauthResult.success || !oauthResult.access_token) {
    return {
      success: false,
      stage: 'oauth',
      statusCode: oauthResult.statusCode,
      httpStatus: oauthResult.httpStatus,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: BB_PAG_OPERATOR_NAME,
      apiName: config.apiName,
      contrato: config.contrato,
      oauthUrl: oauthResult.oauthUrl,
      endpoint: config.transferEndpoint,
      scope: config.scope,
      txid: cleanTxid || undefined,
      protocolo: rawReqId || undefined,
      identificadorPagamento: rawIdentificador || undefined,
      bbResponse: oauthResult.bbResponse,
      raw: oauthResult.raw,
      message: oauthResult.message,
    };
  }

  const baseTransferUrl = new URL(config.transferEndpoint);
  const lotesPath = baseTransferUrl.pathname.replace(/\/+$/, '');
  const v1RootPath = lotesPath.replace(/\/lotes-transferencias-pix$/i, '') || '/pagamentos-lote/v1';

  const agent = createBBAgent({
    useMtls: !config.isHomolog,
    environment: config.isHomolog ? 'homologation' : 'production',
  });

  const queriedEndpoints = [];
  let batchAttempt = null;
  let transferAttempt = null;

  try {
    if (rawReqId) {
      const encodedReq = encodeURIComponent(rawReqId);
      const batchCandidates = [
        {
          tipo: 'LOTE_SOLICITACAO',
          url: `https://${baseTransferUrl.hostname}${v1RootPath}/lotes-transferencias-pix/${encodedReq}/solicitacao`,
        },
        {
          tipo: 'LOTE_SOLICITACAO_FALLBACK',
          url: `https://${baseTransferUrl.hostname}${v1RootPath}/solicitacoes-transferencias-pix/${encodedReq}`,
        },
      ];

      batchAttempt = await executeResilientBBGetCandidates({
        candidates: batchCandidates,
        accessToken: oauthResult.access_token,
        gwAppKey: config.gwAppKey,
        agent,
        queriedEndpoints,
      });

      if (!rawIdentificador && batchAttempt?.res?.data) {
        rawIdentificador = extractIdentificadorPagamento(batchAttempt.res.data);
      }
    }

    if (rawIdentificador) {
      const encodedId = encodeURIComponent(rawIdentificador);
      const transferCandidates = [
        {
          tipo: 'PAGAMENTO_PIX',
          url: `https://${baseTransferUrl.hostname}${v1RootPath}/transferencias-pix/${encodedId}`,
        },
      ];

      transferAttempt = await executeResilientBBGetCandidates({
        candidates: transferCandidates,
        accessToken: oauthResult.access_token,
        gwAppKey: config.gwAppKey,
        agent,
        queriedEndpoints,
      });
    }

    const batchRes = batchAttempt?.res || null;
    const transferRes = transferAttempt?.res || null;
    const batchOk = Boolean(batchAttempt?.ok);
    const transferOk = Boolean(transferAttempt?.ok);
    const ok = batchOk || transferOk;

    const respondingUrls = queriedEndpoints
      .filter((ep) => ep.httpStatus >= 200 && ep.httpStatus < 300)
      .map((ep) => ({
        tipo: ep.tipo,
        url: ep.url,
        httpStatus: ep.httpStatus,
      }));
    const respondingUrl = respondingUrls.length > 0 ? respondingUrls[respondingUrls.length - 1].url : null;

    const httpStatus = transferAttempt && !batchAttempt
      ? transferRes.statusCode
      : batchAttempt && !transferAttempt
        ? batchRes.statusCode
        : transferOk && !batchOk
          ? transferRes.statusCode
          : batchOk && !transferOk
            ? batchRes.statusCode
            : (transferRes?.statusCode || batchRes?.statusCode || 500);

    let exactBbJson;
    if (batchAttempt && transferAttempt) {
      exactBbJson = {
        respondingUrls,
        lote: {
          url: batchAttempt.url,
          httpStatus: batchRes.statusCode,
          payload: batchAttempt.exactJson,
        },
        pagamentoPix: {
          url: transferAttempt.url,
          httpStatus: transferRes.statusCode,
          payload: transferAttempt.exactJson,
        },
      };
    } else if (transferAttempt) {
      exactBbJson = transferAttempt.exactJson;
    } else if (batchAttempt) {
      exactBbJson = batchAttempt.exactJson;
    } else {
      exactBbJson = { httpStatus };
    }

    const evalStatus = evaluatePagamentosStatus({
      batchData: batchAttempt?.ok ? batchRes?.data : (batchRes?.data || null),
      transferData: transferAttempt?.ok ? transferRes?.data : (transferRes?.data || null),
      httpOk: ok,
      httpStatus,
      stage: 'query_batch',
    });

    const officialE2E = evalStatus.officialE2E;

    if (cleanTxid) {
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          if (!Array.isArray(data.movements)) data.movements = [];
          if (!Array.isArray(data.ledger)) data.ledger = [];
          const mov = data.movements.find((m) => m.txid === cleanTxid || m.id === cleanTxid);
          if (mov) {
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = exactBbJson;
            mov.bbPagamentosContrato = config.contrato;
            if (rawReqId) mov.bbPagamentosProtocol = rawReqId;
            if (rawIdentificador) mov.bbPagamentosIdentificador = rawIdentificador;
            if (respondingUrl) mov.bbPagamentosRespondingUrl = respondingUrl;
            mov.bbStateDetail = evalStatus.bbStateDetail || mov.bbStateDetail;
            mov.updatedAt = new Date().toISOString();
            if (officialE2E) mov.endToEndId = officialE2E;

            if (evalStatus.isSettledInBB) {
              mov.status = 'CONCLUIDO_PAGO_BB';
              mov.bankStatus = 'CONCLUIDO_PAGO_BB';
              mov.settledAt = mov.settledAt || new Date().toISOString();
              mov.errorDetail = undefined;
              mov.note = `Transferência Concluída · Creditado na Conta Destino (Global Exchange · App ${BB_PAG_APPLICATION_ID} · Contrato ${config.contrato} · Req ${rawReqId || '—'}${rawIdentificador ? ` · ID ${rawIdentificador}` : ''} · HTTP ${httpStatus}${officialE2E ? ` · E2E ${officialE2E}` : ''}) | Liquidação direta sem trânsito por conta escrow`;
            } else if (evalStatus.isRejectedInBB) {
              mov.status = 'ERRO_BB';
              mov.bankStatus = 'ERRO_BANCO_DO_BRASIL';
              mov.settledAt = undefined;
              mov.errorDetail = evalStatus.rejectionReason;
              mov.note = `Rejeição/Devolução confirmada pelo BB (Contrato ${config.contrato} · Req ${rawReqId || '—'} · HTTP ${httpStatus}): ${evalStatus.rejectionReason}`;
            } else if (ok) {
              mov.status = 'PROCESSANDO_LOTE_BB';
              mov.bankStatus = 'PROCESSANDO_LOTE_BB';
              mov.settledAt = undefined;
              mov.errorDetail = undefined;
              mov.note = `${evalStatus.bbStateDetail || 'Processando Lote / Aguardando Liquidação Destino'} (Contrato ${config.contrato} · Req ${rawReqId || '—'}${rawIdentificador ? ` · ID ${rawIdentificador}` : ''} · HTTP ${httpStatus})`;
            }

            const ledgerEntry = data.ledger.find((l) => l.txid === cleanTxid);
            if (ledgerEntry) {
              if (evalStatus.isSettledInBB) {
                ledgerEntry.status = `Transferência Concluída · Creditado na Conta Destino (Contrato ${config.contrato} · Req ${rawReqId || rawIdentificador})`;
              } else if (evalStatus.isRejectedInBB) {
                ledgerEntry.status = `Rejeição/Ocorrência BB (Contrato ${config.contrato} · Req ${rawReqId || rawIdentificador})`;
              } else if (ok) {
                ledgerEntry.status = `Processando Lote / Aguardando Liquidação Destino (Contrato ${config.contrato} · Req ${rawReqId || rawIdentificador})`;
              }
            }

            writeGxDataAtomic(data);
          }
        } catch (persistErr) {
          console.error('[GX Pagamentos V1] Erro ao persistir consulta de lote:', persistErr?.message);
        }
      });
    }

    const batchDisplayUrl = batchAttempt?.url || '';
    const transferDisplayUrl = transferAttempt?.url || '';
    const displayEndpoint =
      respondingUrls.length > 0
        ? respondingUrls.map((r) => r.url).join('  |  ')
        : [batchDisplayUrl, transferDisplayUrl].filter(Boolean).join('  |  ');

    return {
      success: ok && !evalStatus.isRejectedInBB,
      stage: 'query_batch',
      statusCode: httpStatus,
      httpStatus,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: BB_PAG_OPERATOR_NAME,
      apiName: config.apiName,
      contrato: config.contrato,
      numeroContratoPagamento: config.numeroContratoPagamento,
      oauthUrl: oauthResult.oauthUrl,
      endpoint: displayEndpoint,
      respondingUrl,
      respondingUrls,
      batchEndpoint: batchDisplayUrl || undefined,
      transferQueryEndpoint: transferDisplayUrl || undefined,
      queriedEndpoints,
      txid: cleanTxid || undefined,
      protocolo: rawReqId || undefined,
      identificadorPagamento: rawIdentificador || undefined,
      estadoRequisicao: evalStatus.estadoRequisicao,
      codigoEstado: evalStatus.codigoEstado ?? undefined,
      estadoPagamento: evalStatus.estadoPagamento || undefined,
      bbStateDetail: evalStatus.bbStateDetail || undefined,
      isSettledInBB: evalStatus.isSettledInBB,
      isProcessingInBB: evalStatus.isProcessingInBB,
      isRejectedInBB: evalStatus.isRejectedInBB,
      rejectionReason: evalStatus.rejectionReason || undefined,
      endToEndId: officialE2E || undefined,
      engecemaAccountIsolated: true,
      isolationMode: 'GLOBAL_EXCHANGE_INDEPENDENT_RAIL',
      bbResponse: exactBbJson,
      raw: transferRes?.raw || batchRes?.raw || '',
      message: evalStatus.isSettledInBB
        ? `Transferência Concluída · Creditado na Conta Destino (HTTP ${httpStatus} · Contrato ${config.contrato}${evalStatus.estadoPagamento ? ` · ${evalStatus.estadoPagamento}` : ''}${officialE2E ? ` · E2E ${officialE2E}` : ''}).`
        : evalStatus.isRejectedInBB
          ? `Ocorrência/Rejeição informada pelo Banco do Brasil (HTTP ${httpStatus} · Contrato ${config.contrato}): ${evalStatus.rejectionReason}`
          : ok
            ? `${evalStatus.bbStateDetail || 'Processando Lote / Aguardando Liquidação Destino'} (HTTP ${httpStatus}${respondingUrl ? ` · ${respondingUrl}` : ''}).`
            : `Banco do Brasil retornou HTTP ${httpStatus} ao consultar o Lote ${rawReqId || rawIdentificador}.`,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errPayload = {
      error: err?.code || 'bb_pagamentos_query_error',
      message: err?.message || 'Erro de comunicação mTLS ao consultar status do lote no Banco do Brasil.',
      httpStatus: statusCode,
    };
    return {
      success: false,
      stage: 'query_batch',
      statusCode,
      httpStatus: statusCode,
      applicationId: BB_PAG_APPLICATION_ID,
      applicationName: BB_PAG_APPLICATION_NAME,
      operatorName: BB_PAG_OPERATOR_NAME,
      apiName: config.apiName,
      contrato: config.contrato,
      endpoint: [batchAttempt?.url, transferAttempt?.url].filter(Boolean).join('  |  ') || config.transferEndpoint,
      respondingUrl: null,
      respondingUrls: [],
      batchEndpoint: batchAttempt?.url || undefined,
      transferQueryEndpoint: transferAttempt?.url || undefined,
      queriedEndpoints,
      txid: cleanTxid || undefined,
      protocolo: rawReqId || undefined,
      identificadorPagamento: rawIdentificador || undefined,
      bbResponse: errPayload,
      raw: err?.message || '',
      message: errPayload.message,
    };
  }
}

module.exports = {
  BB_PAG_APPLICATION_ID,
  BB_PAG_APPLICATION_NAME,
  BB_PAG_OPERATOR_NAME,
  BB_PAG_DEFAULT_CONTRATO,
  BB_PAG_LINKED_API_NAME,
  BB_PAG_PROD_OAUTH_URL,
  BB_PAG_PROD_TRANSFER_ENDPOINT,
  normalizePagamentosContrato,
  resolvePagamentosOAuthScope,
  getPagamentosConfig,
  buildPagamentosForensicSnapshot,
  getPublicPagamentosStatus,
  inferPixKeyDescriptor,
  resolveClientOriginMetadata,
  buildPixBatchTransferPayload,
  sanitizeOAuthResponseForClient,
  requestPagamentosOAuthToken,
  executePagamentosPixBatchTransfer,
  queryPagamentosBatchStatus,
};
