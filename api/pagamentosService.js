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
const BB_PAG_DEFAULT_CONTRATO = '29076';
const BB_PAG_DEFAULT_COMPANY_CNPJ = '05368602000110';
const BB_PAG_OFFICIAL_SCOPE = 'pagamentos-lote.requisicao';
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

function getPagamentosConfig() {
  const clientId = cleanEnvString(process.env.BB_PAG_CLIENT_ID);
  const clientSecret = cleanEnvString(process.env.BB_PAG_CLIENT_SECRET);
  const gwAppKey = sanitizeGwAppKey(process.env.BB_PAG_GW_APP_KEY, true);

  const rawContrato = cleanEnvString(
    process.env.BB_PAG_CONTRATO ||
    process.env.BB_NUMERO_CONTRATO_PAGAMENTO ||
    BB_PAG_DEFAULT_CONTRATO
  ).replace(/\D/g, '');
  // Garante uso exclusivo do contrato oficial de 5 dígitos (29076) e ignora qualquer antigo número de cobrança
  const contrato = !rawContrato || /^3906\d{3}$/.test(rawContrato) ? BB_PAG_DEFAULT_CONTRATO : rawContrato;

  const rawAgency = cleanEnvString(process.env.BB_PAG_AGENCIA || '1640').replace(/\D/g, '') || '1640';
  const rawAgencyDv = cleanEnvString(process.env.BB_PAG_AGENCIA_DV || '3').slice(0, 2) || '3';
  const rawAccount = cleanEnvString(process.env.BB_PAG_CONTA || '92599').replace(/\D/g, '') || '92599';
  const rawAccountDv = cleanEnvString(process.env.BB_PAG_CONTA_DV || '').toUpperCase().replace(/[^0-9X]/g, '').slice(0, 1);

  const tipoPagamentoNum = parseInt(cleanEnvString(process.env.BB_PAG_TIPO_PAGAMENTO || '128'), 10);
  const tipoPagamento = Number.isFinite(tipoPagamentoNum) && tipoPagamentoNum > 0 ? tipoPagamentoNum : 128;

  const companyCnpj = cleanEnvString(process.env.COMPANY_CNPJ || BB_PAG_DEFAULT_COMPANY_CNPJ).replace(/\D/g, '') || BB_PAG_DEFAULT_COMPANY_CNPJ;
  const oauthUrl = resolvePagamentosOAuthUrl();
  const transferEndpoint = resolvePagamentosTransferEndpoint();
  const mtlsDiag = getMtlsDiagnostics ? getMtlsDiagnostics({ environment: 'production' }) : null;

  return {
    applicationId: BB_PAG_APPLICATION_ID,
    applicationName: BB_PAG_APPLICATION_NAME,
    apiName: 'API Pagamentos em Lote V1',
    scope: BB_PAG_OFFICIAL_SCOPE,
    contrato,
    numeroContratoPagamento: parseInt(contrato, 10) || 29076,
    companyCnpj,
    clientId,
    clientSecret,
    gwAppKey,
    hasClientId: Boolean(clientId),
    hasClientSecret: Boolean(clientSecret),
    hasGwAppKey: Boolean(gwAppKey),
    hasMtlsCert: Boolean(mtlsDiag?.hasMtlsCert || cleanEnvString(process.env.BB_MTLS_CERT)),
    hasMtlsKey: Boolean(mtlsDiag?.hasMtlsKey || cleanEnvString(process.env.BB_MTLS_KEY)),
    debitAccount: {
      agency: rawAgency,
      agencyDigit: rawAgencyDv,
      formattedAgency: rawAgencyDv ? `${rawAgency}-${rawAgencyDv}` : rawAgency,
      account: rawAccount,
      accountDigit: rawAccountDv,
      formattedAccount: rawAccountDv ? `${rawAccount}-${rawAccountDv}` : rawAccount,
      cnpj: companyCnpj,
    },
    tipoPagamento,
    oauthUrl,
    transferEndpoint,
    mtls: mtlsDiag,
  };
}

