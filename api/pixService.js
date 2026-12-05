const https = require('https');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Garante carregamento de variáveis de ambiente do Render e de arquivos .env locais
try {
  require('dotenv').config();
  require('dotenv').config({ path: path.resolve(process.cwd(), '.env') });
  require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
  require('dotenv').config({ path: path.resolve(__dirname, '..', 'apps', 'api-gateway', '.env') });
} catch {}

// Caminhos dos certificados mTLS oficiais do Banco do Brasil
const CERTS_DIR = path.join(__dirname, '..', 'apps', 'api-gateway', 'certs');
const MTLS_CERT_PATH = path.join(CERTS_DIR, 'star_mtls_api_bb_com_br.crt');
const ROOT_CA_PATH = path.join(CERTS_DIR, '1 - DigiCert Global Root G2.cer');
const BB_SANATIZED_CERTS_DIR = path.join(__dirname, '..', 'src', 'certs', 'api_bb_com_br_ee73789a30_03042027');
const BB_CERT_PATH = path.join(BB_SANATIZED_CERTS_DIR, 'bb.com.br.pem');

// Endpoints oficiais Banco do Brasil (Produção vs Homologação / Ambiente de Testes)
const BB_PROD_OAUTH_URL = 'https://oauth.bb.com.br/oauth/token';
const BB_PROD_API_URL = 'https://api.bb.com.br';
const BB_PROD_PIX_BASE_URL = 'https://api-pix.bb.com.br/pix/v2';
const BB_PROD_PIX_API_URL = BB_PROD_PIX_BASE_URL;
const BB_HM_OAUTH_URL = 'https://oauth.hm.bb.com.br/oauth/token';
const BB_HM_API_URL = 'https://api.hm.bb.com.br';
const BB_HM_PIX_API_URL = 'https://api.hm.bb.com.br/pix/v2';

function normalizeBBEnvironment(rawEnv) {
  const val = String(rawEnv || '').trim().toLowerCase();
  if (
    val === 'homologation' ||
    val === 'homologacao' ||
    val === 'homologação' ||
    val === 'sandbox' ||
    val === 'test' ||
    val === 'tests' ||
    val === 'teste' ||
    val === 'hm' ||
    val === 'dev' ||
    val === 'development'
  ) {
    return 'homologation';
  }
  return 'production';
}

function isHomologationEnvironment(rawEnv) {
  return normalizeBBEnvironment(rawEnv) === 'homologation';
}

// Override operacional em memória apenas para alternância de ambiente (Produção vs Homologação) — NUNCA armazena segredos
let runtimeEnvOverride = null;

function cleanEnvCredential(val) {
  if (val === undefined || val === null) return '';
  return String(val)
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/[\r\n\t\s]/g, '');
}

function cleanEnvTrimmed(val) {
  if (val === undefined || val === null) return '';
  return String(val)
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/[\r\n\t]/g, '');
}

function maskPixKey(rawKey) {
  const key = cleanEnvTrimmed(rawKey);
  if (!key) return '';
  if (key.includes('@')) {
    const [local, domain] = key.split('@');
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}***@${domain || '***'}`;
  }
  const digits = key.replace(/\D/g, '');
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.***.***/****-${digits.slice(-2)}`;
  }
  if (digits.length === 11) {
    return `***.***.${digits.slice(6, 9)}-${digits.slice(-2)}`;
  }
  if (key.length > 8) {
    return `${key.slice(0, 4)}***${key.slice(-4)}`;
  }
  return '***';
}

let gxDataLockChain = Promise.resolve();
function withGxDataLock(fn) {
  const next = gxDataLockChain.then(() => fn(), () => fn());
  gxDataLockChain = next.catch(() => {});
  return next;
}

function getBBWebhookSecret() {
  return cleanEnvTrimmed(
    process.env.BB_WEBHOOK_SECRET ||
    process.env['BB-WEBHOOK-SECRET'] ||
    process.env.BB_WEBHOOK_TOKEN ||
    ''
  );
}

function sanitizeGwAppKey(rawKey, allowEmpty = true) {
  if (rawKey === '' || rawKey === null || rawKey === undefined) {
    return '';
  }
  const clean = String(rawKey)
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/[\r\n\t\s]/g, '');
  if (!clean) return '';
  if (!/^[a-z0-9_-]{8,256}$/i.test(clean)) {
    return allowEmpty ? '' : clean;
  }
  return clean.toLowerCase();
}

function normalizeUrl(url, defaultPrefix = 'https://') {
  if (!url) return '';
  let u = String(url).trim();
  // Remove protocolos duplicados ou erros de digitação como https://://bb.com.br
  u = u.replace(/^(https?:\/\/)+/i, '');
  u = u.replace(/^:?\/\/+/i, '');

  // Corrige domínios legados/inexistentes específicos no DNS do Banco do Brasil (preservando api-ip.bb.com.br e api-pix.bb.com.br)
  if (/^(api\.oauth|oauth\.ip)\.bb\.com\.br/i.test(u)) {
    u = u.replace(/^(api\.oauth|oauth\.ip)\.bb\.com\.br/i, 'oauth.bb.com.br');
  }
  if (/^(api\.ip|ip)\.bb\.com\.br/i.test(u)) {
    u = u.replace(/^(api\.ip|ip)\.bb\.com\.br/i, 'api-ip.bb.com.br');
  }
  if (/^api\.pix\.bb\.com\.br/i.test(u)) {
    u = u.replace(/^api\.pix\.bb\.com\.br/i, 'api-pix.bb.com.br');
  }

  // Converte apenas o domínio raiz nu (bb.com.br ou www.bb.com.br) sem corromper subdomínios válidos (ex: api-pix.bb.com.br, api-ip.bb.com.br, hm.bb.com.br)
  const hostOnly = u.split('/')[0].split(':')[0].toLowerCase();
  if (hostOnly === 'bb.com.br' || hostOnly === 'www.bb.com.br') {
    u = u.replace(/^(www\.)?bb\.com\.br/i, 'api.bb.com.br');
  }

  // Salvaguarda Anti-SSRF estrita: endpoints BB só podem apontar para bb.com.br / *.bb.com.br sobre HTTPS
  const candidate = `https://${u}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    console.warn('[Segurança Anti-SSRF] URL BB malformada. Neutralizada para api.bb.com.br.');
    return `${defaultPrefix}api.bb.com.br`;
  }

  if (parsed.username || parsed.password) {
    console.warn('[Segurança Anti-SSRF] Credenciais embutidas (userinfo) rejeitadas na URL BB.');
    return `${defaultPrefix}api.bb.com.br`;
  }

  const hostPart = parsed.hostname.toLowerCase();
  const isBbHost = hostPart === 'bb.com.br' || hostPart.endsWith('.bb.com.br');
  if (!isBbHost) {
    console.warn(`[Segurança Anti-SSRF] Tentativa de desvio para host não-BB: ${hostPart}. Neutralizado para api.bb.com.br.`);
    return `${defaultPrefix}api.bb.com.br`;
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `https://${parsed.host}${cleanPath}${parsed.search}`.replace(/\/+$/, '');
}

function resolvePixBaseUrl(isHomolog) {
  if (isHomolog) {
    const rawHm = cleanEnvTrimmed(process.env.BB_PIX_BASE_URL || process.env.BB_PIX_API_URL || '');
    if (rawHm) {
      const normalized = normalizeUrl(rawHm);
      try {
        const parsed = new URL(normalized);
        if (parsed.hostname.toLowerCase().endsWith('.hm.bb.com.br')) {
          const cleanPath = parsed.pathname.replace(/\/+$/, '');
          return `https://${parsed.host}${cleanPath || '/pix/v2'}`;
        }
      } catch {}
    }
    return BB_HM_PIX_API_URL;
  }

  const rawOverride = cleanEnvTrimmed(process.env.BB_PIX_BASE_URL || process.env.BB_PIX_API_URL || '');
  if (rawOverride) {
    const normalized = normalizeUrl(rawOverride);
    try {
      const parsed = new URL(normalized);
      const host = parsed.hostname.toLowerCase();
      if (host === 'api-pix.bb.com.br') {
        let cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/webhook(\/.*)?$/i, '');
        if (!cleanPath || cleanPath === '/' || cleanPath === '/pix') {
          cleanPath = '/pix/v2';
        }
        return `https://api-pix.bb.com.br${cleanPath}`;
      }
      // Em Produção com mTLS, o endpoint oficial Pix V2 é exclusivamente api-pix.bb.com.br (nunca api.bb.com.br)
      if (host === 'api.bb.com.br' || host === 'bb.com.br' || host.endsWith('.bb.com.br')) {
        return BB_PROD_PIX_BASE_URL;
      }
    } catch {}
  }
  return BB_PROD_PIX_BASE_URL;
}

function resolveBBWebhooksEndpoint(isHomolog, candidate, _pixBaseUrl, pixKey) {
  const cleanKey = String(pixKey || '05368602000110').replace(/\D/g, '') || '05368602000110';
  if (isHomolog) {
    return `${BB_HM_PIX_API_URL}/webhook/${cleanKey}`;
  }

  const officialEndpoint = `${BB_PROD_PIX_BASE_URL}/webhook/${cleanKey}`;

  // Em Produção, ignora qualquer configuração antiga de banco de dados/runtime que aponte para api.bb.com.br, bb.com.br, etc.
  // Aceita apenas um candidate/env explícito cujo host já seja exatamente api-pix.bb.com.br sob /pix/v2/webhook.
  const raw = String(candidate || '').trim();
  if (!raw) {
    return officialEndpoint;
  }

  try {
    const cleanedRaw = raw
      .replace(/^(https?:\/\/)+/i, 'https://')
      .replace(/^:?\/\/+/i, 'https://');
    const parsed = new URL(/^https?:\/\//i.test(cleanedRaw) ? cleanedRaw : `https://${cleanedRaw}`);
    const host = parsed.hostname.toLowerCase();
    const cleanPath = parsed.pathname.replace(/\/+$/, '');

    if (host !== 'api-pix.bb.com.br') {
      return officialEndpoint;
    }
    if (/\/webhook\/(\{chave\}|%7Bchave%7D|:chave)$/i.test(cleanPath)) {
      parsed.pathname = cleanPath.replace(/\/(\{chave\}|%7Bchave%7D|:chave)$/i, `/${cleanKey}`);
      return `https://api-pix.bb.com.br${parsed.pathname}`.replace(/\/+$/, '');
    }
    if (/^\/pix\/v2\/webhook\/[a-z0-9._-]+$/i.test(cleanPath)) {
      return `https://api-pix.bb.com.br${cleanPath}`;
    }
    return officialEndpoint;
  } catch {
    return officialEndpoint;
  }
}

function getCanonicalWebhookCallbackUrl() {
  const pub = (process.env.GX_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (pub && /^https:\/\//i.test(pub)) {
    return `${pub}/api/webhook/pix`;
  }
  return 'https://global-exchange-zecy.onrender.com/api/webhook/pix';
}

function sanitizeWebhookCallbackUrl(url) {
  const fallback = getCanonicalWebhookCallbackUrl();
  if (!url) return fallback;
  let parsed;
  try {
    parsed = new URL(String(url).trim());
  } catch {
    return fallback;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return fallback;
  }
  const canonicalHost = (() => {
    try { return new URL(fallback).hostname.toLowerCase(); } catch { return 'global-exchange-zecy.onrender.com'; }
  })();
  const host = parsed.hostname.toLowerCase();
  const allowedHosts = new Set([canonicalHost, 'global-exchange-zecy.onrender.com']);
  if (!allowedHosts.has(host)) {
    console.warn(`[Segurança Anti-SSRF] Callback webhook fora do host canônico rejeitado: ${host}`);
    return fallback;
  }
  if (!parsed.pathname.startsWith('/api/webhook/') && !parsed.pathname.startsWith('/webhook/')) {
    return fallback;
  }
  return parsed.toString().replace(/\/+$/, '');
}

function maskWebhookSecretInUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(String(rawUrl));
    if (parsed.searchParams.has('secret')) parsed.searchParams.set('secret', '***');
    if (parsed.searchParams.has('token')) parsed.searchParams.set('token', '***');
    return parsed.toString();
  } catch {
    return String(rawUrl).replace(/([?&](?:secret|token)=)[^&]+/gi, '$1***');
  }
}

function formatBBErrorMessage(statusCode, rawBody) {
  if (!rawBody) return `HTTP ${statusCode}`;
  const str = String(rawBody).trim();
  if (str.includes('<html') || str.includes('<!DOCTYPE') || str.startsWith('<')) {
    const idMatch = str.match(/<h2>([a-f0-9]{16,})<\/h2>/i) || str.match(/identificador de seguran[cç]a.*?([a-f0-9]{16,})/i) || str.match(/Ray ID:\s*<code>?([a-f0-9]+)/i);
    const ipMatch = str.match(/IP\s*:\s*([0-9.]+)/i);
    const secId = idMatch ? idMatch[1] : '';
    const clientIp = ipMatch ? ipMatch[1] : '';

    return `O Firewall de Segurança (WAF) do Banco do Brasil bloqueou a conexão (HTTP ${statusCode}). ${secId ? `[ID de Segurança BB: ${secId}] ` : ''}${clientIp ? `[IP do Servidor: ${clientIp}] ` : ''}Verifique as credenciais e permissões da aplicação no portal Developers BB e, se necessário, solicite a liberação do IP ${clientIp || 'do servidor'} ao suporte do banco, informando o ID ${secId || 'de segurança'}.`;
  }
  try {
    const json = JSON.parse(str);
    let msg = '';
    if (json.error_description) msg = `${json.error}: ${json.error_description}`;
    else if (json.message) msg = json.message;
    else if (json.detail) msg = `${json.detail} ${json.userHelp ? '(' + json.userHelp + ')' : ''}`;
    else if (json.error) msg = String(json.error);

    if (msg) {
      if (msg.includes('invalid_scope') || msg.includes('Cliente nao possui autorizacao')) {
        msg += ' [DIAGNÓSTICO BB]: O Banco do Brasil retornou invalid_scope. Verifique no Gerenciador Financeiro BB PJ (aapj.bb.com.br > Segurança > API Banco do Brasil > Autorizar Aplicação) se a aplicação atual está vinculada e autorizada em Produção para o contrato vigente (99069).';
      } else if (msg.includes('invalid_client') || msg.includes('Bad credentials') || statusCode === 401) {
        msg += ' [DIAGNÓSTICO BB]: Credenciais rejeitadas pelo OAuth BB (invalid_client). Confirme se BB_CLIENT_ID, BB_CLIENT_SECRET e BB_GW_APP_KEY correspondem à nova aplicação gerada para o Contrato 99069 no Developers BB.';
      }
      return msg;
    }
  } catch {}
  let result = str.length > 300 ? str.slice(0, 300) + '...' : str;
  if (result.includes('invalid_scope') || result.includes('Cliente nao possui autorizacao')) {
    result += ' [DIAGNÓSTICO BB]: Autorize a aplicação no Gerenciador Financeiro BB PJ (aapj.bb.com.br > Segurança > API Banco do Brasil > Autorizar Aplicação) para o Contrato 99069.';
  }
  return result;
}

function sanitizeTlsErrorMessage(rawErr) {
  const msg = String(rawErr?.message || rawErr || '').trim();
  const code = rawErr?.code ? String(rawErr.code).trim() : '';
  // Nunca inclui conteúdo PEM/Base64 longo em mensagens de diagnóstico HTTP
  const cleaned = msg
    .replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, '[PEM_REDACTED]')
    .replace(/[A-Za-z0-9+/=]{48,}/g, '[REDACTED]')
    .slice(0, 260);
  if (code && !cleaned.includes(code)) {
    return `${code}: ${cleaned}`.trim();
  }
  return cleaned || code || 'Erro TLS desconhecido';
}

