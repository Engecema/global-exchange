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
const BB_PAG_DEFAULT_CONTRATO = '29067';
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
  if (!digits || ['99069', '29076', '300132', '306878'].includes(digits) || /^3906\d{3}$/.test(digits)) {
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

  // Contrato oficial exclusivo da Global Exchange · GX PAGAMENTOS (App 300132): 29067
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
    numeroContratoPagamento: parseInt(contrato, 10) || 29067,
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
      error: `Parâmetros técnicos da conta de liquidação Global Exchange ausentes ou inválidos no Render: ${missingDebitParams.join(', ')}. Configure BB_PAG_CONTRATO=29067, BB_PAG_AGENCIA, BB_PAG_CONTA e BB_PAG_CONTA_DV antes de disparar o lote Pix.`,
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
  const contratoInt = parseInt(contratoStr, 10) || 29067;

  const rawNumReq = params.numeroRequisicao
    ? parseInt(String(params.numeroRequisicao).replace(/\D/g, ''), 10)
    : (1000000 + (Date.now() % 8999999));
  const numeroRequisicao = Number.isFinite(rawNumReq) && rawNumReq >= 1 && rawNumReq <= 9999999
    ? rawNumReq
    : (1000000 + (Math.floor(Math.random() * 8999999)));

  const originMeta = params.originMeta || resolveClientOriginMetadata(params);
  const txidRef = sanitizeTextForBB(params.txid || `GX${Date.now()}`, 35);
  const recipientSafe = sanitizeTextForBB(originMeta.clientName || 'Cliente Global Exchange', 35);
  const destinoEscolhido = `Chave Pix ${keyInfo.keyType}: ${keyInfo.normalizedKey}`;
  const directWithdrawalDescription = `Saque Direto Conta Global Exchange (${originMeta.accountType} - ${originMeta.holderLabel}) -> Destino escolhido pelo cliente (${destinoEscolhido})`;
  const descInstantaneo = sanitizeTextForBB(directWithdrawalDescription, 140);

  const transferItem = {
    data: formatBBDataInt(new Date()),
    valor: numAmount,
    descricaoPagamento: sanitizeTextForBB(`Saque GX ${originMeta.accountType} ${recipientSafe}`, 40),
    descricaoPagamentoInstantaneo: descInstantaneo,
    ...keyInfo.fields,
  };

  if (txidRef) {
    transferItem.codigoIdentificadorPagamento = txidRef.slice(0, 35);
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

/**
 * Dispara transferência Pix de saída via API Pagamento em Lote (v1) (Global Exchange · GX PAGAMENTOS · App 300132 · Contrato 29067)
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
      if (existingMov.status === 'CONFIRMADO' || existingMov.bankStatus === 'LIQUIDADO_BANCO_DO_BRASIL') {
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
      bbRes.data?.listaTransferencias?.[0]?.identificadorPagamento ||
      built.numeroRequisicao
    );

    const officialE2E = String(
      bbRes.data?.endToEndId ||
      bbRes.data?.e2eId ||
      bbRes.data?.listaTransferencias?.[0]?.endToEndId ||
      ''
    );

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
            mov.updatedAt = new Date().toISOString();

            if (ok) {
              mov.status = 'CONFIRMADO';
              mov.bankStatus = 'LIQUIDADO_BANCO_DO_BRASIL';
              if (officialE2E) mov.endToEndId = officialE2E;
              mov.settledAt = new Date().toISOString();
              mov.errorDetail = undefined;
              mov.note = `Liquidado via Global Exchange · GX PAGAMENTOS (App ${BB_PAG_APPLICATION_ID} · Contrato ${built.contrato} · Req ${protocolId} · HTTP ${httpStatus}) | Origem: ${built.origemConta} -> Destino: ${built.destinoEscolhido} (Liquidação direta sem trânsito por conta escrow)`;
            } else {
              mov.errorDetail = `BB Pagamentos V1 HTTP ${httpStatus}`;
            }

            const ledgerEntry = data.ledger.find((l) => l.txid === cleanTxid);
            if (ledgerEntry && ok) {
              ledgerEntry.status = `Liquidado Global Exchange · BB Pagamentos V1 (Contrato ${built.contrato} · Req ${protocolId})`;
            }

            writeGxDataAtomic(data);
          }
        } catch (persistErr) {
          console.error('[GX Pagamentos V1] Erro ao persistir resposta BB:', persistErr?.message);
        }
      });
    }

    return {
      success: ok,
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
      endToEndId: officialE2E || undefined,
      origemConta: built.origemConta,
      destinoEscolhido: built.destinoEscolhido,
      directWithdrawalDescription: built.directWithdrawalDescription,
      liquidationMode: 'SAQUE_DIRETO_SEM_ESCROW',
      bbResponse: exactBbJson,
      raw: bbRes.raw,
      message: ok
        ? `Transferência Pix enviada ao Banco do Brasil (Global Exchange · App ${BB_PAG_APPLICATION_ID} · Contrato ${built.contrato}) com HTTP ${httpStatus}.`
        : `Banco do Brasil retornou HTTP ${httpStatus} para a transferência Pix (Global Exchange · App ${BB_PAG_APPLICATION_ID} · Contrato ${built.contrato}).`,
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

/**
 * Consulta o status de uma solicitação/lote na API Pagamentos em Lote (v1) (Global Exchange · GX PAGAMENTOS · App 300132 · Contrato 29067)
 * GET https://api-ip.bb.com.br/pagamentos-lote/v1/lotes-transferencias-pix/{numeroRequisicao}/solicitacao?gw-dev-app-key=...
 */
async function queryPagamentosBatchStatus(params = {}) {
  const config = getPagamentosConfig();
  const cleanTxid = String(params.txid || '').trim();

  let existingMov = null;
  if (cleanTxid) {
    const dataSnapshot = readGxData();
    existingMov = (dataSnapshot.movements || []).find((m) => m.txid === cleanTxid || m.id === cleanTxid) || null;
  }

  const rawReqId = String(params.numeroRequisicao || existingMov?.bbPagamentosProtocol || '').replace(/\D/g, '');
  if (!rawReqId) {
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
        message: 'Esta ordem ainda não possui Número de Requisição/Lote gerado no Banco do Brasil. Envie o lote primeiro para consultar o status no BB.',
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
      protocolo: rawReqId,
      bbResponse: oauthResult.bbResponse,
      raw: oauthResult.raw,
      message: oauthResult.message,
    };
  }

  const baseTransferUrl = new URL(config.transferEndpoint);
  const queryPath = `${baseTransferUrl.pathname.replace(/\/+$/, '')}/${encodeURIComponent(rawReqId)}/solicitacao`;
  const queryUrl = new URL(`https://${baseTransferUrl.hostname}${queryPath}`);
  queryUrl.searchParams.set('gw-dev-app-key', config.gwAppKey);

  const sanitizedDisplayUrl = `https://${baseTransferUrl.hostname}${queryPath}`;
  const agent = createBBAgent({
    useMtls: !config.isHomolog,
    environment: config.isHomolog ? 'homologation' : 'production',
  });

  try {
    const bbRes = await executeHttpsJsonOrFormRequest({
      url: queryUrl.toString(),
      method: 'GET',
      agent,
      timeoutMs: 15000,
      headers: {
        Authorization: `Bearer ${oauthResult.access_token}`,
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

    const estadoRequisicao = bbRes.data?.estadoRequisicao ?? bbRes.data?.codigoEstadoRequisicao;
    const firstTransfer = Array.isArray(bbRes.data?.listaTransferencias) ? bbRes.data.listaTransferencias[0] : null;
    const estadoPagamento = String(firstTransfer?.estadoPagamento || bbRes.data?.textoEstado || '').toUpperCase();
    const officialE2E = String(
      firstTransfer?.endToEndId ||
      bbRes.data?.endToEndId ||
      bbRes.data?.e2eId ||
      ''
    );

    const isSettledInBB = ok && (
      Number(estadoRequisicao) === 6 ||
      Number(estadoRequisicao) === 9 ||
      estadoPagamento.includes('PAGO') ||
      estadoPagamento.includes('EFETIVAD') ||
      estadoPagamento.includes('LIQUIDAD')
    );

    if (cleanTxid) {
      await withGxDataLock(async () => {
        try {
          const data = readGxData();
          if (!Array.isArray(data.movements)) data.movements = [];
          const mov = data.movements.find((m) => m.txid === cleanTxid || m.id === cleanTxid);
          if (mov) {
            mov.bbPagamentosHttpStatus = httpStatus;
            mov.bbPagamentosResponse = exactBbJson;
            mov.bbPagamentosContrato = config.contrato;
            mov.bbPagamentosProtocol = rawReqId;
            mov.updatedAt = new Date().toISOString();
            if (officialE2E) mov.endToEndId = officialE2E;
            if (isSettledInBB) {
              mov.status = 'CONFIRMADO';
              mov.bankStatus = 'LIQUIDADO_BANCO_DO_BRASIL';
              mov.settledAt = mov.settledAt || new Date().toISOString();
              mov.errorDetail = undefined;
              mov.note = `Liquidado e confirmado via consulta Lote V1 (Global Exchange · App ${BB_PAG_APPLICATION_ID} · Contrato ${config.contrato} · Req ${rawReqId} · HTTP ${httpStatus}) | Liquidação direta sem trânsito por conta escrow`;
            }
            writeGxDataAtomic(data);
          }
        } catch (persistErr) {
          console.error('[GX Pagamentos V1] Erro ao persistir consulta de lote:', persistErr?.message);
        }
      });
    }

    return {
      success: ok,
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
      endpoint: sanitizedDisplayUrl,
      txid: cleanTxid || undefined,
      protocolo: rawReqId,
      estadoRequisicao,
      isSettledInBB,
      endToEndId: officialE2E || undefined,
      bbResponse: exactBbJson,
      raw: bbRes.raw,
      message: ok
        ? `Consulta do Lote ${rawReqId} concluída no Banco do Brasil (HTTP ${httpStatus}${estadoPagamento ? ` · ${estadoPagamento}` : ''}).`
        : `Banco do Brasil retornou HTTP ${httpStatus} ao consultar o Lote ${rawReqId}.`,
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
      endpoint: sanitizedDisplayUrl,
      txid: cleanTxid || undefined,
      protocolo: rawReqId,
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