function getPublicPagamentosStatus() {
  const cfg = getPagamentosConfig();
  return {
    success: true,
    applicationId: cfg.applicationId,
    applicationName: cfg.applicationName,
    apiName: cfg.apiName,
    scope: cfg.scope,
    contrato: cfg.contrato,
    numeroContratoPagamento: cfg.numeroContratoPagamento,
    companyCnpj: cfg.companyCnpj,
    oauthUrl: cfg.oauthUrl,
    transferEndpoint: cfg.transferEndpoint,
    tipoPagamento: cfg.tipoPagamento,
    debitAccount: cfg.debitAccount,
    hasClientId: cfg.hasClientId,
    hasClientSecret: cfg.hasClientSecret,
    hasGwAppKey: cfg.hasGwAppKey,
    hasMtlsCert: cfg.hasMtlsCert,
    hasMtlsKey: cfg.hasMtlsKey,
    ready: Boolean(cfg.hasClientId && cfg.hasClientSecret && cfg.hasGwAppKey && cfg.hasMtlsCert && cfg.hasMtlsKey),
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
    return { valid: false, error: 'Chave Pix do favorecido é obrigatória para transferência via Pagamentos em Lote V1.' };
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

function buildPixBatchTransferPayload(params = {}, config = getPagamentosConfig()) {
  const numAmount = Number(Number(params.amount).toFixed(2));
  if (!Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000000) {
    return { valid: false, error: 'Valor da transferência Pix inválido (deve ser maior que R$ 0,00).' };
  }

  const keyInfo = inferPixKeyDescriptor(params.pixKey, params.pixKeyType);
  if (!keyInfo.valid) {
    return { valid: false, error: keyInfo.error };
  }

  const rawContratoDigits = String(config.contrato || BB_PAG_DEFAULT_CONTRATO).replace(/\D/g, '');
  const contratoStr = !rawContratoDigits || /^3906\d{3}$/.test(rawContratoDigits) ? BB_PAG_DEFAULT_CONTRATO : rawContratoDigits;
  const contratoInt = parseInt(contratoStr, 10) || 29076;
  const companyCnpj = String(config.companyCnpj || config.debitAccount?.cnpj || BB_PAG_DEFAULT_COMPANY_CNPJ).replace(/\D/g, '') || BB_PAG_DEFAULT_COMPANY_CNPJ;
  const agenciaInt = parseInt(String(config.debitAccount.agency || '1640').replace(/\D/g, ''), 10) || 1640;
  const contaInt = parseInt(String(config.debitAccount.account || '92599').replace(/\D/g, ''), 10) || 92599;

  const customDv = cleanEnvString(params.contaCorrenteDV || config.debitAccount.accountDigit || '')
    .toUpperCase()
    .replace(/[^0-9X]/g, '')
    .slice(0, 1);

  const rawNumReq = params.numeroRequisicao
    ? parseInt(String(params.numeroRequisicao).replace(/\D/g, ''), 10)
    : (1000000 + (Date.now() % 8999999));
  const numeroRequisicao = Number.isFinite(rawNumReq) && rawNumReq >= 1 && rawNumReq <= 9999999
    ? rawNumReq
    : (1000000 + (Math.floor(Math.random() * 8999999)));

  const txidRef = sanitizeTextForBB(params.txid || `GX${Date.now()}`, 35);
  const recipientSafe = sanitizeTextForBB(params.recipientName || 'Favorecido Global Exchange', 35);
  const descInstantaneo = sanitizeTextForBB(
    params.description || `Saque Global Exchange ${txidRef}`,
    140
  );

  const transferItem = {
    data: formatBBDataInt(new Date()),
    valor: numAmount,
    descricaoPagamento: sanitizeTextForBB(`Saque GX ${recipientSafe}`, 40),
    descricaoPagamentoInstantaneo: descInstantaneo,
    ...keyInfo.fields,
  };

  if (txidRef) {
    transferItem.codigoIdentificadorPagamento = txidRef.slice(0, 35);
  }

  const payload = {
    numeroRequisicao,
    numeroContratoPagamento: contratoInt,
    agenciaDebito: agenciaInt,
    contaCorrenteDebito: contaInt,
    ...(customDv ? { digitoVerificadorContaCorrente: customDv } : {}),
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
    companyCnpj,
    debitAccountSummary: {
      agency: String(agenciaInt),
      agencyDigit: config.debitAccount.agencyDigit || '3',
      formattedAgency: config.debitAccount.formattedAgency,
      account: String(contaInt),
      accountDigit: customDv || undefined,
      cnpj: companyCnpj,
    },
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

/**
 * Autenticação OAuth 2.0 exclusiva da aplicação GX PAGAMENTOS (ID: 300132)
 * Escopo oficial: pagamentos-lote.requisicao
 * Reutiliza mTLS (BB_MTLS_CERT e BB_MTLS_KEY)
 */
async function requestPagamentosOAuthToken() {
  const config = getPagamentosConfig();
  const { clientId, clientSecret, gwAppKey, oauthUrl, scope } = config;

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
      oauthUrl,
      scope,
      bbResponse: { error: 'missing_pagamentos_credentials', error_description: errMsg, missing },
      raw: errMsg,
      message: errMsg,
    };
  }

  const agent = createBBAgent({ useMtls: true, environment: 'production' });
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const formBody = `grant_type=client_credentials&scope=${encodeURIComponent(scope)}`;

  const parsedOAuth = new URL(oauthUrl);
  parsedOAuth.searchParams.set('gw-dev-app-key', gwAppKey);

  try {
    const bbRes = await executeHttpsJsonOrFormRequest({
      url: parsedOAuth.toString(),
      method: 'POST',
      agent,
      body: formBody,
      timeoutMs: 15000,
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
      success: ok,
      statusCode: bbRes.statusCode,
      httpStatus: bbRes.statusCode,
      access_token: ok ? String(bbRes.data.access_token) : '',
      token_type: bbRes.data?.token_type || 'Bearer',
      expires_in: bbRes.data?.expires_in ?? null,
      scope: bbRes.data?.scope || scope,
      oauthUrl,
      bbResponse: exactPayload,
      raw: bbRes.raw,
      message: ok
        ? `Token OAuth 2.0 GX PAGAMENTOS (App ${BB_PAG_APPLICATION_ID}) obtido com sucesso (HTTP ${bbRes.statusCode}).`
        : `Falha OAuth 2.0 GX PAGAMENTOS (HTTP ${bbRes.statusCode}).`,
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
      oauthUrl,
      scope,
      bbResponse: errPayload,
      raw: err?.message || '',
      message: errPayload.message,
    };
  }
}

/**
 * Dispara transferência Pix de saída via API Pagamentos em Lote V1 (GX PAGAMENTOS · App 300132)
 * POST https://api-ip.bb.com.br/pagamentos-lote/v1/lotes-transferencias-pix?gw-dev-app-key=...
 */
async function executePagamentosPixBatchTransfer(params = {}) {
  const config = getPagamentosConfig();
  const cleanTxid = String(params.txid || '').trim();

  // Verifica estado em gx-data.json (se existir) para evitar envio duplicado ou de ordem estornada
  let existingMov = null;
  if (cleanTxid) {
    const dataSnapshot = readGxData();
    existingMov = (dataSnapshot.movements || []).find((m) => m.txid === cleanTxid || m.id === cleanTxid) || null;
    if (existingMov) {
      if (existingMov.status === 'CONFIRMADO' || existingMov.bankStatus === 'LIQUIDADO_BANCO_DO_BRASIL') {
        return {
          success: false,
          statusCode: 409,
          httpStatus: 409,
          applicationId: BB_PAG_APPLICATION_ID,
          contrato: config.contrato,
          companyCnpj: config.companyCnpj,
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
          contrato: config.contrato,
          companyCnpj: config.companyCnpj,
          endpoint: config.transferEndpoint,
          bbResponse: { error: 'already_refunded', message: 'Saque já estornado para a custódia; transferência cancelada.' },
          message: 'Saque já estornado para a custódia; transferência cancelada.',
        };
      }
    }
  }

  const effectiveAmount = params.amount !== undefined ? Number(params.amount) : Number(existingMov?.value);
  const effectivePixKey = params.pixKey || existingMov?.pixKey;
  const effectivePixKeyType = params.pixKeyType || existingMov?.pixKeyType;
  const effectiveRecipientName = params.recipientName || existingMov?.clientName || existingMov?.clientEmail;
  const effectiveDescription = params.description || existingMov?.description;

  const built = buildPixBatchTransferPayload(
    {
      txid: cleanTxid || `GX${Date.now()}`,
      amount: effectiveAmount,
      pixKey: effectivePixKey,
      pixKeyType: effectivePixKeyType,
      recipientName: effectiveRecipientName,
      description: effectiveDescription,
      contaCorrenteDV: params.contaCorrenteDV,
      numeroRequisicao: params.numeroRequisicao,
    },
    config
  );

  if (!built.valid) {
    return {
      success: false,
      statusCode: 400,
      httpStatus: 400,
      applicationId: BB_PAG_APPLICATION_ID,
      contrato: config.contrato,
      companyCnpj: config.companyCnpj,
      endpoint: config.transferEndpoint,
      bbResponse: { error: 'invalid_transfer_payload', message: built.error },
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
      contrato: config.contrato,
      companyCnpj: config.companyCnpj,
      oauthUrl: oauthResult.oauthUrl,
      endpoint: config.transferEndpoint,
      scope: config.scope,
      debitAccount: built.debitAccountSummary,
      requestPayload: built.payload,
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
  const agent = createBBAgent({ useMtls: true, environment: 'production' });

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
              mov.note = `Liquidado via GX PAGAMENTOS (App ${BB_PAG_APPLICATION_ID} · Contrato ${built.contrato} · CNPJ ${built.companyCnpj} · Req ${protocolId} · HTTP ${httpStatus})`;
            } else {
              mov.errorDetail = `BB Pagamentos V1 HTTP ${httpStatus}`;
            }

            const ledgerEntry = data.ledger.find((l) => l.txid === cleanTxid);
            if (ledgerEntry && ok) {
              ledgerEntry.status = `Liquidado BB Pagamentos V1 (Req ${protocolId})`;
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
      contrato: built.contrato,
      numeroContratoPagamento: built.numeroContratoPagamento,
      companyCnpj: built.companyCnpj,
      oauthUrl: oauthResult.oauthUrl,
      endpoint: sanitizedDisplayUrl,
      debitAccount: built.debitAccountSummary,
      requestPayload: built.payload,
      txid: cleanTxid || undefined,
      protocolo: protocolId,
      endToEndId: officialE2E || undefined,
      bbResponse: exactBbJson,
      raw: bbRes.raw,
      message: ok
        ? `Transferência Pix enviada ao Banco do Brasil (App ${BB_PAG_APPLICATION_ID} · Contrato ${built.contrato} · CNPJ ${built.companyCnpj}) com HTTP ${httpStatus}.`
        : `Banco do Brasil retornou HTTP ${httpStatus} para a transferência Pix (App ${BB_PAG_APPLICATION_ID} · Contrato ${built.contrato}).`,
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
      contrato: built.contrato,
      numeroContratoPagamento: built.numeroContratoPagamento,
      companyCnpj: built.companyCnpj,
      oauthUrl: oauthResult.oauthUrl,
      endpoint: sanitizedDisplayUrl,
      debitAccount: built.debitAccountSummary,
      requestPayload: built.payload,
      txid: cleanTxid || undefined,
      bbResponse: errPayload,
      raw: err?.message || '',
      message: errPayload.message,
    };
  }
}

module.exports = {
  BB_PAG_APPLICATION_ID,
  BB_PAG_APPLICATION_NAME,
  BB_PAG_DEFAULT_CONTRATO,
  BB_PAG_DEFAULT_COMPANY_CNPJ,
  BB_PAG_OFFICIAL_SCOPE,
  BB_PAG_PROD_OAUTH_URL,
  BB_PAG_PROD_TRANSFER_ENDPOINT,
  getPagamentosConfig,
  getPublicPagamentosStatus,
  inferPixKeyDescriptor,
  buildPixBatchTransferPayload,
  sanitizeOAuthResponseForClient,
  requestPagamentosOAuthToken,
  executePagamentosPixBatchTransfer,
};