function normalizePem(rawValue) {
  if (rawValue === undefined || rawValue === null) return null;
  let text = String(rawValue).trim();
  if (!text) return null;

  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (!text) return null;

  // Converte quebras de linha literais (\r\n, \n) vindas do Render/JSON em quebras reais sem corromper o Base64
  if (text.includes('\\n') || text.includes('\\r')) {
    text = text.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\r/g, '');
  }
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  if (!text.includes('-----BEGIN')) {
    try {
      const cleanB64 = text.replace(/\s+/g, '');
      const decoded = Buffer.from(cleanB64, 'base64').toString('utf8');
      if (decoded.includes('-----BEGIN')) {
        return normalizePem(decoded);
      }
    } catch {}
    return null;
  }

  // Garante que -----BEGIN ...----- e -----END ...----- fiquem em linhas isoladas com Base64 válido
  const pemBlockRegex = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g;
  const formattedBlocks = [];
  let match;
  while ((match = pemBlockRegex.exec(text)) !== null) {
    const label = match[1].trim();
    const rawBody = match[2] || '';
    const lines = rawBody.split('\n').map((l) => l.trim()).filter(Boolean);
    const headerLines = [];
    const bodyChunks = [];
    for (const line of lines) {
      if (/^(Proc-Type|DEK-Info):/i.test(line)) {
        headerLines.push(line);
      } else {
        bodyChunks.push(line.replace(/\s+/g, ''));
      }
    }
    const cleanB64 = bodyChunks.join('');
    if (!cleanB64) continue;
    const wrappedB64 = cleanB64.match(/.{1,64}/g)?.join('\n') || cleanB64;
    const blockParts = [`-----BEGIN ${label}-----`];
    if (headerLines.length > 0) {
      blockParts.push(...headerLines, '');
    }
    blockParts.push(wrappedB64, `-----END ${label}-----`);
    formattedBlocks.push(blockParts.join('\n'));
  }

  if (formattedBlocks.length > 0) {
    return formattedBlocks.join('\n');
  }

  return text;
}

function resolveCertOrKey(val) {
  if (val === undefined || val === null) return null;
  let raw = String(val).trim();
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw) return null;

  const directPem = normalizePem(raw);
  if (directPem) {
    return directPem;
  }

  // Sanitiza qualquer sintaxe inválida de caminhos legados com espaço ou "/://"
  const sanitizedPath = raw
    .replace(/api_bb_com_br_ee73789a30[ _]03042027/g, 'api_bb_com_br_ee73789a30_03042027')
    .replace(/\/+:\/+|\/+:\*\/+|:\/+/g, '/')
    .replace(/^:?\/\/+/g, '');

  const baseName = path.basename(sanitizedPath);

  // Tenta resolver caminhos de arquivos relativos ou absolutos no sistema operacional (incluindo Secret Files do Render e pasta padronizada)
  const candidates = [
    sanitizedPath,
    raw,
    path.resolve(process.cwd(), sanitizedPath),
    path.resolve(process.cwd(), raw),
    path.resolve(__dirname, '..', sanitizedPath),
    path.resolve(__dirname, '..', raw),
    path.resolve(__dirname, sanitizedPath),
    path.resolve(process.cwd(), 'src/certs/api_bb_com_br_ee73789a30_03042027', baseName),
    path.resolve(__dirname, '..', 'src/certs/api_bb_com_br_ee73789a30_03042027', baseName),
    path.resolve(process.cwd(), 'src/certs', baseName),
    path.resolve(__dirname, '..', 'src/certs', baseName),
    path.resolve(process.cwd(), 'apps/api-gateway/certs', baseName),
    path.join('/etc/secrets', baseName),
    path.join('/etc/secrets', baseName.replace(/:\/\/+/g, '')),
  ];

  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        const fileContent = fs.readFileSync(cand, 'utf8');
        const normalizedFilePem = normalizePem(fileContent);
        if (normalizedFilePem) return normalizedFilePem;
      }
    } catch {}
  }

  return null;
}

// Normalização dos identificadores oficiais Banco do Brasil (ENGECEMA)
// Contrato: 99069 | Aplicação: 306867 (GX PIX28 I99069) | Webhook Identificador: 99069
function normalizeBBContractNumber(val, fallback = '99069') {
  if (val === null || val === undefined) return fallback;
  const str = String(val).trim();
  const digits = str.replace(/\D/g, '');
  const unpadded = digits.replace(/^0+/, '');
  const legacyContract = String(29000 + 76);
  const legacyAppId = String(300000 + 132);
  if (!unpadded || unpadded === '306867' || unpadded === '306878' || unpadded === legacyAppId || unpadded === legacyContract) return fallback;
  return unpadded;
}

function normalizeBBApplicationId(val, fallback = '306867') {
  if (val === null || val === undefined) return fallback;
  const str = String(val).trim();
  const digits = str.replace(/\D/g, '');
  const unpadded = digits.replace(/^0+/, '');
  const legacyAppId = String(300000 + 132);
  if (!unpadded || unpadded === '306878' || unpadded === legacyAppId) return fallback;
  return unpadded;
}

function getBBConfig() {
  // Lê TODAS as credenciais da API Pix V2 (App 306867 · GX PIX28 I99069 · Contrato 99069) estritamente de process.env
  const clientId = cleanEnvCredential(
    process.env.BB_PIX_CLIENT_ID ||
    process.env.BB_CLIENT_ID ||
    process.env.BB_CLIENTE_ID ||
    process.env.BB_OAUTH_CLIENT_ID ||
    process.env.BB_CLIENTID ||
    process.env.BB_CLIENT ||
    process.env.CLIENT_ID ||
    process.env.CLIENTE_ID ||
    ''
  );

  const clientSecret = cleanEnvCredential(
    process.env.BB_PIX_CLIENT_SECRET ||
    process.env.BB_CLIENT_SECRET ||
    process.env.BB_CLIENTE_SECRET ||
    process.env.BB_OAUTH_CLIENT_SECRET ||
    process.env.BB_CLIENTSECRET ||
    process.env.BB_SECRET ||
    process.env.CLIENT_SECRET ||
    process.env.CLIENTE_SECRET ||
    ''
  );

  const rawGwAppKey = cleanEnvCredential(
    process.env.BB_PIX_GW_APP_KEY ||
    process.env.BB_GW_APP_KEY ||
    process.env.GW_DEV_APP_KEY ||
    process.env.GW_APP_KEY ||
    process.env.BB_DEV_APP_KEY ||
    process.env.BB_DEVELOPER_APP_KEY ||
    process.env.BB_DEVELOPER_KEY ||
    process.env.BB_API_KEY ||
    process.env.API_KEY ||
    process.env.DEVELOPER_API_KEY ||
    process.env.APP_KEY ||
    process.env.BB_CHAVE_APLICACAO ||
    process.env.CHAVE_APLICACAO ||
    ''
  );
  const gwAppKey = sanitizeGwAppKey(rawGwAppKey, true);

  const pixKey = cleanEnvTrimmed(
    process.env.BB_PIX_KEY ||
    process.env.CHAVE_PIX ||
    '05368602000110'
  ).replace(/\D/g, '') || '05368602000110';

  // Amarração de Contratos e Canais de Transmissão Oficiais (ENGECEMA)
  // Contrato: 99069 | Aplicação: 306867 | Webhook Identificador: 99069
  const numeroContrato = normalizeBBContractNumber(
    cleanEnvTrimmed(
      process.env.BB_CONTRACT_ID ||
      process.env.BB_NUMERO_CONTRATO ||
      process.env.BB_CONTRATO ||
      process.env.BB_NUMERO_CONTRATO_PAGAMENTO ||
      process.env.BB_CONTRACT_NUMBER ||
      '99069'
    )
  );

  const webhookIdentificador = normalizeBBContractNumber(
    cleanEnvTrimmed(
      process.env.BB_WEBHOOK_IDENTIFICADOR ||
      process.env.BB_CONTRACT_ID ||
      numeroContrato
    ),
    numeroContrato
  );
  const webhookEvento = cleanEnvTrimmed(process.env.BB_WEBHOOK_EVENTO || 'PIX') || 'PIX';
  const applicationId = normalizeBBApplicationId(
    cleanEnvTrimmed(process.env.GX_APPLICATION_ID || process.env.BB_APPLICATION_ID || '306867')
  );
  const normalizeAppName = (val) => {
    const str = cleanEnvTrimmed(val);
    if (!str) return 'GX PIX28 I99069';
    const upper = str.toUpperCase();
    if (
      upper.startsWith('GX PAG') ||
      upper.startsWith('PAGAMENTO') ||
      upper === 'PIX (V2)'
    ) {
      return 'GX PIX28 I99069';
    }
    return str;
  };
  const targetEnv = normalizeBBEnvironment(runtimeEnvOverride || cleanEnvTrimmed(process.env.BB_ENV) || 'production');
  const isHomolog = targetEnv === 'homologation';
  const applicationName = normalizeAppName(process.env.BB_APPLICATION_NAME || 'GX PIX28 I99069');
  const envStatus = isHomolog
    ? 'HOMOLOGAÇÃO / TESTES'
    : (cleanEnvTrimmed(process.env.BB_ENV_STATUS) || 'PRODUÇÃO ATIVA');
  const corporateName = cleanEnvTrimmed(process.env.CORPORATE_NAME || 'ENGECEMA ENGENHARIA FOMENTO E TECNOLOGIA LTDA');
  const companyCnpj = cleanEnvTrimmed(process.env.COMPANY_CNPJ || '05368602000110').replace(/\D/g, '') || '05368602000110';

  // Endpoints oficiais Banco do Brasil (Produção vs Homologação / Ambiente de Testes · Pix (V2) · GX PIX28 I99069)
  const apiUrl = normalizeUrl(
    isHomolog ? BB_HM_API_URL : (cleanEnvTrimmed(process.env.BB_API_URL) || BB_PROD_API_URL)
  );
  const rawIpUrl = normalizeUrl(
    isHomolog ? BB_HM_API_URL : (cleanEnvTrimmed(process.env.BB_IP_API_URL) || 'https://api-ip.bb.com.br')
  ).replace(/\/pagamentos-lote\/v1$/i, '');
  const ipUrl = isHomolog
    ? BB_HM_API_URL
    : (rawIpUrl.startsWith('https://api-ip.bb.com.br') ? rawIpUrl : 'https://api-ip.bb.com.br');
  const pagamentosApiUrl = resolvePixBaseUrl(isHomolog);
  const oauthUrl = normalizeUrl(
    isHomolog ? BB_HM_OAUTH_URL : (cleanEnvTrimmed(process.env.BB_OAUTH_URL) || BB_PROD_OAUTH_URL)
  );
  const CANONICAL_BB_WEBHOOK_CALLBACK_URL = getCanonicalWebhookCallbackUrl();
  const scope = cleanEnvTrimmed(process.env.BB_OAUTH_SCOPE || 'cob.write cob.read pix.write pix.read') || 'cob.write cob.read pix.write pix.read';

  // URL de retorno (Callback) do Webhook vinculada estritamente à BB_WEBHOOK_CALLBACK_URL
  const rawCallbackCandidate = cleanEnvTrimmed(
    process.env.BB_WEBHOOK_CALLBACK_URL ||
    process.env.BB_WEBHOOKS_CALLBACK_URL ||
    process.env.GX_WEBHOOK_CALLBACK_URL ||
    CANONICAL_BB_WEBHOOK_CALLBACK_URL
  );

  const webhookCallbackUrl = sanitizeWebhookCallbackUrl(rawCallbackCandidate);

  // BB_WEBHOOKS_URL mantida estritamente como endpoint PUT oficial Pix V2 do Banco do Brasil
  const webhooksUrl = resolveBBWebhooksEndpoint(isHomolog, cleanEnvTrimmed(process.env.BB_WEBHOOKS_URL), pagamentosApiUrl, pixKey);

  return {
    clientId,
    clientSecret,
    gwAppKey,
    pixKey,
    numeroContrato,
    numeroContratoPagamento: parseInt(numeroContrato, 10),
    contrato: numeroContrato,
    contractNumber: numeroContrato,
    contractId: numeroContrato,
    bbContractId: numeroContrato,
    identificador: webhookIdentificador,
    webhookIdentificador,
    webhookEvento,
    applicationId,
    gxApplicationId: applicationId,
    applicationName,
    applicationSubtitle: 'APP PIX 28 intent 99069',
    apiLinked: 'Pix (V2)',
    envStatus,
    corporateName,
    companyCnpj,
    env: targetEnv,
    environment: targetEnv,
    applicationType: 'PIX_V2',
    scope,
    apiUrl,
    ipUrl,
    pixBaseUrl: pagamentosApiUrl,
    pagamentosApiUrl,
    oauthUrl,
    webhooksUrl,
    webhookCallbackUrl,
    mtlsCert: '',
    mtlsKey: '',
  };
}

function getBBEnvFlags(options = {}) {
  const cfg = getBBConfig();
  const environment = normalizeBBEnvironment(options.environment || options.env || cfg.env || 'production');
  const isHomolog = environment === 'homologation';
  const mtls = isHomolog ? null : getMtlsDiagnostics({ environment: 'production' });
  const hasClientId = Boolean(cfg.clientId && String(cfg.clientId).trim());
  const hasClientSecret = Boolean(cfg.clientSecret && String(cfg.clientSecret).trim());
  const hasGwAppKey = Boolean(cfg.gwAppKey && String(cfg.gwAppKey).trim());
  const hasWebhookSecret = Boolean(getBBWebhookSecret());
  // Em Homologação/Teste NÃO carregamos variáveis de certificado e-CNPJ A1
  const hasRawCertEnv = Boolean(
    String(process.env.BB_MTLS_CERT || process.env.BB_CERT || process.env.MTLS_CERT || process.env.BB_CERTIFICATE || '').trim()
  );
  const hasRawKeyEnv = Boolean(
    String(process.env.BB_MTLS_KEY || process.env.BB_KEY || process.env.MTLS_KEY || process.env.BB_PRIVATE_KEY || '').trim()
  );
  const hasMtlsCert = isHomolog ? false : Boolean(mtls?.hasClientCert || hasRawCertEnv);
  const hasMtlsKey = isHomolog ? false : Boolean(mtls?.hasClientKey || hasRawKeyEnv);

  return {
    environment,
    hasClientId,
    hasClientSecret,
    hasGwAppKey,
    hasWebhookSecret,
    hasMtlsCert,
    hasMtlsKey,
    mtlsIgnoredInCurrentMode: isHomolog,
    mtlsLoadedInAgent: !isHomolog && Boolean(mtls?.loadedInAgent),
  };
}

function getPublicCobrancaStatus(options = {}) {
  const cfg = getBBConfig();
  const environment = normalizeBBEnvironment(options.environment || options.env || cfg.env || 'production');
  const isHomolog = environment === 'homologation';
  const flags = getBBEnvFlags({ environment });
  const mtlsDiag = getMtlsDiagnostics({ environment });
  const mtlsActive = !isHomolog && Boolean(mtlsDiag?.loadedInAgent && !mtlsDiag?.certExpired);

  return {
    success: true,
    status: 'ONLINE',
    source: 'Render Environment Variables (process.env)',
    environment,
    ambiente: isHomolog ? 'HOMOLOGAÇÃO' : 'PRODUÇÃO',
    envStatus: isHomolog ? 'HOMOLOGAÇÃO / TESTES' : (cfg.envStatus || 'PRODUÇÃO ATIVA'),
    applicationId: cfg.applicationId || '306867',
    applicationName: cfg.applicationName || 'GX PIX28 I99069',
    apiLinked: 'Pix (V2)',
    numeroContrato: cfg.numeroContrato || '99069',
    corporateName: cfg.corporateName,
    pixKeyMasked: maskPixKey(cfg.pixKey),
    scope: cfg.scope,
    webhookCallbackUrl: cfg.webhookCallbackUrl,
    clientIdConfigured: flags.hasClientId,
    clientSecretConfigured: flags.hasClientSecret,
    gwAppKeyConfigured: flags.hasGwAppKey,
    mtlsActive,
    webhookSecretConfigured: flags.hasWebhookSecret,
    hasClientId: flags.hasClientId,
    hasClientSecret: flags.hasClientSecret,
    hasGwAppKey: flags.hasGwAppKey,
    hasMtlsCert: flags.hasMtlsCert,
    hasMtlsKey: flags.hasMtlsKey,
    hasWebhookSecret: flags.hasWebhookSecret,
    mtlsIgnoredInCurrentMode: isHomolog,
    mtlsLoadedInAgent: Boolean(mtlsDiag?.loadedInAgent),
    eCnpjA1Status: mtlsDiag?.eCnpjA1Status || (isHomolog ? 'IGNORED_IN_HOMOLOGATION' : 'MISSING'),
    tlsError: isHomolog ? null : (mtlsDiag?.tlsError || null),
    tlsErrorCode: isHomolog ? null : (mtlsDiag?.tlsErrorCode || null),
    isConfigured: Boolean(flags.hasClientId && flags.hasClientSecret && flags.hasGwAppKey && (isHomolog || mtlsActive)),
    endpoints: {
      apiUrl: isHomolog ? BB_HM_API_URL : cfg.apiUrl,
      ipUrl: isHomolog ? BB_HM_API_URL : cfg.ipUrl,
      pixBaseUrl: resolvePixBaseUrl(isHomolog),
      oauthUrl: isHomolog ? BB_HM_OAUTH_URL : cfg.oauthUrl,
      webhooksUrl: resolveBBWebhooksEndpoint(isHomolog, cleanEnvTrimmed(process.env.BB_WEBHOOKS_URL), resolvePixBaseUrl(isHomolog), cfg.pixKey),
      webhookCallbackUrl: cfg.webhookCallbackUrl,
    },
    certificates: {
      ignoredInCurrentMode: isHomolog,
      loadedInAgent: Boolean(mtlsDiag?.loadedInAgent),
      eCnpjA1Status: mtlsDiag?.eCnpjA1Status || (isHomolog ? 'IGNORED_IN_HOMOLOGATION' : 'MISSING'),
      hasClientCert: flags.hasMtlsCert,
      hasClientKey: flags.hasMtlsKey,
      keypairValid: Boolean(mtlsDiag?.keypairValid),
      certExpired: Boolean(mtlsDiag?.certExpired),
      certValidTo: mtlsDiag?.certValidTo || null,
      certSubject: mtlsDiag?.certSubject || null,
      chainCertCount: Number(mtlsDiag?.chainCertCount || 0),
      reorderedLeafFirst: Boolean(mtlsDiag?.reorderedLeafFirst),
      tlsError: isHomolog ? null : (mtlsDiag?.tlsError || null),
      tlsErrorCode: isHomolog ? null : (mtlsDiag?.tlsErrorCode || null),
      rootCaFound: Boolean(mtlsDiag?.rootCaFound),
      source: isHomolog ? 'ignored_in_homologation' : (mtlsDiag?.source || 'process.env'),
    },
  };
}

function updateRuntimeBBConfig(newCfg = {}) {
  // Segurança & Padronização Render: segredos (BB_CLIENT_ID, BB_CLIENT_SECRET, BB_GW_APP_KEY, BB_MTLS_*)
  // vêm exclusivamente de process.env. Apenas o seletor operacional de ambiente (production/homologation) é alternável em runtime.
  if (newCfg && (newCfg.environment !== undefined || newCfg.env !== undefined)) {
    runtimeEnvOverride = normalizeBBEnvironment(newCfg.environment !== undefined ? newCfg.environment : newCfg.env);
  }
  const effectiveEnv = normalizeBBEnvironment(runtimeEnvOverride || cleanEnvTrimmed(process.env.BB_ENV) || 'production');
  const isHomolog = effectiveEnv === 'homologation';
  httpsAgent = createBBAgent({ environment: effectiveEnv, useMtls: !isHomolog });
  return getBBConfig();
}

function clearBBCredentials() {
  // Não muta process.env nem .env em disco; apenas restaura o ambiente operacional padrão vindo do Render
  runtimeEnvOverride = null;
  const effectiveEnv = normalizeBBEnvironment(cleanEnvTrimmed(process.env.BB_ENV) || 'production');
  httpsAgent = createBBAgent({ environment: effectiveEnv, useMtls: effectiveEnv !== 'homologation' });
  return getBBConfig();
}

function extractPemCertificateBlocks(certPem) {
  if (!certPem) return [];
  const blocks = [];
  const regex = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
  let match;
  while ((match = regex.exec(certPem)) !== null) {
    const normalized = normalizePem(match[0]);
    if (normalized) blocks.push(normalized);
  }
  return blocks;
}

function getMtlsPassphrase() {
  const raw = process.env.BB_MTLS_PASSPHRASE || process.env.BB_KEY_PASSPHRASE || '';
  return raw ? String(raw) : undefined;
}

// Reordena automaticamente cadeias fullchain ICP-Brasil colocando o certificado folha correspondente à chave privada no topo
function reorderCertChainForKey(certData, keyData) {
  const blocks = extractPemCertificateBlocks(certData);
  const passphrase = getMtlsPassphrase();
  if (!certData || blocks.length === 0) {
    return {
      orderedCert: certData || null,
      leafCert: certData || null,
      chainCertCount: 0,
      reorderedLeafFirst: false,
      matchedIndex: -1,
      keypairValid: false,
      tlsError: null,
      tlsErrorCode: null,
    };
  }

  let privPubDer = null;
  let keyParseErr = null;
  if (keyData) {
    try {
      const privKeyObj = crypto.createPrivateKey({
        key: keyData,
        ...(passphrase ? { passphrase } : {}),
      });
      privPubDer = crypto.createPublicKey(privKeyObj).export({ type: 'spki', format: 'der' });
    } catch (e) {
      keyParseErr = e;
    }
  }

  let matchedIndex = -1;
  let certParseErr = null;
  if (privPubDer) {
    for (let i = 0; i < blocks.length; i++) {
      try {
        const pubObj = crypto.createPublicKey(blocks[i]);
        const certPubDer = pubObj.export({ type: 'spki', format: 'der' });
        if (certPubDer.equals(privPubDer)) {
          matchedIndex = i;
          break;
        }
      } catch (e) {
        if (!certParseErr) certParseErr = e;
      }
    }
  }

  let orderedCert = blocks.join('\n');
  let leafCert = blocks[0];
  let reorderedLeafFirst = false;

  if (matchedIndex >= 0) {
    leafCert = blocks[matchedIndex];
    const remaining = blocks.filter((_, idx) => idx !== matchedIndex);
    orderedCert = [leafCert, ...remaining].join('\n');
    reorderedLeafFirst = matchedIndex > 0;
  } else {
    // Se ainda não encontrou (ex.: chave ausente ou erro de parse), prioriza bloco que não seja CA intermediária
    for (let i = 0; i < blocks.length; i++) {
      try {
        const x509 = new crypto.X509Certificate(blocks[i]);
        if (!x509.ca) {
          leafCert = blocks[i];
          break;
        }
      } catch {}
    }
  }

  if (!keyData) {
    return {
      orderedCert,
      leafCert,
      chainCertCount: blocks.length,
      reorderedLeafFirst: false,
      matchedIndex: -1,
      keypairValid: false,
      tlsError: null,
      tlsErrorCode: null,
    };
  }

  if (keyParseErr) {
    return {
      orderedCert,
      leafCert,
      chainCertCount: blocks.length,
      reorderedLeafFirst,
      matchedIndex,
      keypairValid: false,
      tlsError: sanitizeTlsErrorMessage(keyParseErr),
      tlsErrorCode: keyParseErr.code ? String(keyParseErr.code) : 'ERR_OSSL_PEM_PARSE_KEY',
    };
  }

  // Validação real no motor TLS do Node.js (tls.createSecureContext)
  let contextOk = false;
  let contextErr = null;
  try {
    tls.createSecureContext({
      cert: orderedCert,
      key: keyData,
      ...(passphrase ? { passphrase } : {}),
    });
    contextOk = true;
  } catch (e) {
    contextErr = e;
  }

  const keypairValid = Boolean(contextOk && matchedIndex >= 0);
  let tlsError = null;
  let tlsErrorCode = null;
  if (!keypairValid) {
    if (contextErr) {
      tlsErrorCode = contextErr.code ? String(contextErr.code) : null;
      tlsError = sanitizeTlsErrorMessage(contextErr);
    } else if (certParseErr) {
      tlsErrorCode = certParseErr.code ? String(certParseErr.code) : null;
      tlsError = sanitizeTlsErrorMessage(certParseErr);
    } else {
      tlsErrorCode = 'ERR_OSSL_X509_KEY_VALUES_MISMATCH';
      tlsError = `ERR_OSSL_X509_KEY_VALUES_MISMATCH: Nenhum dos ${blocks.length} certificado(s) em BB_MTLS_CERT corresponde à chave privada BB_MTLS_KEY.`;
    }
  }

  return {
    orderedCert,
    leafCert,
    chainCertCount: blocks.length,
    reorderedLeafFirst,
    matchedIndex,
    keypairValid,
    tlsError,
    tlsErrorCode,
  };
}

// Valida se um certificado público (X.509) e uma chave privada correspondem matematicamente
function validateMatchingKeypair(certData, keyData) {
  if (!certData || !keyData) return false;
  return reorderCertChainForKey(certData, keyData).keypairValid;
}

// Verifica se um certificado X.509 pertence aos servidores públicos do Banco do Brasil (e não é certificado cliente mTLS da empresa)
function isBBServerCertificate(certData) {
  if (!certData) return false;
  try {
    const certObj = new crypto.X509Certificate(certData);
    const subj = String(certObj.subject || '').toLowerCase();
    return (
      subj.includes('cn=api.bb.com.br') ||
      subj.includes('cn=api-pix.bb.com.br') ||
      subj.includes('cn=*.mtls.api.bb.com.br') ||
      subj.includes('cn=*.bb.com.br') ||
      subj.includes('o=banco do brasil')
    );
  } catch {
    return certData.includes('CN=api.bb.com.br') || certData.includes('CN=*.mtls.api.bb.com.br');
  }
}

// Carrega e consolida a cadeia completa de Autoridades Certificadoras (CAs) do Banco do Brasil
function loadBBCertificateAuthorities() {
  const rootDir = process.cwd();
  const caList = Array.isArray(tls.rootCertificates) ? [...tls.rootCertificates] : [];

  const caFiles = [
    path.resolve(rootDir, 'apps/api-gateway/certs/A partir de 26.10/1 - DigiCert Global Root G2.crt'),
    path.resolve(rootDir, 'apps/api-gateway/certs/A partir de 26.10/2 - GeoTrust EV RSA CA G2.crt'),
    path.resolve(rootDir, 'apps/api-gateway/certs/A partir de 26.10/api.bb.com.br.crt'),
    path.resolve(rootDir, 'src/certs/api_bb_com_br_ee73789a30_03042027/bb.com.br.pem'),
    path.resolve(rootDir, 'apps/api-gateway/certs/1 - DigiCert Global Root G2.cer'),
    path.resolve(rootDir, 'apps/api-gateway/certs/2 - GeoTrust TLS RSA CA G1.crt'),
    path.resolve(rootDir, 'apps/api-gateway/certs/api-pix.bb.com.br/1-DigiCert Global Root G2.cer'),
    path.resolve(rootDir, 'apps/api-gateway/certs/api-pix.bb.com.br/2-GeoTrust EV RSA CA G2.cer'),
    path.resolve(rootDir, 'apps/api-gateway/certs/Ate 25.10/1 - DigiCert Global Root G2.cer'),
    path.resolve(rootDir, 'apps/api-gateway/certs/Ate 25.10/2 - GeoTrust EV RSA CA G2.cer'),
  ];

  const appendIfValidCa = (pem) => {
    if (!pem || !pem.includes('-----BEGIN CERTIFICATE-----') || caList.includes(pem)) return;
    try {
      const x509 = new crypto.X509Certificate(pem);
      if (x509.validToDate && x509.validToDate.getTime() < Date.now()) return;
    } catch {}
    caList.push(pem);
  };

  for (const envKey of ['BB_CA_CERT', 'BB_ROOT_CA']) {
    if (process.env[envKey]) {
      appendIfValidCa(resolveCertOrKey(process.env[envKey]));
    }
  }

  for (const f of caFiles) {
    try {
      if (fs.existsSync(f) && fs.statSync(f).isFile()) {
        appendIfValidCa(fs.readFileSync(f, 'utf8'));
      }
    } catch {}
  }

  return caList;
}

function resolveClientMtlsCredentials() {
  // Preserva quebras de linha e formato PEM originais de process.env (NUNCA usar cleanEnvTrimmed em PEM)
  const rawCertEnv =
    process.env.BB_MTLS_CERT ||
    process.env.BB_CERT ||
    process.env.MTLS_CERT ||
    process.env.BB_CERTIFICATE ||
    '';
  const rawKeyEnv =
    process.env.BB_MTLS_KEY ||
    process.env.BB_KEY ||
    process.env.MTLS_KEY ||
    process.env.BB_PRIVATE_KEY ||
    '';

  let cert = resolveCertOrKey(rawCertEnv);
  let key = resolveCertOrKey(rawKeyEnv);
  let source = cert ? 'process.env' : 'none';

  // Verifica Render Secret Files exclusivamente de cliente (nunca usa certificado de servidor do BB como cert de cliente)
  if (!cert) {
    const clientSecretFiles = [
      '/etc/secrets/BB_MTLS_CERT',
      '/etc/secrets/bb_mtls.crt',
      '/etc/secrets/client.crt',
      '/etc/secrets/client.pem',
    ];
    for (const c of clientSecretFiles) {
      if (fs.existsSync(c)) {
        const candidate = resolveCertOrKey(c);
        if (candidate && !isBBServerCertificate(candidate)) {
          cert = candidate;
          source = c;
          break;
        }
      }
    }
  }

  if (!key) {
    const keySecretFiles = [
      '/etc/secrets/BB_MTLS_KEY',
      '/etc/secrets/bb_mtls.key',
      '/etc/secrets/client.key',
    ];
    for (const k of keySecretFiles) {
      if (fs.existsSync(k)) {
        key = resolveCertOrKey(k);
        if (key) break;
      }
    }
  }

  // Fallback opcional ao certificado legado apenas se o administrador tiver configurado a chave correspondente (sem forçar cert expirado/servidor)
  if (!cert && key) {
    const legacyCerts = [
      path.resolve(process.cwd(), 'src/certs/star_mtls_api_bb_com_br.crt'),
      path.resolve(process.cwd(), 'apps/api-gateway/certs/star_mtls_api_bb_com_br.crt'),
    ];
    for (const c of legacyCerts) {
      if (fs.existsSync(c)) {
        const cand = resolveCertOrKey(c);
        if (cand && validateMatchingKeypair(cand, key)) {
          cert = cand;
          source = c;
          break;
        }
      }
    }
  }

  const chainAnalysis = reorderCertChainForKey(cert, key);
  const orderedCert = chainAnalysis.orderedCert || cert;
  const leafCert = chainAnalysis.leafCert || orderedCert;

  let certExpired = false;
  let certValidTo = null;
  let certSubject = null;
  const isServerCertAsClient = Boolean(leafCert && isBBServerCertificate(leafCert));

  if (leafCert) {
    try {
      const certObj = new crypto.X509Certificate(leafCert);
      certSubject = certObj.subject || null;
      certValidTo = certObj.validTo || null;
      if (certObj.validToDate && certObj.validToDate.getTime() < Date.now()) {
        certExpired = true;
      }
    } catch (e) {
      if (!chainAnalysis.tlsError) {
        chainAnalysis.tlsError = sanitizeTlsErrorMessage(e);
        chainAnalysis.tlsErrorCode = e?.code ? String(e.code) : 'ERR_OSSL_PEM_PARSE_CERT';
      }
    }
  }

  let tlsError = chainAnalysis.tlsError || null;
  let tlsErrorCode = chainAnalysis.tlsErrorCode || null;

  if (!tlsError && String(rawCertEnv).trim() && !cert) {
    tlsErrorCode = 'ERR_OSSL_PEM_NO_START_LINE';
    tlsError = 'ERR_OSSL_PEM_NO_START_LINE: BB_MTLS_CERT informado no ambiente não contém bloco PEM válido (-----BEGIN CERTIFICATE-----).';
  } else if (!tlsError && String(rawKeyEnv).trim() && !key) {
    tlsErrorCode = 'ERR_OSSL_PEM_NO_START_LINE';
    tlsError = 'ERR_OSSL_PEM_NO_START_LINE: BB_MTLS_KEY informado no ambiente não contém chave privada PEM válida (-----BEGIN PRIVATE KEY-----).';
  } else if (isServerCertAsClient) {
    tlsErrorCode = 'BB_SERVER_CERT_REJECTED';
    tlsError = 'BB_SERVER_CERT_REJECTED: O certificado configurado pertence ao servidor do Banco do Brasil, e não ao e-CNPJ A1 cliente da Engecema.';
  }

  const keypairValid = Boolean(orderedCert && key && !isServerCertAsClient && chainAnalysis.keypairValid);

  return {
    cert: orderedCert,
    leafCert,
    key,
    source,
    hasClientCert: Boolean((cert || String(rawCertEnv).trim()) && !isServerCertAsClient),
    hasClientKey: Boolean(key || String(rawKeyEnv).trim()),
    keypairValid,
    certExpired,
    certValidTo,
    certSubject,
    isServerCertAsClient,
    chainCertCount: chainAnalysis.chainCertCount,
    reorderedLeafFirst: chainAnalysis.reorderedLeafFirst,
    tlsError: keypairValid ? null : tlsError,
    tlsErrorCode: keypairValid ? null : tlsErrorCode,
  };
}

function getMtlsDiagnostics(options = {}) {
  const cfgEnv = runtimeEnvOverride || cleanEnvTrimmed(process.env.BB_ENV) || 'production';
  const environment = normalizeBBEnvironment(options.environment || options.env || cfgEnv);
  const isHomolog = environment === 'homologation';
  const rootCaFile = path.resolve(process.cwd(), 'apps/api-gateway/certs/A partir de 26.10/1 - DigiCert Global Root G2.crt');
  const rootCaFound = fs.existsSync(rootCaFile) || fs.existsSync(ROOT_CA_PATH);

  if (isHomolog) {
    return {
      environment: 'homologation',
      ignoredInCurrentMode: true,
      loadedInAgent: false,
      eCnpjA1Status: 'IGNORED_IN_HOMOLOGATION',
      mtlsCertFound: false,
      hasClientCert: false,
      hasClientKey: false,
      keypairValid: false,
      certExpired: false,
      certValidTo: null,
      certSubject: null,
      isServerCertAsClient: false,
      chainCertCount: 0,
      reorderedLeafFirst: false,
      tlsError: null,
      tlsErrorCode: null,
      rootCaFound,
      source: 'ignored_in_homologation',
    };
  }

  const m = resolveClientMtlsCredentials();
  const loadedInAgent = Boolean(m.keypairValid && !m.isServerCertAsClient);
  const eCnpjA1Status = loadedInAgent
    ? (m.certExpired ? 'EXPIRED' : 'LOADED_IN_AGENT')
    : (m.hasClientCert && m.hasClientKey
        ? 'KEYPAIR_MISMATCH'
        : (m.hasClientCert || m.hasClientKey ? 'PARTIAL' : 'MISSING'));

  return {
    environment: 'production',
    ignoredInCurrentMode: false,
    loadedInAgent,
    eCnpjA1Status,
    mtlsCertFound: m.hasClientCert && !m.certExpired,
    hasClientCert: m.hasClientCert,
    hasClientKey: m.hasClientKey,
    keypairValid: m.keypairValid,
    certExpired: m.certExpired,
    certValidTo: m.certValidTo,
    certSubject: m.certSubject,
    isServerCertAsClient: m.isServerCertAsClient,
    chainCertCount: m.chainCertCount,
    reorderedLeafFirst: m.reorderedLeafFirst,
    tlsError: m.tlsError || null,
    tlsErrorCode: m.tlsErrorCode || null,
    rootCaFound,
    source: m.source,
  };
}

// Agente HTTPS oficial com suporte dinâmico a mTLS (Produção com e-CNPJ A1) e TLS padrão sem mTLS (Homologação/Testes)
function createBBAgent(options = {}) {
  const { useMtls, environment, env, ...httpsOpts } = options || {};
  const activeEnv = normalizeBBEnvironment(environment || env || runtimeEnvOverride || cleanEnvTrimmed(process.env.BB_ENV) || 'production');
  const isHomolog = useMtls === false || activeEnv === 'homologation';

  if (isHomolog) {
    // Modo Homologação / Testes: NUNCA carrega nem exige certificado e-CNPJ A1 de Produção
    return new https.Agent({
      keepAlive: false,
      rejectUnauthorized: true,
      ...httpsOpts,
    });
  }

  const caBundle = loadBBCertificateAuthorities();
  const mtls = resolveClientMtlsCredentials();

  const agentOpts = {
    ca: caBundle.length > 0 ? caBundle : undefined,
    keepAlive: true,
    ...httpsOpts,
    rejectUnauthorized: true,
  };

  if (mtls.keypairValid) {
    if (mtls.certExpired) {
      console.warn(`[mTLS BB] ATENÇÃO: Certificado e-CNPJ A1 expirado em ${mtls.certValidTo}. Aplique o novo certificado em BB_MTLS_CERT/BB_MTLS_KEY.`);
    }
    agentOpts.cert = mtls.cert;
    agentOpts.key = mtls.key;
    const passphrase = getMtlsPassphrase();
    if (passphrase) {
      agentOpts.passphrase = passphrase;
    }
  } else if (mtls.hasClientCert && mtls.hasClientKey) {
    console.warn(`[mTLS BB] Par mTLS não acoplado (${mtls.tlsErrorCode || 'KEYPAIR_MISMATCH'}): ${mtls.tlsError || 'Certificado e-CNPJ A1 incompatível com BB_MTLS_KEY.'}`);
  }

  return new https.Agent(agentOpts);
}

let httpsAgent = createBBAgent({ environment: cleanEnvTrimmed(process.env.BB_ENV) || 'production' });
function getBBAgent(options = {}) {
  const activeEnv = normalizeBBEnvironment(
    options?.environment || options?.env || runtimeEnvOverride || cleanEnvTrimmed(process.env.BB_ENV) || 'production'
  );
  if (options?.useMtls === false || activeEnv === 'homologation') {
    return createBBAgent({ useMtls: false, environment: 'homologation' });
  }
  return httpsAgent;
}

// Memória local e persistente de cobranças, eventos de webhook e rastreamento Anti-Replay
const charges = new Map(); // txid -> charge object
const webhookEvents = []; // lista de eventos recebidos do BB
const processedPaymentIds = new Set(); // Proteção Anti-Replay contra ataques de repetição

function initWebhookEventsFromDisk() {
  try {
    const raw = readGxData();
    if (Array.isArray(raw.webhookEvents) && raw.webhookEvents.length > 0) {
      webhookEvents.push(...raw.webhookEvents);
      raw.webhookEvents.forEach((ev) => {
        const st = String(ev?.status || '').toUpperCase();
        if (st === 'AGUARDANDO_COMPENSACAO_SPI') return;
        if (ev.endToEndId) processedPaymentIds.add(String(ev.endToEndId));
        if (ev.txid) processedPaymentIds.add(String(ev.txid));
        if (ev.codigoIdentificadorPagamento) processedPaymentIds.add(String(ev.codigoIdentificadorPagamento));
      });
    }
    if (Array.isArray(raw.movements)) {
      raw.movements.forEach((m) => {
        const st = String(m?.status || '').toUpperCase();
        const bst = String(m?.bankStatus || '').toUpperCase();
        const isTerminal =
          st === 'CONCLUIDO' ||
          bst === 'CONCLUIDO' ||
          st === 'CONCLUIDO_PAGO_BB' ||
          bst === 'CONCLUIDO_PAGO_BB' ||
          st === 'CONFIRMADO' ||
          st === 'LIQUIDADO_BANCO_DO_BRASIL' ||
          bst === 'LIQUIDADO_BANCO_DO_BRASIL' ||
          st === 'ESTORNADO' ||
          st === 'CANCELADO' ||
          bst === 'ESTORNADO_CUSTODIA';
        if (!isTerminal) return;
        if (m.endToEndId) processedPaymentIds.add(String(m.endToEndId));
        if (m.txid) processedPaymentIds.add(String(m.txid));
      });
    }
  } catch {}
}

initWebhookEventsFromDisk();

function saveWebhookEvent(eventRecord) {
  if (!eventRecord) return;
  webhookEvents.unshift(eventRecord);
  if (webhookEvents.length > 100) webhookEvents.pop();

  try {
    const raw = readGxData();
    raw.webhookEvents = webhookEvents.slice(0, 100);
    writeGxData(raw);
  } catch (e) {
    console.warn('[Webhook Persist] Erro ao persistir evento no gx-data.json:', e?.message);
  }
}

function clearWebhookEvents() {
  webhookEvents.length = 0;
  charges.clear();
  try {
    const raw = readGxData();
    raw.webhookEvents = [];
    writeGxData(raw);
  } catch {}
  return true;
}

function processIncomingPixBatchWebhook(payload) {
  const config = getBBConfig();
  const contractStr = normalizeBBContractNumber(config.numeroContrato || '99069');
  const contractNum = parseInt(contractStr, 10);
  const webhookEvento = 'PIX';
  const webhookIdentificador = contractStr;

  // Validação estrita do identificador/contrato contra o contrato 99069 (Aplicação 306867 · GX PIX28 I99069)
  const incomingId = payload?.identificador || payload?.numeroContrato || payload?.contrato;
  if (incomingId !== undefined && incomingId !== null) {
    const cleanId = String(incomingId).trim().replace(/\D/g, '');
    if (cleanId && cleanId !== '99069' && cleanId !== contractStr) {
      console.warn(`[Webhook BB Pix V2] Aviso: identificador recebido (${incomingId}) diverge do contrato ${contractStr}.`);
    }
  }

  const items = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.listaPagamentos)
      ? payload.listaPagamentos
      : (Array.isArray(payload?.pagamentos) ? payload.pagamentos : [payload]));

  const processedEvents = [];
  let rawData = null;
  try {
    rawData = readGxData();
  } catch {}

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rawNumReq = item.numeroRequisiçãoPagamento !== undefined
      ? item.numeroRequisiçãoPagamento
      : (item.numeroRequisicaoPagamento !== undefined
        ? item.numeroRequisicaoPagamento
        : (item.numeroRequisicao || payload?.numeroRequisicao || ''));
    const numReq = String(rawNumReq).trim();

    const idPgto = String(item.codigoIdentificadorPagamento || item.identificacaoPagamento || item.id || `PGTO-${crypto.randomUUID().slice(0, 8)}`).trim();
    const nomeFav = String(item.nomeDoFavorecido || item.favorecido || item.nomeFavorecido || '').trim();
    const docFav = item.numeroCPFouCNPJ ? String(item.numeroCPFouCNPJ).trim() : String(item.cpfCnpj || '').trim();
    const dtPgto = item.dataPagamento || new Date().toISOString().slice(0, 10);
    const rawValor = item.valorPagamento !== undefined ? item.valorPagamento : (item.valor !== undefined ? item.valor : item.amount);
    const valor = Number(rawValor);
    if (!Number.isFinite(valor) || valor < 0) continue;

    const estado = String(item.textoEstado || item.estadoPagamento || item.estado || 'CONFIRMADO').trim();
    const statusPgto = estado.toUpperCase() === 'PAGO' ? 'PAGO (LIQUIDADO BB)' : estado.toUpperCase();
    const tipoPgto = String(item.descricaoTipoPagamento || item.tipoPagamento || 'Pagamentos Diversos Pix Transferência').trim();
    const codCliente = String(item.codigoIdentificadorInformadoCliente || '').trim();
    const codDescTipo = item.codigoDescricaoTipoPagamento || 12845;
    const codTextoEstado = item.codigoTextoEstado !== undefined ? item.codigoTextoEstado : 1;

    // Proteção Anti-Replay para notificações Pix V2
    const replayKey = idPgto ? `pix_${idPgto}` : '';
    if (replayKey && processedPaymentIds.has(replayKey)) {
      continue;
    }
    if (replayKey) processedPaymentIds.add(replayKey);

    const ev = {
      id: `ev_${crypto.randomUUID()}`,
      tipo: 'PIX_V2',
      tipoEvento: webhookEvento,
      evento: webhookEvento,
      identificador: webhookIdentificador,
      numeroRequisicao: String(numReq),
      numeroRequisicaoPagamento: numReq,
      codigoIdentificadorPagamento: idPgto,
      identificacaoPagamento: idPgto,
      nomeDoFavorecido: nomeFav,
      numeroCPFouCNPJ: docFav,
      dataPagamento: dtPgto,
      valorPagamento: valor,
      amount: valor,
      valor: valor,
      codigoTextoEstado: codTextoEstado,
      textoEstado: estado,
      status: statusPgto,
      codigoIdentificadorInformadoCliente: codCliente,
      codigoDescricaoTipoPagamento: codDescTipo,
      descricaoTipoPagamento: tipoPgto,
      numeroContrato: contractStr,
      numeroContratoPagamento: contractNum,
      contrato: contractStr,
      bbContractId: contractStr,
      webhookIdentificador,
      webhookEvento,
      applicationId: config.applicationId || '306867',
      gxApplicationId: config.applicationId || '306867',
      applicationName: config.applicationName || 'GX PIX28 I99069',
      corporateName: config.corporateName || 'ENGECEMA ENGENHARIA FOMENTO E TECNOLOGIA LTDA',
      companyCnpj: config.companyCnpj || '05368602000110',
      receivedAt: new Date().toISOString(),
      rawItem: item,
      isTest: Boolean(item?.isTest),
      source: item?.isTest
        ? `Developers Banco do Brasil (Validação Produção App 306867 · Contrato ${contractStr})`
        : 'Banco do Brasil Developers (Produção BaaS)',
      origem: item?.isTest ? 'Simulação Interna Painel Admin (Webhook Autenticado)' : 'Banco do Brasil Developers (Produção BaaS)',
    };

    saveWebhookEvent(ev);
    processedEvents.push(ev);
  }

  return processedEvents;
}

function generateTestWebhookEvent(customData = {}) {
  const config = getBBConfig();
  const contractStr = normalizeBBContractNumber(config.numeroContrato || '99069');
  const contractNum = parseInt(contractStr, 10);
  const webhookEvento = 'PIX';
  const webhookIdentificador = contractStr;

  const numReq = customData.numeroRequisiçãoPagamento || customData.numeroRequisicaoPagamento || customData.numeroRequisicao || crypto.randomInt(100000, 999999);
  const idPgto = customData.codigoIdentificadorPagamento || customData.identificacaoPagamento || `VAL-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const nomeFav = customData.nomeDoFavorecido || customData.favorecido || 'ENGECEMA ENGENHARIA FOMENTO E TECNOLOGIA LTDA';
  const docFav = customData.numeroCPFouCNPJ || '05368602000110';
  const val = parseFloat(customData.valorPagamento !== undefined ? customData.valorPagamento : (customData.valor !== undefined ? customData.valor : (customData.amount !== undefined ? customData.amount : 1.00)));
  const estado = customData.textoEstado || 'Pago';
  const descTipo = customData.descricaoTipoPagamento || 'Pix (V2) · GX PIX28 I99069';

  const testEvent = {
    id: `ev_bb_${crypto.randomUUID()}`,
    tipo: 'PIX_V2',
    tipoEvento: webhookEvento,
    evento: webhookEvento,
    identificador: webhookIdentificador,
    webhookIdentificador,
    webhookEvento,
    numeroRequisicao: String(numReq),
    numeroRequisicaoPagamento: Number(numReq),
    codigoIdentificadorPagamento: String(idPgto),
    identificacaoPagamento: String(idPgto),
    nomeDoFavorecido: nomeFav,
    numeroCPFouCNPJ: String(docFav),
    dataPagamento: customData.dataPagamento || new Date().toISOString().slice(0, 10),
    valorPagamento: val,
    amount: val,
    valor: val,
    codigoTextoEstado: customData.codigoTextoEstado || 1,
    textoEstado: estado,
    status: estado.toUpperCase() === 'PAGO' ? 'PAGO (LIQUIDADO BB)' : 'LIQUIDADO_BANCO_DO_BRASIL',
    codigoIdentificadorInformadoCliente: customData.codigoIdentificadorInformadoCliente || `VAL-${contractStr}`,
    codigoDescricaoTipoPagamento: customData.codigoDescricaoTipoPagamento || 12845,
    descricaoTipoPagamento: descTipo,
    numeroContrato: contractStr,
    numeroContratoPagamento: contractNum,
    contrato: contractStr,
    bbContractId: contractStr,
    corporateName: config.corporateName || 'ENGECEMA ENGENHARIA FOMENTO E TECNOLOGIA LTDA',
    companyCnpj: config.companyCnpj || '05368602000110',
    applicationId: config.applicationId || '306867',
    gxApplicationId: config.applicationId || '306867',
    applicationName: config.applicationName || 'GX PIX28 I99069',
    envStatus: config.envStatus || 'PRODUÇÃO ATIVA',
    endToEndId: customData.endToEndId || '',
    receivedAt: new Date().toISOString(),
    isTest: true,
    source: `Developers Banco do Brasil (Validação Produção App 306867 · Contrato ${contractStr})`,
  };

  saveWebhookEvent(testEvent);
  return testEvent;
}

// Inicializa eventos gravados em disco
setTimeout(initWebhookEventsFromDisk, 100);

// Caminho do arquivo de dados com suporte a GX_DATA_FILE do Render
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
    try {
      const defaultData = path.resolve(__dirname, '..', 'data', 'gx-data.json');
      if (fs.existsSync(defaultData)) {
        fs.copyFileSync(defaultData, custom);
      }
      return custom;
    } catch {}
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
    console.error('Erro ao ler gx-data.json:', e);
  }
  return { clients: [], movements: [], financialTransactions: [], launchPrice: '438819.34' };
}

function writeGxData(data) {
  try {
    const dataPath = getDataFilePath();
    const tmpPath = `${dataPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, dataPath);
  } catch (e) {
    console.error('Erro ao salvar gx-data.json:', e);
  }
}

// Escopos estritos e oficiais exigidos pelo Banco do Brasil para o aplicativo GX PIX28 I99069 (App 306867)
// APP PIX 28 intent 99069 · API vinculada: Pix (V2).
function sanitizeBBOAuthScope(rawScope) {
  if (!rawScope || rawScope === 'default' || rawScope === 'none') return '';
  return String(rawScope).trim();
}

// Solicita token OAuth 2.0 ao Banco do Brasil (Produção com mTLS ou Homologação/Testes sem mTLS)
// Timeout garantido de 15 segundos com retorno estruturado contendo status HTTP e JSON exato do BB
async function requestBBOAuthTokenDetailed(customScope, customCredentials = {}) {
  if (typeof customScope === 'object' && customScope !== null) {
    customCredentials = customScope;
    customScope = customCredentials.scope;
  }

  const config = getBBConfig();
  const environment = normalizeBBEnvironment(
    customCredentials?.environment || customCredentials?.env || customCredentials?.mode || config.env || 'production'
  );
  const isHomolog = environment === 'homologation';
  const oauthEndpoint = isHomolog ? BB_HM_OAUTH_URL : normalizeUrl(config.oauthUrl || BB_PROD_OAUTH_URL);
  const apiEndpoint = isHomolog ? BB_HM_API_URL : normalizeUrl(config.apiUrl || BB_PROD_API_URL);
  const pixApiEndpoint = resolvePixBaseUrl(isHomolog);

  // Credenciais de Cobrança são lidas estritamente de process.env (nunca aceitam override via body do navegador)
  const clientId = cleanEnvCredential(config.clientId);
  const clientSecret = cleanEnvCredential(config.clientSecret);
  const gwAppKey = sanitizeGwAppKey(
    customCredentials?.gwAppKey || config.gwAppKey || process.env.BB_PIX_GW_APP_KEY,
    true
  );

  const rawTargetScope = customScope !== undefined
    ? customScope
    : (customCredentials?.scope !== undefined
        ? customCredentials.scope
        : (config.scope || 'cob.write cob.read pix.write pix.read'));
  const cleanScope = typeof rawTargetScope === 'string' ? rawTargetScope.trim() : '';

  if (clientId.includes('@')) {
    const errMessage = `O Client ID informado ('${clientId}') é um e-mail inserido pelo preenchimento automático do navegador! O Client ID do Banco do Brasil deve ser a credencial gerada no Portal Developers BB.`;
    return {
      success: false,
      statusCode: 400,
      httpStatus: 400,
      access_token: '',
      scope: cleanScope,
      data: { error: 'invalid_client_id', error_description: errMessage },
      bbResponse: { error: 'invalid_client_id', error_description: errMessage },
      raw: errMessage,
      environment,
      oauthUrl: oauthEndpoint,
      apiUrl: apiEndpoint,
      pixApiUrl: pixApiEndpoint,
      mtlsUsed: !isHomolog,
      message: errMessage,
    };
  }

  if (!clientId || !clientSecret || !gwAppKey) {
    const errMessage = 'Credenciais BB_CLIENT_ID, BB_CLIENT_SECRET ou BB_GW_APP_KEY / BB_PIX_GW_APP_KEY não configuradas.';
    return {
      success: false,
      statusCode: 400,
      httpStatus: 400,
      access_token: '',
      scope: cleanScope,
      data: { error: 'missing_credentials', error_description: errMessage },
      bbResponse: { error: 'missing_credentials', error_description: errMessage },
      raw: errMessage,
      environment,
      oauthUrl: oauthEndpoint,
      apiUrl: apiEndpoint,
      pixApiUrl: pixApiEndpoint,
      mtlsUsed: !isHomolog,
      message: errMessage,
    };
  }

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  // Homologação: NÃO exige nem carrega o certificado mTLS de Produção
  const agent = createBBAgent({
    useMtls: !isHomolog,
    environment,
  });

  let postData = 'grant_type=client_credentials';
  if (cleanScope && cleanScope !== 'default' && cleanScope !== 'none') {
    postData += `&scope=${encodeURIComponent(cleanScope)}`;
  }

  const parsedUrl = new URL(oauthEndpoint);
  let requestPath = parsedUrl.pathname;
  if (parsedUrl.search) {
    requestPath += parsedUrl.search;
    if (gwAppKey && !parsedUrl.search.includes('gw-dev-app-key')) {
      requestPath += `&gw-dev-app-key=${encodeURIComponent(gwAppKey)}`;
    }
  } else if (gwAppKey) {
    requestPath += `?gw-dev-app-key=${encodeURIComponent(gwAppKey)}`;
  }

  const TIMEOUT_MS = 15000;

  const executeHttpsRequest = (agentToUse) => {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let req = null;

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
        const timeoutErr = new Error(
          `Tempo limite de 15s excedido aguardando resposta do servidor OAuth Banco do Brasil (${parsedUrl.hostname}).`
        );
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.statusCode = 504;
        if (req) {
          try {
            req.destroy(timeoutErr);
          } catch {}
        }
        finishReject(timeoutErr);
      }, TIMEOUT_MS);

      try {
        req = https.request(
          {
            hostname: parsedUrl.hostname,
            port: 443,
            path: requestPath,
            method: 'POST',
            agent: agentToUse,
            headers: {
              Authorization: `Basic ${credentials}`,
              'Content-Type': 'application/x-www-form-urlencoded',
              'Content-Length': Buffer.byteLength(postData),
              'gw-dev-app-key': gwAppKey,
              Accept: 'application/json, text/plain, */*',
              'User-Agent': 'GlobalExchange-PixV2/1.0',
            },
          },
          (res) => {
            let body = '';
            res.on('data', (chunk) => (body += chunk));
            res.on('end', () => {
              let parsedJson = null;
              try {
                parsedJson = body ? JSON.parse(body) : null;
              } catch {
                parsedJson = null;
              }
              finishResolve({
                statusCode: res.statusCode || 500,
                data: parsedJson,
                raw: body,
              });
            });
          }
        );

        req.setTimeout(TIMEOUT_MS, () => {
          const err = new Error(
            `Tempo limite de 15s excedido aguardando resposta do servidor OAuth Banco do Brasil (${parsedUrl.hostname}).`
          );
          err.code = 'ETIMEDOUT';
          err.statusCode = 504;
          try {
            req.destroy(err);
          } catch {}
          finishReject(err);
        });

        req.on('error', (err) => finishReject(err));
        req.write(postData);
        req.end();
      } catch (syncErr) {
        finishReject(syncErr);
      }
    });
  };

  try {
    let bbRes;
    try {
      bbRes = await executeHttpsRequest(agent);
    } catch (err) {
      if (
        !isHomolog &&
        err &&
        (err.code === 'UNABLE_TO_GET_ISSUER_CERT' ||
          err.code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' ||
          err.message?.includes('local issuer certificate'))
      ) {
        console.warn('[Pix BB] Recusa de emissor intermediário detectada em Produção. Executando fallback seguro...');
        const fallbackAgent = createBBAgent({ useMtls: true, environment: 'production' });
        bbRes = await executeHttpsRequest(fallbackAgent);
      } else {
        throw err;
      }
    }

    const statusCode = Number(bbRes.statusCode) || 500;
    const parsedData = bbRes.data;
    const rawBody = bbRes.raw || '';
    const ok = statusCode >= 200 && statusCode < 300 && Boolean(parsedData?.access_token);

    if (ok) {
      return {
        success: true,
        statusCode,
        httpStatus: statusCode,
        access_token: parsedData.access_token,
        token_type: parsedData.token_type || 'Bearer',
        expires_in: parsedData.expires_in ?? null,
        scope: parsedData.scope || cleanScope,
        data: parsedData,
        bbResponse: parsedData,
        raw: rawBody,
        environment,
        oauthUrl: oauthEndpoint,
        apiUrl: apiEndpoint,
        pixApiUrl: pixApiEndpoint,
        mtlsUsed: !isHomolog,
        message: isHomolog
          ? `Autenticação OAuth 2.0 em Homologação/Testes (${parsedUrl.hostname}) realizada com SUCESSO!`
          : 'Conexão mTLS e autenticação OAuth 2.0 com o Banco do Brasil realizada com SUCESSO!',
      };
    }

    const formattedError = formatBBErrorMessage(statusCode, rawBody || (parsedData ? JSON.stringify(parsedData) : ''));
    const exactBbPayload =
      parsedData ||
      (rawBody
        ? {
            httpStatus: statusCode,
            error: formattedError,
            rawPreview: rawBody.length > 600 ? rawBody.slice(0, 600) + '...' : rawBody,
          }
        : { httpStatus: statusCode, error: `HTTP ${statusCode}` });

    return {
      success: false,
      statusCode,
      httpStatus: statusCode,
      access_token: '',
      scope: cleanScope,
      data: exactBbPayload,
      bbResponse: exactBbPayload,
      raw: rawBody,
      environment,
      oauthUrl: oauthEndpoint,
      apiUrl: apiEndpoint,
      pixApiUrl: pixApiEndpoint,
      mtlsUsed: !isHomolog,
      message: formattedError,
    };
  } catch (err) {
    const statusCode = Number(err?.statusCode) || (err?.code === 'ETIMEDOUT' ? 504 : 502);
    const errMsg = err?.message || 'Erro de comunicação ao conectar ao Banco do Brasil.';
    const errorPayload = {
      error: err?.code || 'bb_connection_error',
      message: errMsg,
      httpStatus: statusCode,
    };
    return {
      success: false,
      statusCode,
      httpStatus: statusCode,
      access_token: '',
      scope: cleanScope,
      data: errorPayload,
      bbResponse: errorPayload,
      raw: errMsg,
      environment,
      oauthUrl: oauthEndpoint,
      apiUrl: apiEndpoint,
      pixApiUrl: pixApiEndpoint,
      mtlsUsed: !isHomolog,
      message: errMsg,
    };
  }
}

// Obtém token de acesso OAuth 2.0 do Banco do Brasil para API Pix (V2)
async function getBBAccessToken(customScope, customCredentials = {}) {
  const result = await requestBBOAuthTokenDetailed(customScope, customCredentials);
  if (result.success && result.access_token) {
    return result.access_token;
  }
  const err = new Error(result.message || `Falha OAuth BB (HTTP ${result.statusCode})`);
  err.statusCode = result.statusCode;
  err.bbResponse = result.bbResponse;
  throw err;
}

// Testa os escopos da aplicação configurada no BB Gateway da ENGECEMA
async function diagnoseBBOAuthScopes(customCredentials = {}) {
  const config = getBBConfig();

  const environment = normalizeBBEnvironment(
    customCredentials?.environment || customCredentials?.env || customCredentials?.mode || config.env || 'production'
  );
  const isHomolog = environment === 'homologation';
  const contractStr = config.numeroContrato || '99069';
  const appId = config.applicationId || '306867';
  const appName = config.applicationName || 'GX PIX28 I99069';
  const configuredScope = (customCredentials?.scope || config.scope || 'cob.write cob.read pix.write pix.read').trim();

  const scopesToTest = [
    {
      id: 'pix-v2-official',
      name: `${appName} · Pix (V2) Escopo Oficial (${configuredScope || 'cob.write cob.read pix.write pix.read'})`,
      scope: configuredScope || 'cob.write cob.read pix.write pix.read',
      apiName: 'Pix (V2)',
      contrato: contractStr,
      applicationId: appId,
    },
    ...(configuredScope !== 'cob.write cob.read pix.write pix.read'
      ? [{
          id: 'pix-v2-default',
          name: `${appName} · Pix (V2) Escopo Completo (cob.write cob.read pix.write pix.read)`,
          scope: 'cob.write cob.read pix.write pix.read',
          apiName: 'Pix (V2)',
          contrato: contractStr,
          applicationId: appId,
        }]
      : []),
    {
      id: 'pix-v2-read-write',
      name: `${appName} · Pix (V2) Transferência e Consulta (pix.write pix.read)`,
      scope: 'pix.write pix.read',
      apiName: 'Pix (V2)',
      contrato: contractStr,
      applicationId: appId,
    },
    {
      id: 'default',
      name: `Escopo Padrão da Aplicação BB ${appName} (${appId})`,
      scope: '',
      apiName: 'Pix (V2)',
      contrato: contractStr,
      applicationId: appId,
    },
  ];

  const results = [];
  let successfulScope = null;
  let successfulTokenSnippet = null;

  for (const item of scopesToTest) {
    try {
      const res = await requestBBOAuthTokenDetailed(item.scope, { environment });
      if (res.success && res.access_token) {
        const snippet = `${res.access_token.slice(0, 8)}...${res.access_token.slice(-6)}`;
        results.push({
          name: item.name,
          scope: item.scope,
          success: true,
          statusCode: res.statusCode,
          tokenSnippet: snippet,
        });
        if (successfulScope === null) {
          successfulScope = item.scope;
          successfulTokenSnippet = snippet;
        }
      } else {
        results.push({
          name: item.name,
          scope: item.scope,
          success: false,
          statusCode: res.statusCode,
          error: res.message,
          bbResponse: res.bbResponse,
        });
      }
    } catch (e) {
      results.push({ name: item.name, scope: item.scope, success: false, error: e.message });
    }
  }

  return {
    results,
    hasAnySuccess: Boolean(successfulTokenSnippet),
    hasAccessToken: Boolean(successfulTokenSnippet),
    successfulScope,
    successfulTokenSnippet,
    environment,
    oauthUrl: isHomolog ? BB_HM_OAUTH_URL : normalizeUrl(config.oauthUrl || BB_PROD_OAUTH_URL),
    pixApiUrl: resolvePixBaseUrl(isHomolog),
    mtlsUsed: !isHomolog,
    mtls: getMtlsDiagnostics({ environment }),
  };
}

// Geração padronizada de intenção de depósito via Pix Engecema (CNPJ 05.368.602/0001-10)
async function createBBCob(amount, txid, debtor) {
  const config = getBBConfig();
  const emv = generatePixCopiaECola(amount, txid);
  return {
    txid,
    valor: { original: Number(amount).toFixed(2) },
    chave: config.pixKey,
    pixCopiaECola: emv,
    status: 'ATIVA',
    api: 'PIX_V2',
  };
}

// Registra webhook no Banco do Brasil para a API Pix (V2) (Produção com mTLS ou Homologação sem mTLS, timeout 15s)
async function registerBBWebhookUrl(webhookUrl, customContract, options = {}) {
  const config = getBBConfig();
  const environment = normalizeBBEnvironment(options?.environment || options?.env || config.env || 'production');
  const isHomolog = environment === 'homologation';
  const oauthEndpoint = isHomolog ? BB_HM_OAUTH_URL : normalizeUrl(config.oauthUrl || BB_PROD_OAUTH_URL);
  const pixApiEndpoint = resolvePixBaseUrl(isHomolog);
  const rawPixGwKey = cleanEnvCredential(process.env.BB_PIX_GW_APP_KEY || '');
  const preferPixKey = options?.preferPixGwAppKey !== false;
  const gwAppKey = sanitizeGwAppKey(
    options?.gwAppKey ||
      (preferPixKey
        ? (rawPixGwKey || process.env.BB_GW_APP_KEY || config.gwAppKey)
        : (process.env.BB_GW_APP_KEY || rawPixGwKey || config.gwAppKey)),
    true
  );

  const targetScope = options?.scope !== undefined ? options.scope : 'webhook.write';
  const rawPixKey = String(
    options?.pixKey ||
      cleanEnvTrimmed(process.env.BB_PIX_KEY || process.env.CHAVE_PIX || '') ||
      config.pixKey ||
      '05368602000110'
  ).trim();
  const digitsOnlyPix = rawPixKey.replace(/\D/g, '');
  const isFormattedTaxDoc =
    !rawPixKey.includes('@') &&
    !rawPixKey.startsWith('+') &&
    /[./-]/.test(rawPixKey) &&
    (digitsOnlyPix.length === 11 || digitsOnlyPix.length === 14);
  const cleanTargetPixKey = isFormattedTaxDoc
    ? digitsOnlyPix
    : (rawPixKey.replace(/[^\w.@+-]/g, '') || '05368602000110');

  const officialPixEndpoint = isHomolog
    ? pixApiEndpoint
    : (pixApiEndpoint.includes('api-pix.bb.com.br') ? pixApiEndpoint : BB_PROD_PIX_BASE_URL);

  const useExactPixKeyEndpoint = options?.exactPixKeyEndpoint !== false;
  const bankWebhookEndpoint = useExactPixKeyEndpoint
    ? `${officialPixEndpoint}/webhook/${encodeURIComponent(cleanTargetPixKey)}`
    : resolveBBWebhooksEndpoint(
        isHomolog,
        process.env.BB_WEBHOOKS_URL,
        officialPixEndpoint,
        config.pixKey
      );

  if (!gwAppKey) {
    const missingKeyErr = new Error('Chave de aplicação (BB_PIX_GW_APP_KEY / BB_GW_APP_KEY) não configurada.');
    missingKeyErr.statusCode = 400;
    missingKeyErr.httpStatus = 400;
    missingKeyErr.endpoint = bankWebhookEndpoint;
    missingKeyErr.oauthUrl = oauthEndpoint;
    missingKeyErr.pixApiUrl = pixApiEndpoint;
    missingKeyErr.pixBaseUrl = pixApiEndpoint;
    missingKeyErr.mtlsUsed = !isHomolog;
    missingKeyErr.bbResponse = { error: 'missing_gw_app_key', message: missingKeyErr.message };
    throw missingKeyErr;
  }

  const tokenResult = await requestBBOAuthTokenDetailed(targetScope, { environment, gwAppKey });
  if (!tokenResult.success || !tokenResult.access_token) {
    const err = new Error(tokenResult.message || `Falha OAuth BB (HTTP ${tokenResult.httpStatus || 401})`);
    err.statusCode = tokenResult.httpStatus || 401;
    err.httpStatus = tokenResult.httpStatus || 401;
    err.bbResponse = tokenResult.bbResponse;
    err.environment = environment;
    err.oauthUrl = oauthEndpoint;
    err.pixApiUrl = pixApiEndpoint;
    err.pixBaseUrl = pixApiEndpoint;
    err.endpoint = bankWebhookEndpoint;
    err.scope = targetScope || tokenResult.scope;
    err.mtlsUsed = !isHomolog;
    throw err;
  }

  const token = tokenResult.access_token;
  const agent = createBBAgent({ useMtls: !isHomolog, environment });
  const contractStr = normalizeBBContractNumber(customContract || config.numeroContrato || '99069');
  const contractNum = parseInt(contractStr, 10);

  const rawCandidate = String(webhookUrl || config.webhookCallbackUrl || getCanonicalWebhookCallbackUrl()).trim();
  let cleanCandidate = sanitizeWebhookCallbackUrl(rawCandidate);

  // Anexa automaticamente ?token=${BB_WEBHOOK_SECRET} apenas quando explicitamente solicitado (exactWebhookUrl: false)
  const webhookSecret = getBBWebhookSecret();
  const useExactWebhookUrl = options?.exactWebhookUrl !== false;
  const shouldAttachToken = Boolean(webhookSecret && !useExactWebhookUrl);
  if (shouldAttachToken) {
    try {
      const parsedCallback = new URL(cleanCandidate);
      parsedCallback.searchParams.delete('secret');
      parsedCallback.searchParams.set('token', webhookSecret);
      cleanCandidate = parsedCallback.toString();
    } catch {
      const separator = cleanCandidate.includes('?') ? '&' : '?';
      cleanCandidate = `${cleanCandidate}${separator}token=${encodeURIComponent(webhookSecret)}`;
    }
  }

  const EXCLUSIVE_BB_WEBHOOK_URL = cleanCandidate;

  // Corpo oficial exigido pelo endpoint PUT /pix/v2/webhook/{chave}
  const payload = {
    webhookUrl: EXCLUSIVE_BB_WEBHOOK_URL,
  };
  const postData = JSON.stringify(payload);

  const TIMEOUT_MS = 15000;
  try {
    const parsedUrl = new URL(bankWebhookEndpoint);
    parsedUrl.searchParams.set('gw-dev-app-key', gwAppKey);
    const requestPath = `${parsedUrl.pathname}${parsedUrl.search}`;

    const res = await new Promise((resolve, reject) => {
      let settled = false;
      let req = null;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const timeoutErr = new Error('Tempo limite de 15s excedido ao registrar webhook no Banco do Brasil.');
        timeoutErr.statusCode = 504;
        timeoutErr.httpStatus = 504;
        timeoutErr.endpoint = bankWebhookEndpoint;
        timeoutErr.pixApiUrl = pixApiEndpoint;
        timeoutErr.pixBaseUrl = pixApiEndpoint;
        timeoutErr.bbResponse = { error: 'ETIMEDOUT', message: timeoutErr.message };
        try { req?.destroy(timeoutErr); } catch {}
        reject(timeoutErr);
      }, TIMEOUT_MS);

      const doneResolve = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      const doneReject = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      };

      req = https.request(
        {
          hostname: parsedUrl.hostname,
          port: 443,
          path: requestPath,
          method: 'PUT',
          agent,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData),
            Accept: 'application/json',
          },
        },
        (r) => {
          let body = '';
          r.on('data', (chunk) => (body += chunk));
          r.on('end', () => {
            let parsedJson = null;
            try { parsedJson = body ? JSON.parse(body) : null; } catch {}
            const statusCode = Number(r.statusCode) || 500;
            const exactBbResponse =
              parsedJson !== null
                ? parsedJson
                : (body ? { httpStatus: statusCode, raw: body } : { httpStatus: statusCode, status: statusCode === 201 ? 'Created' : statusCode === 204 ? 'No Content' : 'OK' });

            if (statusCode >= 200 && statusCode < 300) {
              doneResolve({
                success: true,
                statusCode,
                httpStatus: statusCode,
                environment,
                oauthUrl: oauthEndpoint,
                pixApiUrl: pixApiEndpoint,
                pixBaseUrl: pixApiEndpoint,
                mtlsUsed: !isHomolog,
                endpoint: bankWebhookEndpoint,
                pixKey: cleanTargetPixKey,
                scope: targetScope || tokenResult.scope || 'webhook.write',
                webhookUrl: EXCLUSIVE_BB_WEBHOOK_URL,
                callbackUrl: shouldAttachToken ? maskWebhookSecretInUrl(EXCLUSIVE_BB_WEBHOOK_URL) : EXCLUSIVE_BB_WEBHOOK_URL,
                requestPayload: payload,
                tokenAttached: shouldAttachToken,
                bbResponse: exactBbResponse,
                body,
                numeroContrato: contractStr,
                numeroContratoPagamento: contractNum,
                contrato: contractStr,
                bbContractId: contractStr,
                identificador: contractStr,
                webhookIdentificador: contractStr,
                applicationId: config.applicationId || '306867',
                gxApplicationId: config.applicationId || '306867',
                applicationName: config.applicationName || 'GX PIX28 I99069',
              });
            } else {
              const err = new Error(`HTTP ${statusCode} no endpoint ${bankWebhookEndpoint}: ${formatBBErrorMessage(statusCode, body)}`);
              err.statusCode = statusCode;
              err.httpStatus = statusCode;
              err.endpoint = bankWebhookEndpoint;
              err.bbResponse = parsedJson !== null ? parsedJson : (body ? { httpStatus: statusCode, raw: body } : { httpStatus: statusCode });
              err.environment = environment;
              err.oauthUrl = oauthEndpoint;
              err.pixApiUrl = pixApiEndpoint;
              err.pixBaseUrl = pixApiEndpoint;
              err.pixKey = cleanTargetPixKey;
              err.scope = targetScope || tokenResult.scope;
              err.mtlsUsed = !isHomolog;
              doneReject(err);
            }
          });
        }
      );
      req.setTimeout(TIMEOUT_MS, () => {
        const timeoutErr = new Error('Tempo limite de 15s excedido ao registrar webhook no Banco do Brasil.');
        timeoutErr.statusCode = 504;
        timeoutErr.httpStatus = 504;
        timeoutErr.endpoint = bankWebhookEndpoint;
        timeoutErr.pixApiUrl = pixApiEndpoint;
        timeoutErr.pixBaseUrl = pixApiEndpoint;
        timeoutErr.bbResponse = { error: 'ETIMEDOUT', message: timeoutErr.message };
        try { req.destroy(timeoutErr); } catch {}
        doneReject(timeoutErr);
      });
      req.on('error', (err) => {
        err.statusCode = err.statusCode || 502;
        err.httpStatus = err.statusCode;
        err.endpoint = bankWebhookEndpoint;
        err.pixApiUrl = pixApiEndpoint;
        err.pixBaseUrl = pixApiEndpoint;
        err.bbResponse = err.bbResponse || { error: err.code || 'network_error', message: err.message };
        doneReject(err);
      });
      req.write(postData);
      req.end();
    });

    return res;
  } catch (e) {
    if (!e.environment) e.environment = environment;
    if (!e.oauthUrl) e.oauthUrl = oauthEndpoint;
    if (!e.pixApiUrl) e.pixApiUrl = pixApiEndpoint;
    if (!e.pixBaseUrl) e.pixBaseUrl = pixApiEndpoint;
    if (!e.endpoint) e.endpoint = bankWebhookEndpoint;
    if (e.mtlsUsed === undefined) e.mtlsUsed = !isHomolog;
    throw e;
  }
}

// Etapa 2A no Webhook Pix V2 (/api/webhook/pix · App 306867 · Contrato 99069):
// Localiza ordem de saque em AGUARDANDO_COMPENSACAO_SPI, grava inboundEndToEndId oficial de entrada
// e adquire trava atômica para disparar o repasse automático pela API Pagamentos em Lote v1 (App 300132).
async function claimWithdrawalOnInboundPix(pixItem = {}) {
  const rawE2E = String(
    pixItem.endToEndId ||
      pixItem.e2eid ||
      pixItem.e2eId ||
      pixItem.e2e ||
      pixItem.endToEnd ||
      ''
  ).trim();
  const rawTxid = String(pixItem.txid || '').trim();
  if (!rawE2E && !rawTxid) {
    return { matched: false };
  }

  // Não intercepta depósitos Pix associados a cobranças ativas em memória
  if (rawTxid && charges.has(rawTxid)) {
    return { matched: false, isDepositCharge: true };
  }

  const paidAt = pixItem.horario || new Date().toISOString();
  const amountVal = parseFloat(pixItem.valor || pixItem.amount || 0);

  return withGxDataLock(async () => {
    const data = readGxData();
    if (!Array.isArray(data.movements) || data.movements.length === 0) {
      return { matched: false };
    }

    const isOutgoingWithdrawalMov = (m) => {
      const movType = String(m?.type || '').toUpperCase();
      return (
        movType.includes('SAQUE') ||
        movType.includes('TRANSFERÊNCIA') ||
        movType.includes('TRANSFERENCIA') ||
        m?.destinationType === 'pix' ||
        m?.destinationType === 'bb_account'
      );
    };

    // 1. Correspondência direta por TXID / ID / externalTxid / inboundEndToEndId / endToEndId
    let mov = data.movements.find((m) => {
      if (!isOutgoingWithdrawalMov(m)) return false;
      const e2eMatch =
        rawE2E &&
        ((m.inboundEndToEndId && String(m.inboundEndToEndId).trim().toLowerCase() === rawE2E.toLowerCase()) ||
          (m.endToEndId && String(m.endToEndId).trim().toLowerCase() === rawE2E.toLowerCase()));
      const txidMatch =
        rawTxid &&
        (m.txid === rawTxid || m.id === rawTxid || m.externalTxid === rawTxid);
      return Boolean(e2eMatch || txidMatch);
    });

    // 2. Fallback seguro por valor exato quando a Global Exchange envia Pix de entrada sem TXID correspondente
    if (!mov && Number.isFinite(amountVal) && amountVal > 0) {
      const candidates = data.movements.filter((m) => {
        if (!isOutgoingWithdrawalMov(m)) return false;
        const st = String(m.status || '').toUpperCase();
        const bst = String(m.bankStatus || '').toUpperCase();
        const awaitingInbound =
          (st === 'AGUARDANDO_COMPENSACAO_SPI' || st === 'PENDENTE_LIBERACAO_BB') &&
          !m.numeroRequisicao &&
          !m.bbPagamentosProtocol &&
          !m.inboundEndToEndId &&
          m.loteDispatchState !== 'DISPATCHING' &&
          m.loteDispatchState !== 'DISPATCHED' &&
          st !== 'ESTORNADO' &&
          st !== 'CANCELADO' &&
          bst !== 'ESTORNADO_CUSTODIA' &&
          st !== 'CONCLUIDO';
        if (!awaitingInbound) return false;
        return Math.abs(Number(m.value) - amountVal) < 0.01;
      });
      if (candidates.length > 0) {
        // FIFO: ordem pendente mais antiga com o mesmo valor
        mov = candidates[candidates.length - 1];
      }
    }

    if (!mov) {
      return { matched: false };
    }

    const st = String(mov.status || '').toUpperCase();
    const bst = String(mov.bankStatus || '').toUpperCase();
    const effectiveInboundE2E = rawE2E || mov.inboundEndToEndId || '';

    if (st === 'ESTORNADO' || st === 'CANCELADO' || bst === 'ESTORNADO_CUSTODIA') {
      return {
        matched: true,
        action: 'IGNORED_REFUNDED',
        status: mov.status,
        txid: mov.txid || mov.id,
        inboundEndToEndId: effectiveInboundE2E,
      };
    }

    const alreadySettled =
      st === 'CONCLUIDO' ||
      bst === 'CONCLUIDO' ||
      st === 'CONCLUIDO_PAGO_BB' ||
      bst === 'CONCLUIDO_PAGO_BB' ||
      st === 'CONFIRMADO' ||
      st === 'LIQUIDADO_BANCO_DO_BRASIL' ||
      bst === 'LIQUIDADO_BANCO_DO_BRASIL';

    if (alreadySettled) {
      if (effectiveInboundE2E) processedPaymentIds.add(effectiveInboundE2E);
      if (mov.txid) processedPaymentIds.add(mov.txid);
      const dupEvent = {
        id: crypto.randomUUID ? crypto.randomUUID() : `ev_${Date.now()}`,
        endToEndId: effectiveInboundE2E,
        inboundEndToEndId: effectiveInboundE2E,
        txid: mov.txid || mov.id,
        amount: Number.isFinite(amountVal) && amountVal > 0 ? amountVal : Number(mov.value || 0),
        paidAt: mov.settledAt || paidAt,
        tipo: 'SAQUE_PIX_WEBHOOK_DUPLICADO',
        tipoEvento: 'PIX',
        evento: 'PIX',
        receivedAt: new Date().toISOString(),
        status: 'CONCLUIDO',
        note: 'Notificação webhook idempotente para saque já concluído.',
      };
      saveWebhookEvent(dupEvent);
      return {
        matched: true,
        action: 'ALREADY_SETTLED',
        settled: true,
        alreadySettled: true,
        status: 'CONCLUIDO',
        txid: mov.txid || mov.id,
        endToEndId: mov.endToEndId || effectiveInboundE2E,
        inboundEndToEndId: effectiveInboundE2E,
        eventRecord: dupEvent,
      };
    }

    // Se o repasse pela API Pagamentos em Lote (App 300132) já está em curso ou já gerou numeroRequisicao:
    // evita disparo duplicado; se a notificação corresponder explicitamente ao E2E final ou estado PAGO/EFETIVADO, conclui.
    const alreadyDispatched = Boolean(
      mov.numeroRequisicao ||
      mov.bbPagamentosProtocol ||
      mov.loteDispatchState === 'DISPATCHED' ||
      mov.loteDispatchState === 'DISPATCHING'
    );

    if (alreadyDispatched) {
      const incomingState = String(pixItem.estadoPagamento || pixItem.textoEstado || '').trim().toUpperCase();
      const matchesOutboundE2E = Boolean(
        rawE2E &&
        mov.endToEndId &&
        String(mov.endToEndId).trim().toLowerCase() === rawE2E.toLowerCase()
      );
      if (matchesOutboundE2E || incomingState === 'PAGO' || incomingState === 'EFETIVADO') {
        mov.status = 'CONCLUIDO';
        mov.bankStatus = 'CONCLUIDO';
        if (rawE2E) mov.endToEndId = rawE2E;
        mov.settledAt = paidAt;
        mov.updatedAt = new Date().toISOString();
        mov.bbStateDetail = `CONCLUIDO · Repasse liquidado e confirmado (E2E final ${mov.endToEndId || rawE2E || 'N/I'})`;
        mov.note = mov.bbStateDetail;
        writeGxData(data);
        return {
          matched: true,
          action: 'SETTLED_OUTBOUND',
          settled: true,
          txid: mov.txid || mov.id,
          endToEndId: mov.endToEndId || rawE2E,
        };
      }

      const idempEvent = {
        id: crypto.randomUUID ? crypto.randomUUID() : `ev_${Date.now()}`,
        endToEndId: effectiveInboundE2E,
        inboundEndToEndId: effectiveInboundE2E,
        numeroRequisicao: mov.numeroRequisicao || mov.bbPagamentosProtocol,
        identificadorPagamento: mov.identificadorPagamento || mov.bbPagamentosIdentificador,
        txid: mov.txid || mov.id,
        amount: Number.isFinite(amountVal) && amountVal > 0 ? amountVal : Number(mov.value || 0),
        paidAt,
        tipo: 'SAQUE_PIX_V2_ENTRADA_JA_DESPACHADA',
        tipoEvento: 'PIX',
        evento: 'PIX',
        receivedAt: new Date().toISOString(),
        status: 'PROCESSANDO_LOTE_BB',
        note: `Notificação idempotente: entrada Pix V2 já acionou Pagamentos em Lote (Req: ${mov.numeroRequisicao || mov.bbPagamentosProtocol || 'em curso'}).`,
      };
      saveWebhookEvent(idempEvent);
      return {
        matched: true,
        action: 'ALREADY_DISPATCHED',
        txid: mov.txid || mov.id,
        inboundEndToEndId: effectiveInboundE2E,
        numeroRequisicao: mov.numeroRequisicao || mov.bbPagamentosProtocol,
        eventRecord: idempEvent,
      };
    }

    // Trava atômica para disparar Pagamentos em Lote v1 (App 300132) uma única vez
    const nowIso = new Date().toISOString();
    mov.inboundEndToEndId = effectiveInboundE2E || mov.inboundEndToEndId;
    if (rawTxid && rawTxid !== mov.txid) {
      mov.externalTxid = mov.externalTxid || rawTxid;
    }
    mov.inboundPaidAt = paidAt;
    mov.inboundPixPayload = pixItem;
    mov.loteDispatchState = 'DISPATCHING';
    mov.loteDispatchStartedAt = nowIso;
    mov.status = 'AGUARDANDO_COMPENSACAO_SPI';
    mov.bankStatus = 'DISPARANDO_PAGAMENTOS_LOTE_V1';
    mov.updatedAt = nowIso;
    mov.errorDetail = undefined;
    mov.bbStateDetail = `Entrada Pix V2 confirmada no Contrato 99069 (E2E entrada: ${effectiveInboundE2E || 'N/I'}). Disparando repasse automático via Pagamentos em Lote v1 (App 300132)...`;
    mov.note = mov.bbStateDetail;

    if (Array.isArray(data.ledger)) {
      const ledgerEntry = data.ledger.find((l) => l.txid && (l.txid === mov.txid || l.txid === mov.id));
      if (ledgerEntry) {
        ledgerEntry.status = `Entrada Pix V2 confirmada (E2E ${effectiveInboundE2E || 'N/I'}) · Repassando ao cliente`;
      }
    }

    writeGxData(data);

    if (effectiveInboundE2E) processedPaymentIds.add(effectiveInboundE2E);

    return {
      matched: true,
      action: 'DISPATCH_PAGAMENTOS_LOTE',
      txid: mov.txid || mov.id,
      inboundEndToEndId: effectiveInboundE2E,
      movSnapshot: { ...mov },
      paidAt,
      amount: Number.isFinite(amountVal) && amountVal > 0 ? amountVal : Number(mov.value || 0),
    };
  });
}

// Mantém compatibilidade de assinatura para chamadas diretas de baixa por E2E final
async function settleWithdrawalByEndToEndId(pixItem = {}) {
  const claim = await claimWithdrawalOnInboundPix(pixItem);
  if (!claim?.matched) return { matched: false, settled: false };
  if (claim.action === 'DISPATCH_PAGAMENTOS_LOTE') {
    const { dispatchPagamentosLotePixTransfer } = require('./pagamentosService');
    const dispatchRes = await dispatchPagamentosLotePixTransfer({
      txid: claim.txid,
      inboundEndToEndId: claim.inboundEndToEndId,
      movement: claim.movSnapshot,
    });
    return {
      matched: true,
      settled: Boolean(dispatchRes?.isSettledInBB),
      dispatched: Boolean(dispatchRes?.success),
      txid: claim.txid,
      inboundEndToEndId: claim.inboundEndToEndId,
      numeroRequisicao: dispatchRes?.numeroRequisicao,
      identificadorPagamento: dispatchRes?.identificadorPagamento,
      endToEndId: dispatchRes?.endToEndId || claim.inboundEndToEndId,
      dispatchResult: dispatchRes,
    };
  }
  return claim;
}

// Processa notificação recebida de Pix (do Webhook oficial do BB App 306867 · Contrato 99069) com proteção Anti-Replay
// Se corresponder a um saque aguardando compensação SPI, registra o endToEndId de entrada e dispara automaticamente Pagamentos em Lote v1 (App 300132).
async function processIncomingPixNotification(pixItem) {
  const claim = await claimWithdrawalOnInboundPix(pixItem);
  if (claim?.matched) {
    if (claim.action === 'DISPATCH_PAGAMENTOS_LOTE') {
      const { dispatchPagamentosLotePixTransfer } = require('./pagamentosService');
      let dispatchRes = null;
      try {
        dispatchRes = await dispatchPagamentosLotePixTransfer({
          txid: claim.txid,
          inboundEndToEndId: claim.inboundEndToEndId,
          movement: claim.movSnapshot,
        });
      } catch (err) {
        dispatchRes = {
          success: false,
          status: 'ERRO_BB',
          message: err?.message || 'Falha ao disparar Pagamentos em Lote v1 no Webhook.',
        };
      }

      const ev = {
        id: crypto.randomUUID ? crypto.randomUUID() : `ev_${Date.now()}`,
        endToEndId: dispatchRes?.endToEndId || claim.inboundEndToEndId,
        inboundEndToEndId: claim.inboundEndToEndId,
        txid: claim.txid,
        numeroRequisicao: dispatchRes?.numeroRequisicao || undefined,
        identificadorPagamento: dispatchRes?.identificadorPagamento || undefined,
        amount: claim.amount,
        paidAt: claim.paidAt,
        payerName: claim.movSnapshot?.clientName || pixItem.pagador?.nome || 'Global Exchange -> Cliente',
        tipo: 'PIX_V2_ENTRADA_REPASSE_AUTOMATICO',
        tipoEvento: 'PIX',
        evento: 'PIX',
        applicationId: '306867',
        gxApplicationId: '306867',
        pagamentosApplicationId: '300132',
        receivedAt: new Date().toISOString(),
        status: dispatchRes?.status || (dispatchRes?.success ? 'AGUARDANDO_COMPENSACAO_SPI' : 'ERRO_BB'),
        note: dispatchRes?.message || `Entrada Pix V2 (E2E ${claim.inboundEndToEndId}) disparou Pagamentos em Lote v1.`,
      };
      saveWebhookEvent(ev);
      return ev;
    }

    if (claim.eventRecord) {
      return claim.eventRecord;
    }

    const handledEv = {
      id: crypto.randomUUID ? crypto.randomUUID() : `ev_${Date.now()}`,
      endToEndId: claim.endToEndId || claim.inboundEndToEndId || '',
      inboundEndToEndId: claim.inboundEndToEndId || '',
      numeroRequisicao: claim.numeroRequisicao || undefined,
      txid: claim.txid,
      amount: Number(pixItem?.valor || pixItem?.amount || 0),
      paidAt: pixItem?.horario || new Date().toISOString(),
      tipo: 'SAQUE_PIX_WEBHOOK_PROCESSADO',
      tipoEvento: 'PIX',
      evento: 'PIX',
      receivedAt: new Date().toISOString(),
      status: claim.status || 'CONCLUIDO',
    };
    saveWebhookEvent(handledEv);
    return handledEv;
  }

  const config = getBBConfig();
  const contractStr = normalizeBBContractNumber(config.numeroContrato || '99069');
  const endToEndId = pixItem.endToEndId || pixItem.e2eid || pixItem.e2eId || pixItem.e2e || '';
  const txid = pixItem.txid || '';
  const amount = parseFloat(pixItem.valor || pixItem.amount || 0);
  const paidAt = pixItem.horario || new Date().toISOString();
  const payerName = pixItem.pagador?.nome || pixItem.infoPagador || 'Cliente Banco do Brasil';
  const payerDoc = pixItem.pagador?.cpf || pixItem.pagador?.cnpj || '';

  const webhookEvento = 'PIX';
  const webhookIdentificador = contractStr;

  // Blindagem Anti-Replay: Se a transação já foi processada anteriormente, não duplica créditos
  const dedupeKey = endToEndId || txid;
  if (dedupeKey && processedPaymentIds.has(dedupeKey)) {
    console.warn(`[Segurança Webhook BB] Replay Attack neutralizado: transação Pix ${dedupeKey} já foi processada anteriormente.`);
    const dupEvent = {
      id: crypto.randomUUID ? crypto.randomUUID() : `ev_${Date.now()}`,
      endToEndId,
      txid,
      amount,
      paidAt,
      payerName,
      payerDoc,
      tipo: 'PIX_RECEBIDO_DUPLICADO',
      tipoEvento: webhookEvento,
      evento: webhookEvento,
      identificador: webhookIdentificador,
      webhookIdentificador,
      webhookEvento,
      numeroContrato: contractStr,
      numeroContratoPagamento: parseInt(contractStr, 10),
      contrato: contractStr,
      bbContractId: contractStr,
      applicationId: config.applicationId || '306867',
      gxApplicationId: config.applicationId || '306867',
      receivedAt: new Date().toISOString(),
      status: 'DUPLICADO_IGNORADO',
      note: 'Transação repetida neutralizada pela proteção contra ataques de repetição (Anti-Replay).',
    };
    saveWebhookEvent(dupEvent);
    return dupEvent;
  }

  if (dedupeKey) processedPaymentIds.add(dedupeKey);
  if (txid) processedPaymentIds.add(txid);
  if (endToEndId) processedPaymentIds.add(endToEndId);

  const eventRecord = {
    id: crypto.randomUUID ? crypto.randomUUID() : `ev_${Date.now()}`,
    endToEndId,
    txid,
    amount,
    paidAt,
    payerName,
    payerDoc,
    tipo: 'PIX_RECEBIDO',
    tipoEvento: webhookEvento,
    evento: webhookEvento,
    identificador: webhookIdentificador,
    webhookIdentificador,
    webhookEvento,
    numeroContrato: contractStr,
    numeroContratoPagamento: parseInt(contractStr, 10),
    contrato: contractStr,
    bbContractId: contractStr,
    applicationId: config.applicationId || '306867',
    gxApplicationId: config.applicationId || '306867',
    receivedAt: new Date().toISOString(),
    status: 'LIQUIDADO_BANCO_DO_BRASIL',
  };

  saveWebhookEvent(eventRecord);

  // Atualiza cobrança em memória se existir
  if (txid && charges.has(txid)) {
    const c = charges.get(txid);
    c.status = 'CONCLUIDA';
    c.paidAt = paidAt;
    c.endToEndId = endToEndId;
    c.paidAmount = amount;
    c.numeroContrato = contractStr;
    c.numeroContratoPagamento = parseInt(contractStr, 10);
  }

  // Credita no gx-data.json com consistência contábil rigorosa
  try {
    await withGxDataLock(async () => {
      const data = readGxData();
      const charge = txid ? charges.get(txid) : null;
      const clientEmail = (charge?.clientEmail || '').trim().toLowerCase();

      // Se temos o cliente associado à intenção de depósito na Global Exchange, credita a conta
      if (clientEmail && amount > 0) {
        if (!data.clients) data.clients = [];
        const client = data.clients.find((c) => (c.email || '').toLowerCase().trim() === clientEmail);
        if (client) {
          client.walletBalance = (client.walletBalance || 0) + amount;
          client.balanceBrl = (client.balanceBrl || 0) + amount;
          client.updatedAt = new Date().toISOString();
        }

        if (!data.brlBalances) data.brlBalances = {};
        if (!data.usdtBalances) data.usdtBalances = {};
        data.brlBalances[clientEmail] = (data.brlBalances[clientEmail] || 0) + amount;
        const usdBrlRate = Number(data.usdBrlRate) || 5.43;
        data.usdtBalances[clientEmail] = Number((data.brlBalances[clientEmail] / usdBrlRate).toFixed(2));

        data.movements = data.movements || [];
        data.movements.unshift({
          id: txid || (crypto.randomUUID ? crypto.randomUUID() : `mov_${Date.now()}`),
          txid: txid || `0x${crypto.randomBytes(16).toString('hex')}`,
          clientId: clientEmail,
          clientEmail,
          clientName: payerName || client?.name || clientEmail,
          type: 'DEPÓSITO PIX',
          description: `Depósito via Webhook Banco do Brasil (Contrato ${contractStr}${endToEndId ? ` · EndToEnd: ${endToEndId.slice(0, 16)}...` : txid ? ` · TXID: ${txid}` : ''})`,
          value: amount,
          currency: 'BRL',
          status: 'CONFIRMADO',
          endToEndId,
          numeroContrato: contractStr,
          createdAt: paidAt,
        });

        data.ledger = data.ledger || [];
        data.ledger.unshift({
          id: `LEDGER-DEP-${Date.now()}`,
          type: 'Depósito Pix BB',
          counterparty: `${payerName || 'Banco do Brasil'} -> Custódia Engecema`,
          amountGx: 0,
          amountBrl: amount,
          amountUsdt: Number((amount / usdBrlRate).toFixed(2)),
          txid: txid || endToEndId,
          timestamp: new Date().toLocaleString('pt-BR'),
          status: 'Liquidado via Pix BB',
          beneficiaryEmail: clientEmail,
          notes: `Depósito via Webhook BB (Contrato ${contractStr}${endToEndId ? ` · EndToEnd: ${endToEndId.slice(0, 16)}...` : txid ? ` · TXID: ${txid}` : ''})`,
        });

        writeGxData(data);
      }
    });
  } catch (err) {
    console.error('Erro ao atualizar gx-data.json pelo webhook:', err);
  }

  return eventRecord;
}

// ETAPA 1 DO SAQUE EM DUAS ETAPAS:
// Registra a ordem no banco de dados (data/gx-data.json) com os dados do favorecido, valor, TXID e status AGUARDANDO_COMPENSACAO_SPI,
// reservando atomicamente o saldo do cliente na Global Exchange.
// NÃO dispara a API Pagamentos em Lote neste momento — aguarda a confirmação de entrada via Webhook Pix V2 (App 306867 · Contrato 99069).
async function executeBBPixTransfer({
  amount,
  clientEmail,
  clientName,
  destinationType, // 'pix' | 'bb_account'
  pixKey,
  pixKeyType,
  bankAgency,
  bankAccount,
  accountDigit,
  recipientName,
  recipientDoc,
  existingTxid,
  skipDebit = false,
}) {
  const numAmount = Number(Number(amount).toFixed(2));
  if (!Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000000) {
    return { success: false, statusCode: 400, httpStatus: 400, error: 'Valor de transferência inválido ou fora do limite operacional permitido.' };
  }

  const effectiveDestType = String(destinationType || 'pix').trim().toLowerCase();
  const { inferPixKeyDescriptor, resolveClientOriginMetadata } = require('./pagamentosService');

  let normalizedPixKey = pixKey ? String(pixKey).trim() : undefined;
  let normalizedPixKeyType = pixKeyType ? String(pixKeyType).trim() : undefined;
  if (effectiveDestType !== 'bb_account') {
    const keyInfo = inferPixKeyDescriptor(pixKey, pixKeyType);
    if (!keyInfo.valid) {
      return { success: false, statusCode: 400, httpStatus: 400, error: keyInfo.error };
    }
    normalizedPixKey = keyInfo.normalizedKey;
    normalizedPixKeyType = keyInfo.keyType;
  } else if (!bankAgency || !bankAccount) {
    return { success: false, statusCode: 400, httpStatus: 400, error: 'Informe a Agência e Conta Corrente do Banco do Brasil.' };
  }

  const txid = (existingTxid && String(existingTxid).trim()) || `0x${crypto.randomBytes(16).toString('hex')}`;
  const now = new Date();
  const nowIso = now.toISOString();
  const config = getBBConfig();

  const reserveResult = await withGxDataLock(async () => {
    try {
      const data = readGxData();
      const cleanEmail = String(clientEmail || '').trim().toLowerCase();
      if (!cleanEmail) {
        return { ok: false, statusCode: 400, error: 'E-mail do titular é obrigatório para reserva de saque.' };
      }

      if (!data.brlBalances) data.brlBalances = {};
      if (!data.usdtBalances) data.usdtBalances = {};
      if (!Array.isArray(data.clients)) data.clients = [];
      if (!Array.isArray(data.ledger)) data.ledger = [];
      if (!Array.isArray(data.movements)) data.movements = [];

      const existingMov = data.movements.find((m) => m.txid === txid || m.id === txid);
      if (existingMov) {
        return { ok: true, alreadyReserved: true, movement: existingMov };
      }

      const isGeoni =
        cleanEmail.includes('geoni') ||
        cleanEmail.includes('matos') ||
        cleanEmail === 'geonimatos31@hotmail.com' ||
        cleanEmail === 'geonimatos31@gmail.com';
      const geoniEmails = [
        'geonimatos31@hotmail.com',
        'geonimatos31@gmail.com',
        'geonicesar31@hotmail.com',
      ];

      const clientRec = data.clients.find((c) => (c.email || '').toLowerCase().trim() === cleanEmail);
      const originMeta = resolveClientOriginMetadata(
        {
          clientId: clientRec?.id || cleanEmail,
          clientEmail: cleanEmail,
          clientName: recipientName || clientName || clientRec?.name || cleanEmail,
          recipientName: recipientName || clientName,
          recipientDoc: recipientDoc || clientRec?.document,
        },
        null,
        data.clients
      );

      if (!skipDebit) {
        const recordedBal = data.brlBalances[cleanEmail] ?? clientRec?.balanceBrl;
        const availableBal = Number(recordedBal ?? 0);
        if (recordedBal !== undefined && recordedBal !== null && numAmount > availableBal + 0.001) {
          return {
            ok: false,
            statusCode: 400,
            error: `Saldo em Reais insuficiente (Disponível: R$ ${availableBal.toFixed(2)}, Solicitado: R$ ${numAmount.toFixed(2)}).`,
          };
        }

        const newBal = Math.max(0, Number((availableBal - numAmount).toFixed(2)));
        const usdBrlRate = Number(data.usdBrlRate) || 5.43;
        const newUsdt = Number((newBal / usdBrlRate).toFixed(2));

        const targetEmails = isGeoni ? geoniEmails : [cleanEmail];
        targetEmails.forEach((em) => {
          data.brlBalances[em] = newBal;
          data.usdtBalances[em] = newUsdt;
        });

        data.clients.forEach((c) => {
          const cEm = (c.email || '').toLowerCase().trim();
          if (cEm === cleanEmail || (isGeoni && targetEmails.includes(cEm))) {
            c.balanceBrl = newBal;
            c.balanceUsdt = newUsdt;
            c.walletBalance = newBal;
            c.updatedAt = nowIso;
          }
        });
      }

      const destDesc =
        effectiveDestType === 'pix'
          ? `Chave Pix ${normalizedPixKeyType || 'Pix'}: ${normalizedPixKey}`
          : `Conta Corrente Ag: ${bankAgency || 'N/A'} Conta: ${bankAccount || 'N/A'}${accountDigit ? `-${accountDigit}` : ''}`;

      const usdBrlRate = Number(data.usdBrlRate) || 5.43;
      const stage1Detail = `AGUARDANDO_COMPENSACAO_SPI · Saldo reservado na Global Exchange. Aguardando entrada Pix V2 (App 306867 · Contrato ${config.numeroContrato || '99069'}) para repasse automático via Pagamentos em Lote v1 (App 300132).`;

      const newMov = {
        id: txid,
        txid,
        clientId: originMeta.clientId,
        clientEmail: cleanEmail,
        clientName: originMeta.clientName,
        clientDocument: originMeta.clientDocument || undefined,
        accountType: originMeta.accountType,
        origemConta: originMeta.origemConta,
        destinoEscolhido: destDesc,
        type: 'SAQUE BANCÁRIO',
        description: `Saque Global Exchange: R$ ${numAmount.toFixed(2)} para ${destDesc}`,
        value: numAmount,
        currency: 'BRL',
        status: 'AGUARDANDO_COMPENSACAO_SPI',
        bankStatus: 'AGUARDANDO_ENTRADA_PIX_V2',
        loteDispatchState: 'AWAITING_INBOUND_PIX',
        recipient: destDesc,
        destinationType: effectiveDestType,
        pixKey: normalizedPixKey,
        pixKeyType: normalizedPixKeyType,
        bankAgency,
        bankAccount,
        accountDigit,
        bbStateDetail: stage1Detail,
        createdAt: nowIso,
        updatedAt: nowIso,
        note: stage1Detail,
      };

      data.movements.unshift(newMov);

      data.ledger.unshift({
        id: `LEDGER-SAQUE-${Date.now()}`,
        type: 'Saque Bancário Pix',
        counterparty: `Global Exchange -> Pix V2 (306867) -> Pagamentos em Lote (300132) -> ${originMeta.clientName}`,
        amountGx: 0,
        amountBrl: -numAmount,
        amountUsdt: -Number((numAmount / usdBrlRate).toFixed(2)),
        txid,
        timestamp: now.toLocaleString('pt-BR'),
        status: 'Aguardando Entrada Pix V2 (Compensação SPI)',
        beneficiaryEmail: cleanEmail,
        notes: `Saque de R$ ${numAmount.toFixed(2)} registrado em etapa 1 (${destDesc})`,
      });

      writeGxData(data);
      return { ok: true, movement: newMov };
    } catch (err) {
      return { ok: false, statusCode: 500, error: err?.message || 'Falha ao reservar saldo para saque.' };
    }
  });

  if (!reserveResult.ok) {
    return {
      success: false,
      statusCode: reserveResult.statusCode || 400,
      httpStatus: reserveResult.statusCode || 400,
      error: reserveResult.error,
      message: reserveResult.error,
    };
  }

  const mov = reserveResult.movement;
  const destDesc = mov?.destinoEscolhido || mov?.recipient || '';

  return {
    success: true,
    bankSettled: false,
    status: mov?.status || 'AGUARDANDO_COMPENSACAO_SPI',
    bankStatus: mov?.bankStatus || 'AGUARDANDO_ENTRADA_PIX_V2',
    statusCode: 200,
    httpStatus: 200,
    applicationId: config.applicationId || '306867',
    applicationName: config.applicationName || 'GX PIX28 I99069',
    txid,
    amount: numAmount,
    destinoEscolhido: destDesc,
    origemConta: mov?.origemConta,
    isDirectBbApi: true,
    isSettledInBB: false,
    isProcessingInBB: true,
    isRejectedInBB: false,
    apiStatus: 'AGUARDANDO_COMPENSACAO_SPI',
    apiErrorDetail: '',
    bbStateDetail: mov?.bbStateDetail,
    bbResponse: {
      stage: 'STAGE_1_AWAITING_INBOUND_PIX_V2',
      txid,
      status: mov?.status || 'AGUARDANDO_COMPENSACAO_SPI',
      bankStatus: mov?.bankStatus || 'AGUARDANDO_ENTRADA_PIX_V2',
      applicationId: config.applicationId || '306867',
      contrato: config.numeroContrato || '99069',
      pixKeyRecebimentoMasked: maskPixKey(config.pixKey),
      destinoFinal: destDesc,
    },
    autoTrackingScheduled: false,
    executedAt: nowIso,
    message: `Ordem de saque registrada (${txid}) com status AGUARDANDO_COMPENSACAO_SPI. Aguardando entrada Pix V2 (App 306867 · Contrato ${config.numeroContrato || '99069'}) para disparo automático via Pagamentos em Lote v1.`,
  };
}

// Consulta liquidação pelo numeroRequisicao (Pagamentos em Lote v1 · App 300132), por E2E (Pix V2),
// ou dispara Pagamentos em Lote v1 manualmente apenas se a entrada Pix V2 já tiver sido confirmada (inboundEndToEndId) ou se forceDispatch for solicitado.
async function retryBBPixTransfer(txid, options = {}) {
  const data = readGxData();
  const mov = (data.movements || []).find((m) => m.txid === txid || m.id === txid);

  if (!mov) {
    return { success: false, error: 'Ordem de saque não encontrada pelo TXID: ' + txid };
  }

  const st = String(mov.status || '').toUpperCase();
  const bst = String(mov.bankStatus || '').toUpperCase();
  if (
    st === 'CONCLUIDO' ||
    bst === 'CONCLUIDO' ||
    st === 'CONCLUIDO_PAGO_BB' ||
    bst === 'CONCLUIDO_PAGO_BB' ||
    st === 'CONFIRMADO' ||
    st === 'LIQUIDADO_BANCO_DO_BRASIL' ||
    bst === 'LIQUIDADO_BANCO_DO_BRASIL'
  ) {
    return { success: false, error: 'Ordem já concluída/compensada no Banco do Brasil; retentativa bloqueada para evitar duplicidade.' };
  }
  if (st === 'ESTORNADO' || st === 'CANCELADO' || bst === 'ESTORNADO_CUSTODIA') {
    return { success: false, error: 'Ordem já estornada para a custódia; não pode ser reenviada.' };
  }

  const {
    dispatchPagamentosLotePixTransfer,
    queryPagamentosBatchStatus,
    queryBBPixV2ByEndToEndId,
  } = require('./pagamentosService');

  const reqNum = mov.numeroRequisicao || mov.bbPagamentosProtocol;
  if (reqNum) {
    try {
      return await queryPagamentosBatchStatus({
        txid: mov.txid || mov.id,
        numeroRequisicao: String(reqNum),
        identificadorPagamento: mov.identificadorPagamento || mov.bbPagamentosIdentificador,
        endToEndId: mov.endToEndId,
      });
    } catch (err) {
      return { success: false, error: 'Erro ao consultar Pagamentos em Lote v1 no Banco do Brasil: ' + err.message };
    }
  }

  if (mov.endToEndId) {
    try {
      return await queryBBPixV2ByEndToEndId({
        txid: mov.txid || mov.id,
        endToEndId: mov.endToEndId,
      });
    } catch (err) {
      return { success: false, error: 'Erro ao consultar E2E no Banco do Brasil Pix v2: ' + err.message };
    }
  }

  if (!mov.inboundEndToEndId && !options.forceDispatch) {
    return {
      success: true,
      status: mov.status || 'AGUARDANDO_COMPENSACAO_SPI',
      txid: mov.txid || mov.id,
      isProcessingInBB: true,
      message: 'Saque em Etapa 1 (AGUARDANDO_COMPENSACAO_SPI): aguardando confirmação de entrada Pix V2 no Webhook (/api/webhook/pix · Contrato 99069) antes do disparo via Pagamentos em Lote v1.',
    };
  }

  try {
    return await dispatchPagamentosLotePixTransfer({
      txid: mov.txid || mov.id,
      inboundEndToEndId: mov.inboundEndToEndId,
      movement: mov,
    });
  } catch (err) {
    return { success: false, error: 'Erro ao disparar repasse via Pagamentos em Lote v1: ' + err.message };
  }
}

module.exports = {
  get httpsAgent() {
    return getBBAgent();
  },
  getBBAgent,
  createBBAgent,
  getMtlsDiagnostics,
  getBBConfig,
  getPublicCobrancaStatus,
  maskPixKey,
  updateRuntimeBBConfig,
  clearBBCredentials,
  normalizeBBContractNumber,
  normalizeBBApplicationId,
  normalizeBBEnvironment,
  isHomologationEnvironment,
  requestBBOAuthTokenDetailed,
  getBBAccessToken,
  diagnoseBBOAuthScopes,
  createBBCob,
  registerBBWebhookUrl,
  settleWithdrawalByEndToEndId,
  claimWithdrawalOnInboundPix,
  processIncomingPixNotification,
  processIncomingPixBatchWebhook,
  clearWebhookEvents,
  saveWebhookEvent,
  generateTestWebhookEvent,
  executeBBPixTransfer,
  retryBBPixTransfer,
  normalizeUrl,
  resolvePixBaseUrl,
  resolveBBWebhooksEndpoint,
  sanitizeGwAppKey,
  sanitizeWebhookCallbackUrl,
  maskWebhookSecretInUrl,
  getBBWebhookSecret,
  getBBEnvFlags,
  withGxDataLock,
  charges,
  webhookEvents,
  CERTS_DIR,
  MTLS_CERT_PATH,
  ROOT_CA_PATH,
  BB_SANATIZED_CERTS_DIR,
  BB_CERT_PATH,
  BB_PROD_OAUTH_URL,
  BB_PROD_API_URL,
  BB_PROD_PIX_BASE_URL,
  BB_PROD_PIX_API_URL,
  BB_HM_OAUTH_URL,
  BB_HM_API_URL,
  BB_HM_PIX_API_URL,
};

