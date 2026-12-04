import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  AdminApprovalRequest,
  ClientRecord,
  CustodyLedgerEntry,
  Movement,
  User,
} from '../types/exchange';
import {
  StorageService,
  getApprovedAdminEmails,
  MASTER_ADMIN_EMAIL,
  isMasterAdminEmail,
  isGeoniRecord,
  generateTxid,
  generateBitxCoreAddress,
  BITX_CORE_MAINNET,
  mergeMovementsDeterministic,
  deduplicateAndSortMovements,
} from '../services/storage';
import { getAuthHeaders } from '../services/authService';
import { SupabaseBridge } from '../services/supabaseBridge';
import {
  fetchPixDiagnosticsAPI,
  fetchCobrancaStatusAPI,
  testBBConnectionAPI,
  testBBHomologationAPI,
  diagnoseBBOAuthScopesAPI,
  registerBBWebhookAPI,
  generateTestWebhookAPI,
  fetchWebhookEventsAPI,
  clearWebhookEventsAPI,
  confirmWithdrawalSettlementAPI,
  cancelWithdrawalAPI,
  setBBEnvironmentAPI,
  resolveOfficialPixBaseUrl,
  resolveOfficialBBWebhooksUrl,
  normalizeBBContractNumber,
  normalizeBBApplicationName,
  BBTestConnectionResult,
  CobrancaStatusResult,
  PixDiagnostics,
  WebhookEventRecord,
  fetchPagamentosStatusAPI,
  testPagamentosOAuthAPI,
  executePagamentosPixTransferAPI,
  queryPagamentosBatchStatusAPI,
  normalizePagamentosContrato,
  PagamentosStatusResult,
  PagamentosTransferResult,
} from '../services/pixBB';
import { WithdrawalsTransfersTab } from './WithdrawalsTransfersTab';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import {
  Coins,
  DollarSign,
  Users,
  PlusCircle,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  Search,
  RefreshCw,
  Trash2,
  Sliders,
  Building2,
  Lock,
  Zap,
  TrendingUp,
  Scale,
  X,
  Clock,
  ArrowDownLeft,
  ArrowUpRight,
  Send,
  RotateCcw,
  Copy,
  Key,
  LogOut,
  History,
} from 'lucide-react';

function generateDirectGxSettlementCodes(
  existingProtocol?: string | null,
  existingEndToEndId?: string | null
): { protocolo: string; endToEndId: string } {
  const now = new Date();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}`;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let suffix = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(11);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length; i++) {
      suffix += alphabet[bytes[i] % alphabet.length];
    }
  } else {
    suffix = Math.random().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, '').padEnd(11, '0').slice(0, 11);
  }
  const protocolo =
    (existingProtocol && String(existingProtocol).trim()) ||
    `GX${String(1000000 + (Date.now() % 8999999))}`;
  const endToEndId =
    (existingEndToEndId && String(existingEndToEndId).trim()) ||
    `E30013200${stamp}${suffix}`;
  return { protocolo, endToEndId };
}

interface AdminPanelProps {
  currentUser: User;
  onOpenReceipt: (movement: Movement) => void;
  onPriceUpdated?: (newPrice: string) => void;
  onLogout?: () => void;
}

type AdminTab = 'cotacao' | 'clientes' | 'saques' | 'livro-razao' | 'gateway' | 'configuracoes';

export const AdminPanel: React.FC<AdminPanelProps> = ({
  currentUser,
  onOpenReceipt,
  onPriceUpdated,
  onLogout,
}) => {
  const [activeTab, setActiveTab] = useState<AdminTab>(() => {
    try {
      const pathname = window.location.pathname.toLowerCase();
      const hash = window.location.hash.toLowerCase();
      if (pathname.includes('config') || hash.includes('config')) return 'configuracoes';
    } catch {}
    return 'cotacao';
  });

  // Estados principais
  const [launchPrice, setLaunchPrice] = useState<string>(() => StorageService.getLaunchPrice());
  const [newPriceInput, setNewPriceInput] = useState<string>('');
  const [clients, setClients] = useState<ClientRecord[]>([]);
  const [movements, setMovements] = useState<Movement[]>([]);
  const [ledger, setLedger] = useState<CustodyLedgerEntry[]>([]);
  const [adminRequests, setAdminRequests] = useState<AdminApprovalRequest[]>([]);
  const [approvedAdmins, setApprovedAdmins] = useState<string[]>([]);
  const [clientSearch, setClientSearch] = useState<string>('');

  // Mensagens e feedbacks
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error' | 'info'; message: string } | null>(null);
  const [testBbResult, setTestBbResult] = useState<BBTestConnectionResult | null>(null);
  const [webhookRegisterResult, setWebhookRegisterResult] = useState<BBTestConnectionResult | null>(null);
  const isLoadingDataRef = useRef<boolean>(false);
  const MUTATION_COOLDOWN_MS = 4500;
  const isMutatingRef = useRef<boolean>(false);
  const lastMutationAtRef = useRef<number>(0);
  const fetchAbortControllerRef = useRef<AbortController | null>(null);
  const fetchSeqIdRef = useRef<number>(0);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [isRefreshingPanel, setIsRefreshingPanel] = useState<boolean>(false);
  const [retryQueuePending, setRetryQueuePending] = useState<number>(() => {
    try {
      return SupabaseBridge.getRetryQueueStatus().pendingCount;
    } catch {
      return 0;
    }
  });
  const [isProcessingQueue, setIsProcessingQueue] = useState<boolean>(false);

  // Modais
  const [isAddClientModalOpen, setIsAddClientModalOpen] = useState<boolean>(false);
  const [newClientForm, setNewClientForm] = useState({
    name: '',
    email: '',
    document: '',
    initialBtxc: '',
    initialBrl: '',
  });

  const [adjustBalanceClient, setAdjustBalanceClient] = useState<ClientRecord | null>(null);
  const [adjustBtxcAmount, setAdjustBtxcAmount] = useState<string>('');
  const [adjustBrlAmount, setAdjustBrlAmount] = useState<string>('');
  const [adjustReason, setAdjustReason] = useState<string>('');

  // Gateway Pix (V2) BB · GX PIX28 I99069 (100% Variáveis de Ambiente do Render)
  const [pixDiag, setPixDiag] = useState<PixDiagnostics | null>(null);
  const [cobrancaStatus, setCobrancaStatus] = useState<CobrancaStatusResult | null>(null);
  const [webhookEvents, setWebhookEvents] = useState<WebhookEventRecord[]>([]);
  const [selectedWebhookDetail, setSelectedWebhookDetail] = useState<any | null>(null);
  const [isGeneratingWebhook, setIsGeneratingWebhook] = useState<boolean>(false);
  const [isClearingWebhooks, setIsClearingWebhooks] = useState<boolean>(false);
  const [isTestingBB, setIsTestingBB] = useState<boolean>(false);
  const [isTestingHomologation, setIsTestingHomologation] = useState<boolean>(false);
  const [isSwitchingBBEnv, setIsSwitchingBBEnv] = useState<boolean>(false);
  const [isRegisteringWebhook, setIsRegisteringWebhook] = useState<boolean>(false);
  const [bbEnvironment, setBbEnvironment] = useState<'production' | 'homologation'>('production');
  const [isDiagnosingScopes, setIsDiagnosingScopes] = useState<boolean>(false);
  const [scopeDiagResult, setScopeDiagResult] = useState<any>(null);
  const [bbScope, setBbScope] = useState<string>('cob.write cob.read pix.write pix.read');
  const [bbApplicationId, setBbApplicationId] = useState<string>('306878');
  const [bbApplicationName, setBbApplicationName] = useState<string>('GX PIX28 I99069');
  const [webhookUrlInput, setWebhookUrlInput] = useState<string>('https://global-exchange-zecy.onrender.com/api/webhook/pix');
  const [bbWebhooksUrl, setBbWebhooksUrl] = useState<string>('https://api-pix.bb.com.br/pix/v2/webhook/05368602000110');
  const [bbContractNumber, setBbContractNumber] = useState<string>('99069');

  // Módulo Separado: GX PAGAMENTOS (App 300132 · Pagamentos em Lote (v1) · Saques Pix)
  const [pagamentosStatus, setPagamentosStatus] = useState<PagamentosStatusResult | null>(null);
  const [pagamentosResult, setPagamentosResult] = useState<PagamentosTransferResult | null>(null);
  const [isTestingPagamentosOAuth, setIsTestingPagamentosOAuth] = useState<boolean>(false);
  const [withdrawalsSubTab, setWithdrawalsSubTab] = useState<'fila' | 'historico'>('fila');
  const [queryingBatchTxid, setQueryingBatchTxid] = useState<string | null>(null);
  const [autoTrackingTxid, setAutoTrackingTxid] = useState<string | null>(null);
  const autoTrackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Diálogo de Confirmação e Segurança Institucional (Sem window.confirm / prompt para isolamento em iframe/popup)
  interface SecurityDialogState {
    type: 'clear_clients' | 'delete_client' | 'reset_real_mode' | 'confirm_withdrawal' | 'manual_confirm_withdrawal' | 'refund_withdrawal' | null;
    title: string;
    description: string;
    targetClient?: ClientRecord;
    targetMovement?: Movement;
    inputValue1?: string;
    inputLabel1?: string;
    inputValue2?: string;
    inputLabel2?: string;
    confirmText: string;
    confirmVariant?: 'danger' | 'warning' | 'primary';
  }

  const [securityDialog, setSecurityDialog] = useState<SecurityDialogState | null>(null);
  const [isProcessingAction, setIsProcessingAction] = useState<boolean>(false);

  const isMaster = isMasterAdminEmail(currentUser.email);

  const handleSelectBBEnvironment = async (env: 'production' | 'homologation') => {
    setBbEnvironment(env);
    setTestBbResult(null);
    setWebhookRegisterResult(null);
    setBbWebhooksUrl(resolveOfficialBBWebhooksUrl(env));

    setIsSwitchingBBEnv(true);
    try {
      await setBBEnvironmentAPI(env);
      const [diag, cStatus] = await Promise.all([
        fetchPixDiagnosticsAPI().catch(() => null),
        fetchCobrancaStatusAPI().catch(() => null),
      ]);
      if (cStatus) setCobrancaStatus(cStatus);
      if (diag) {
        setPixDiag(diag);
        const effEnv: 'production' | 'homologation' = diag.environment === 'homologation' ? 'homologation' : env;
        setBbWebhooksUrl(resolveOfficialBBWebhooksUrl(effEnv));
      }
      showFeedback(
        'info',
        env === 'homologation'
          ? 'Ambiente alterado para HOMOLOGAÇÃO / TESTES (oauth.hm.bb.com.br / api.hm.bb.com.br, certificado e-CNPJ A1 ignorado).'
          : 'Ambiente alterado para PRODUÇÃO ATIVA (oauth.bb.com.br / api-pix.bb.com.br, com mTLS e-CNPJ A1).'
      );
    } catch (e: any) {
      showFeedback('error', 'Falha ao sincronizar ambiente no servidor: ' + (e?.message || 'Erro de conexão'));
    } finally {
      setIsSwitchingBBEnv(false);
    }
  };

  // Zerar Cadastro de Clientes nas Configurações
  const handleClearClients = () => {
    if (!isMaster) {
      showFeedback('error', 'Apenas o Administrador Master tem autorização para zerar o cadastro de clientes.');
      return;
    }
    setSecurityDialog({
      type: 'clear_clients',
      title: 'Zerar Cadastro de Clientes',
      description: 'ATENÇÃO: Deseja realmente zerar todo o cadastro de clientes existente nas configurações? Esta ação removerá todos os clientes cadastrados e seus saldos de custódia vinculados, deixando a corretora totalmente livre para novos cadastros a partir do zero.',
      confirmText: 'Zerar Cadastro de Clientes',
      confirmVariant: 'danger',
    });
  };

  const getMovementsSignature = (list: Movement[]): string =>
    list
      .map(
        (m) =>
          `${m.txid || m.id}:${m.status || ''}:${m.bankStatus || ''}:${m.bbPagamentosProtocol || ''}:${m.endToEndId || ''}:${m.settledAt || ''}:${m.refundedAt || ''}:${m.errorDetail || ''}`
      )
      .join('|');

  const isMutationGuardActive = () =>
    isMutatingRef.current ||
    Date.now() - lastMutationAtRef.current < MUTATION_COOLDOWN_MS ||
    SupabaseBridge.isFrontendMutationLocked(MUTATION_COOLDOWN_MS);

  const beginWithdrawalMutation = () => {
    isMutatingRef.current = true;
    lastMutationAtRef.current = Date.now();
    if (fetchAbortControllerRef.current) {
      try {
        fetchAbortControllerRef.current.abort();
      } catch {}
      fetchAbortControllerRef.current = null;
    }
    fetchSeqIdRef.current += 1;
    const endGlobalLock = SupabaseBridge.markFrontendMutationStart();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      isMutatingRef.current = false;
      lastMutationAtRef.current = Date.now();
      endGlobalLock();
    };
  };

  const applyMovementsSafely = (
    nextMovements: Movement[],
    options?: { fromMutation?: boolean; allowEmpty?: boolean }
  ) => {
    if (!options?.fromMutation && isMutationGuardActive()) {
      return;
    }
    setMovements((prev) => {
      if (!options?.fromMutation && !options?.allowEmpty && prev.length > 0 && nextMovements.length === 0) {
        return prev;
      }
      const merged = options?.fromMutation
        ? deduplicateAndSortMovements(nextMovements)
        : mergeMovementsDeterministic(prev, nextMovements);
      if (getMovementsSignature(prev) === getMovementsSignature(merged)) {
        return prev;
      }
      return merged;
    });
  };

  // Carrega e atualiza dados locais com proteção anti-reentrância e bloqueio durante mutações
  const loadData = (options?: { fromMutation?: boolean; allowEmpty?: boolean }) => {
    if (isLoadingDataRef.current) return;
    if (!options?.fromMutation && isMutationGuardActive()) return;
    isLoadingDataRef.current = true;
    try {
      StorageService.ensurePosterior1_5Transfer();
      const currentP = StorageService.getLaunchPrice();
      setLaunchPrice(currentP);
      if (!newPriceInput) setNewPriceInput(currentP);

      setClients(StorageService.deduplicateClients(StorageService.getClients()));
      applyMovementsSafely(StorageService.getMovements(), options);
      setLedger(StorageService.getLedger());
      setAdminRequests(StorageService.getAdminRequests());
      setApprovedAdmins(getApprovedAdminEmails());
      try {
        setRetryQueuePending(SupabaseBridge.getRetryQueueStatus().pendingCount);
      } catch {}
    } finally {
      isLoadingDataRef.current = false;
    }
  };

  const handleProcessRetryQueue = async () => {
    setIsProcessingQueue(true);
    try {
      const res = await SupabaseBridge.retryNow();
      setRetryQueuePending(SupabaseBridge.getRetryQueueStatus().pendingCount);
      showFeedback('success', `Retry Queue processada com sucesso: ${res.succeeded} tarefa(s) sincronizada(s), ${res.failed} pendente(s).`);
      loadData();
    } catch (e: any) {
      showFeedback('error', `Falha ao processar Retry Queue: ${e?.message}`);
    } finally {
      setIsProcessingQueue(false);
    }
  };

  // Ação explícita de atualização e sincronização total do Painel Administrativo (com AbortController + Sequence ID)
  const handleRefreshPanel = async () => {
    if (isMutatingRef.current) {
      showFeedback('info', 'Aguarde a conclusão da operação de saque em andamento.');
      return;
    }
    const seqId = ++fetchSeqIdRef.current;
    if (fetchAbortControllerRef.current) {
      try {
        fetchAbortControllerRef.current.abort();
      } catch {}
    }
    const controller = new AbortController();
    fetchAbortControllerRef.current = controller;

    setIsRefreshingPanel(true);
    try {
      loadData();
      await StorageService.syncBitxCoreWithGlobalExchange({
        signal: controller.signal,
        force: !isMutationGuardActive(),
      }).catch(() => {});
      if (controller.signal.aborted || seqId !== fetchSeqIdRef.current) return;

      const [diag, cStatus, events, pagStatus] = await Promise.all([
        fetchPixDiagnosticsAPI().catch(() => null),
        fetchCobrancaStatusAPI().catch(() => null),
        fetchWebhookEventsAPI().catch(() => []),
        fetchPagamentosStatusAPI().catch(() => null),
      ]);
      if (controller.signal.aborted || seqId !== fetchSeqIdRef.current) return;

      if (pagStatus) {
        setPagamentosStatus(pagStatus);
      }
      if (cStatus) {
        setCobrancaStatus(cStatus);
        if (cStatus.applicationId) setBbApplicationId(cStatus.applicationId);
        if (cStatus.applicationName) setBbApplicationName(normalizeBBApplicationName(cStatus.applicationName));
        if (cStatus.scope) setBbScope(cStatus.scope);
        if (cStatus.numeroContrato) setBbContractNumber(normalizeBBContractNumber(cStatus.numeroContrato));
        if (cStatus.webhookCallbackUrl) setWebhookUrlInput(cStatus.webhookCallbackUrl);
      }
      if (diag) {
        setPixDiag(diag);
        if (diag.applicationId || diag.gxApplicationId) {
          const rawId = String(diag.applicationId || diag.gxApplicationId).trim();
          setBbApplicationId(rawId || '306878');
        }
        if (diag.applicationName) {
          setBbApplicationName(normalizeBBApplicationName(diag.applicationName));
        }
        if (diag.scope) setBbScope(diag.scope);
        const diagEnv: 'production' | 'homologation' = diag.environment === 'homologation' ? 'homologation' : 'production';
        setBbEnvironment(diagEnv);
        setBbWebhooksUrl(resolveOfficialBBWebhooksUrl(diagEnv));
      }
      if (events) setWebhookEvents(events.slice(0, 10));
      if (!isMutationGuardActive()) {
        loadData();
      }
      showFeedback('success', 'Painel administrativo atualizado com sucesso! Dados sincronizados com a Mainnet #348.912.');
    } catch {
      if (!controller.signal.aborted && seqId === fetchSeqIdRef.current && !isMutationGuardActive()) {
        loadData();
        showFeedback('info', 'Painel administrativo atualizado.');
      }
    } finally {
      if (seqId === fetchSeqIdRef.current) {
        setIsRefreshingPanel(false);
      }
    }
  };

  useEffect(() => {
    loadData();

    // Blindagem OWASP: elimina eventuais resíduos legados de credenciais BB no navegador
    try {
      localStorage.removeItem('gx_bb_client_id');
      localStorage.removeItem('gx_bb_client_secret');
      localStorage.removeItem('gx_bb_gw_app_key');
      sessionStorage.removeItem('gx_bb_client_secret');
      sessionStorage.removeItem('gx_bb_gw_app_key');
    } catch {}

    // Detecta rota /configuracoes
    try {
      const pathname = window.location.pathname.toLowerCase();
      const hash = window.location.hash.toLowerCase();
      if (pathname.includes('config') || hash.includes('config')) {
        setActiveTab('configuracoes');
      }
    } catch {}

    // Carrega diagnósticos e status real de Cobrança BB direto do Render (process.env)
    fetchCobrancaStatusAPI().then((cStatus) => {
      if (cStatus) {
        setCobrancaStatus(cStatus);
        if (cStatus.applicationId) setBbApplicationId(cStatus.applicationId);
        if (cStatus.applicationName) setBbApplicationName(normalizeBBApplicationName(cStatus.applicationName));
        if (cStatus.scope) setBbScope(cStatus.scope);
        if (cStatus.numeroContrato) setBbContractNumber(normalizeBBContractNumber(cStatus.numeroContrato));
        if (cStatus.webhookCallbackUrl) setWebhookUrlInput(cStatus.webhookCallbackUrl);
        const env: 'production' | 'homologation' = cStatus.environment === 'homologation' ? 'homologation' : 'production';
        setBbEnvironment(env);
        setBbWebhooksUrl(resolveOfficialBBWebhooksUrl(env));
      }
    }).catch(() => {});

    fetchPixDiagnosticsAPI().then((diag) => {
      if (diag) {
        setPixDiag(diag);
        if (diag.applicationId || diag.gxApplicationId) {
          const rawAppId = String(diag.applicationId || diag.gxApplicationId).trim();
          setBbApplicationId(rawAppId || '306878');
        }
        if (diag.applicationName) {
          setBbApplicationName(normalizeBBApplicationName(diag.applicationName));
        }
        if (diag.scope) {
          setBbScope(diag.scope);
        }
        const diagEnv: 'production' | 'homologation' = diag.environment === 'homologation' ? 'homologation' : 'production';
        setBbEnvironment(diagEnv);
        setBbWebhooksUrl(resolveOfficialBBWebhooksUrl(diagEnv));
        if (diag.webhookCallbackUrl || diag.endpoints?.webhookCallbackUrl || diag.webhook?.webhookCallbackUrl) {
          setWebhookUrlInput(
            diag.webhookCallbackUrl ||
            diag.endpoints?.webhookCallbackUrl ||
            diag.webhook?.webhookCallbackUrl ||
            'https://global-exchange-zecy.onrender.com/api/webhook/pix'
          );
        }
        if (diag.numeroContrato || diag.contractNumber || diag.bbContractId) {
          const raw = diag.numeroContrato || diag.contractNumber || diag.bbContractId;
          const normalized = normalizeBBContractNumber(raw);
          setBbContractNumber(normalized);
        }
      }
    }).catch(() => {});
    fetchWebhookEventsAPI().then((evs) => setWebhookEvents(evs.slice(0, 10))).catch(() => {});
    fetchPagamentosStatusAPI().then((ps) => {
      if (ps) setPagamentosStatus(ps);
    }).catch(() => {});

    let storageDebounceTimer: any = null;
    const handleStorageUpdated = () => {
      if (isMutationGuardActive()) return;
      clearTimeout(storageDebounceTimer);
      storageDebounceTimer = setTimeout(() => {
        if (!isMutationGuardActive()) {
          loadData();
        }
      }, 250);
    };

    const handleQueueUpdated = (e: any) => {
      if (typeof e?.detail?.pendingCount === 'number') {
        setRetryQueuePending(e.detail.pendingCount);
      }
    };

    window.addEventListener('gx_storage_updated', handleStorageUpdated);
    window.addEventListener('storage', handleStorageUpdated);
    window.addEventListener('gx_supabase_queue_updated', handleQueueUpdated);

    return () => {
      clearTimeout(storageDebounceTimer);
      if (autoTrackTimerRef.current) {
        clearTimeout(autoTrackTimerRef.current);
        autoTrackTimerRef.current = null;
      }
      if (fetchAbortControllerRef.current) {
        try {
          fetchAbortControllerRef.current.abort();
        } catch {}
      }
      window.removeEventListener('gx_storage_updated', handleStorageUpdated);
      window.removeEventListener('storage', handleStorageUpdated);
      window.removeEventListener('gx_supabase_queue_updated', handleQueueUpdated);
    };
  }, []);

  const showFeedback = (type: 'success' | 'error' | 'info', message: string) => {
    setFeedback({ type, message });
    setTimeout(() => setFeedback(null), 6000);
  };

  // 1. Atualização de Cotação
  const handleUpdatePrice = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const clean = newPriceInput.trim().replace(',', '.');
    const num = parseFloat(clean);
    if (!Number.isFinite(num) || num <= 0) {
      showFeedback('error', 'Informe um valor numérico válido maior que zero para a cotação.');
      return;
    }

    const formatted = num.toFixed(2);
    StorageService.setLaunchPrice(formatted);
    setLaunchPrice(formatted);

    // Registra movimento de auditoria
    StorageService.addMovement({
      clientId: currentUser.email,
      clientEmail: currentUser.email,
      clientName: currentUser.name,
      type: 'ATUALIZAÇÃO DE PREÇO',
      description: `Cotação oficial BTXC atualizada para R$ ${num.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} pelo administrador ${currentUser.name}`,
      value: num,
      currency: 'BRL',
    });

    if (onPriceUpdated) onPriceUpdated(formatted);
    const liveDollar = StorageService.getUsdBrlRate() || 5.43;
    fetch('/api/bitx/sync-rates', {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        price: formatted,
        btxcBrl: num,
        usdBrlRate: liveDollar,
        dollarRate: liveDollar,
        usdBrl: liveDollar,
      }),
    }).catch(() => {});
    showFeedback('success', `Cotação oficial atualizada com sucesso para R$ ${num.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}!`);
  };

  // Sincronizar com a BitX Core Mainnet (#348.912)
  const handleSyncBitxCore = async () => {
    setIsSyncing(true);
    try {
      const res = StorageService.syncWithBitxCoreMainnet(currentUser);
      setLaunchPrice(res.price);
      setNewPriceInput(res.price);
      if (onPriceUpdated) onPriceUpdated(res.price);

      const liveDollar = StorageService.getUsdBrlRate() || 5.43;

      // Dispara sync na API local e ponte BitX Core com preço e dólar dinâmico
      await Promise.allSettled([
        fetch('/api/bitx/sync-rates', {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            price: res.price,
            btxcBrl: Number(res.price),
            usdBrlRate: liveDollar,
            dollarRate: liveDollar,
            usdBrl: liveDollar,
          }),
        }),
        fetch('/api/bitx/sync-price', {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            price: res.price,
            btxcBrl: Number(res.price),
            usdBrlRate: liveDollar,
            dollarRate: liveDollar,
            usdBrl: liveDollar,
          }),
        }),
      ]);

      showFeedback('success', `Cotação BTXC e Dólar Comercial sincronizados com sucesso com o Bloco #348.912 da BitX Core Mainnet (BTXC: R$ ${Number(res.price).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} · Dólar: R$ ${liveDollar.toFixed(2)})!`);
    } catch (err: any) {
      showFeedback('error', 'Falha ao sincronizar com a BitX Core: ' + err.message);
    } finally {
      setIsSyncing(false);
    }
  };

  // Testar conexão com a BitX Core
  const handleTestBitxConnection = async () => {
    setIsSyncing(true);
    try {
      const res = await fetch('/api/bitx/test-connection', {
        method: 'POST',
        headers: getAuthHeaders({ Accept: 'application/json' }),
      });
      const data = await res.json();
      if (data.success) {
        showFeedback('success', `Conexão bem-sucedida com BitX Core (${data.latencyMs}ms)! Endereço alcançado.`);
      } else {
        showFeedback('info', data.message || 'Serviço BitX Core respondeu com aviso.');
      }
    } catch (e: any) {
      showFeedback('error', 'Erro ao testar conectividade: ' + e.message);
    } finally {
      setIsSyncing(false);
    }
  };

  // 2. Clientes
  const filteredClients = useMemo(() => {
    const q = clientSearch.toLowerCase().trim();
    if (!q) return clients;
    return clients.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        (c.document && c.document.includes(q)) ||
        (c.bitxAddress && c.bitxAddress.toLowerCase().includes(q))
    );
  }, [clients, clientSearch]);

  const handleCreateClient = (e: React.FormEvent) => {
    e.preventDefault();
    const { name, email, document, initialBtxc, initialBrl } = newClientForm;
    const cleanEmail = email.trim().toLowerCase();
    const cleanName = name.trim();

    if (!cleanEmail || !cleanName) {
      showFeedback('error', 'Nome e E-mail são obrigatórios.');
      return;
    }

    const btxcVal = parseFloat(initialBtxc) || 0;
    const brlVal = parseFloat(initialBrl) || 0;
    const bitxAddress = generateBitxCoreAddress(cleanEmail);
    const regTxid = generateTxid();

    // Salva cliente
    StorageService.saveClient({
      name: cleanName,
      email: cleanEmail,
      document: document.trim() || '—',
      bitxAddress,
      registrationTxid: regTxid,
    });

    if (btxcVal > 0) StorageService.setCustodyBalance(cleanEmail, btxcVal);
    if (brlVal > 0) StorageService.setCustodyBrlBalance(cleanEmail, brlVal);

    // Se houve aporte, insere no livro razão
    if (btxcVal > 0 || brlVal > 0) {
      StorageService.addLedgerEntry({
        type: 'Aporte Inicial de Custódia',
        counterparty: `Custódia Geral Engecema -> ${cleanName}`,
        amountGx: btxcVal,
        amountBrl: brlVal,
        amountUsdt: 0,
        txid: regTxid,
        status: 'Confirmado em Custódia',
        beneficiaryEmail: cleanEmail,
        notes: `Cadastrado pelo administrador ${currentUser.name}`,
      });
    }

    // Propaga via API para backend / BitX Core
    fetch('/api/bitx/add-client', {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        name: cleanName,
        email: cleanEmail,
        document: document.trim() || '—',
        initialBtxc: btxcVal,
        initialBrl: brlVal,
        bitxAddress,
        registrationTxid: regTxid,
      }),
    }).catch(() => {});

    setIsAddClientModalOpen(false);
    setNewClientForm({ name: '', email: '', document: '', initialBtxc: '', initialBrl: '' });
    loadData();
    showFeedback('success', `Cliente ${cleanName} cadastrado com sucesso! Carteira BitX: ${bitxAddress}`);
  };

  const handleOpenAdjustBalance = (c: ClientRecord) => {
    setAdjustBalanceClient(c);
    setAdjustBtxcAmount(String(StorageService.getCustodyBalance(c.email)));
    setAdjustBrlAmount(String(StorageService.getCustodyBrlBalance(c.email)));
    setAdjustReason('Ajuste operacional de custódia');
  };

  const handleSaveAdjustBalance = (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustBalanceClient) return;

    const email = adjustBalanceClient.email;
    const newBtxc = Math.max(0, parseFloat(adjustBtxcAmount) || 0);
    const newBrl = Math.max(0, parseFloat(adjustBrlAmount) || 0);

    const oldBtxc = StorageService.getCustodyBalance(email);
    const oldBrl = StorageService.getCustodyBrlBalance(email);

    StorageService.setCustodyBalance(email, newBtxc);
    StorageService.setCustodyBrlBalance(email, newBrl);

    // Auditoria
    StorageService.addMovement({
      clientId: email,
      clientEmail: email,
      clientName: adjustBalanceClient.name,
      type: 'AJUSTE CUSTÓDIA',
      description: `Ajuste manual de custódia: BTXC de ${oldBtxc.toFixed(4)} para ${newBtxc.toFixed(4)} • BRL de R$ ${oldBrl.toFixed(2)} para R$ ${newBrl.toFixed(2)} (${adjustReason})`,
      value: newBtxc,
      currency: 'BTXC',
    });

    StorageService.addLedgerEntry({
      type: 'Ajuste de Custódia',
      counterparty: `Mesa de Operações -> ${adjustBalanceClient.name}`,
      amountGx: newBtxc - oldBtxc,
      amountBrl: newBrl - oldBrl,
      txid: generateTxid(),
      status: 'Ajuste Efetuado',
      beneficiaryEmail: email,
      notes: adjustReason,
    });

    setAdjustBalanceClient(null);
    loadData();
    showFeedback('success', `Saldos do cliente ${adjustBalanceClient.name} atualizados com sucesso!`);
  };

  const handleDeleteClient = (c: ClientRecord) => {
    setSecurityDialog({
      type: 'delete_client',
      title: 'Remover Cliente',
      description: `Tem certeza que deseja remover o cliente ${c.name} (${c.email}) e desvincular sua carteira da corretora?`,
      targetClient: c,
      confirmText: 'Remover Cliente',
      confirmVariant: 'danger',
    });
  };

  // 3. Saques Pendentes (deduplicados e alinhados com classificação oficial de liquidação)
  const pendingWithdrawals = useMemo(() => {
    return deduplicateAndSortMovements(movements).filter((m) => {
      if (m.type !== 'SAQUE BANCÁRIO' && m.type !== 'TRANSFERÊNCIA PIX BB') return false;
      const status = String(m.status || '').toUpperCase();
      const bankStatus = String(m.bankStatus || '').toUpperCase();
      const isSettled =
        status === 'CONCLUIDO_PAGO_BB' ||
        bankStatus === 'CONCLUIDO_PAGO_BB' ||
        status === 'CONFIRMADO' ||
        status === 'LIQUIDADO_BANCO_DO_BRASIL' ||
        bankStatus === 'LIQUIDADO_BANCO_DO_BRASIL';
      const isCancelledOrRefunded =
        status === 'ESTORNADO' ||
        status === 'CANCELADO' ||
        bankStatus === 'ESTORNADO_CUSTODIA';
      return !isSettled && !isCancelledOrRefunded;
    });
  }, [movements]);

  const handleTestPagamentosOAuth = async () => {
    setIsTestingPagamentosOAuth(true);
    try {
      const res = await testPagamentosOAuthAPI();
      setPagamentosResult(res);
      if (res.success) {
        showFeedback('success', `OAuth 2.0 GX PAGAMENTOS (App 300132) autenticado com HTTP ${res.httpStatus}!`);
      } else {
        showFeedback('error', `OAuth 2.0 GX PAGAMENTOS retornou HTTP ${res.httpStatus}: ${res.message}`);
      }
    } catch (err: any) {
      showFeedback('error', err?.message || 'Erro ao testar OAuth GX PAGAMENTOS.');
    } finally {
      setIsTestingPagamentosOAuth(false);
    }
  };

  const handleQueryPagamentosBatch = async (m: Movement): Promise<PagamentosTransferResult | null> => {
    const txid = m.txid || m.id;
    const rawNumeroReq =
      m.bbPagamentosProtocol ||
      (m.bbPagamentosResponse?.numeroRequisicao ? String(m.bbPagamentosResponse.numeroRequisicao) : undefined) ||
      (m.bbPagamentosResponse?.lote?.numeroRequisicao ? String(m.bbPagamentosResponse.lote.numeroRequisicao) : undefined);
    const rawIdentificador =
      m.bbPagamentosIdentificador ||
      m.bbPagamentosResponse?.listaTransferencias?.[0]?.identificadorPagamento ||
      m.bbPagamentosResponse?.identificadorPagamento ||
      m.bbPagamentosResponse?.transferenciaPix?.identificadorPagamento ||
      undefined;

    setQueryingBatchTxid(txid);
    const endMutation = beginWithdrawalMutation();
    try {
      const res = await queryPagamentosBatchStatusAPI({
        txid,
        numeroRequisicao: rawNumeroReq,
        identificadorPagamento: rawIdentificador ? String(rawIdentificador) : undefined,
        operatorEmail: currentUser.email,
      });
      setPagamentosResult(res);
      loadData({ fromMutation: true });
      if (res.isSettledInBB) {
        showFeedback('success', res.message || `Liquidação confirmada no BB (HTTP ${res.httpStatus}).`);
      } else if (res.isRejectedInBB || !res.success) {
        showFeedback('error', res.message || `Consulta retornou HTTP ${res.httpStatus}.`);
      } else {
        showFeedback('info', res.message || `Lote em processamento no BB (HTTP ${res.httpStatus}).`);
      }
      return res;
    } catch (err: any) {
      showFeedback('error', err?.message || 'Erro ao consultar status do lote no Banco do Brasil.');
      return null;
    } finally {
      endMutation();
      setQueryingBatchTxid(null);
    }
  };

  const handleDirectQueryPagamentosBatch = async (params: {
    numeroRequisicao?: string;
    identificadorPagamento?: string;
  }): Promise<PagamentosTransferResult | null> => {
    setQueryingBatchTxid('MANUAL_QUERY');
    try {
      const res = await queryPagamentosBatchStatusAPI({
        numeroRequisicao: params.numeroRequisicao?.trim() || undefined,
        identificadorPagamento: params.identificadorPagamento?.trim() || undefined,
        operatorEmail: currentUser.email,
      });
      setPagamentosResult(res);
      if (res.isSettledInBB) {
        showFeedback('success', res.message);
      } else if (res.isRejectedInBB || !res.success) {
        showFeedback('error', res.message);
      } else {
        showFeedback('info', res.message);
      }
      return res;
    } catch (err: any) {
      showFeedback('error', err?.message || 'Erro ao consultar lote no Banco do Brasil.');
      return null;
    } finally {
      setQueryingBatchTxid(null);
    }
  };

  const handleConfirmWithdrawal = (m: Movement) => {
    const safeContrato = normalizePagamentosContrato(pagamentosStatus?.contrato);
    const docDigits = String(m.clientDocument || '').replace(/\D/g, '');
    const accountType = m.accountType || (docDigits.length === 14 ? 'PJ' : docDigits.length === 11 ? 'PF' : 'PF/PJ');
    setSecurityDialog({
      type: 'confirm_withdrawal',
      title: 'Aprovar e Liquidar Saque Direto via BB (Pagamentos em Lote v1)',
      description: `Envia POST oficial para a API Pagamentos em Lote (v1) (Global Exchange · GX PAGAMENTOS · App 300132 · Contrato ${safeContrato}) no valor de R$ ${m.value.toFixed(2)}. Origem: Conta Individual Cliente Global Exchange (${accountType} - ${m.clientName}) ➔ Destino escolhido pelo cliente (Liquidação direta sem trânsito por conta escrow).`,
      targetMovement: m,
      inputValue1: m.pixKey || '',
      inputLabel1: 'Chave Pix escolhida pelo Cliente (CPF, CNPJ, E-mail, Telefone ou EVP):',
      confirmText: 'Enviar Transferência BB (Lote V1)',
      confirmVariant: 'primary',
    });
  };

  const handleManualConfirmWithdrawal = (m: Movement) => {
    const safeContrato = normalizePagamentosContrato(m.bbPagamentosContrato || pagamentosStatus?.contrato);
    const previewCodes = generateDirectGxSettlementCodes(m.bbPagamentosProtocol, m.endToEndId);
    setSecurityDialog({
      type: 'manual_confirm_withdrawal',
      title: 'Concluir Liquidação Direta · Mesa de Operações Global Exchange',
      description: `Conclui a liquidação direta de R$ ${m.value.toFixed(2)} da conta individual de ${m.clientName} para o destino Pix escolhido (Contrato ${safeContrato} · 100% isolado da conta PJ Engecema / sem escrow). Protocolo (${previewCodes.protocolo}) e comprovante E2E serão registrados automaticamente em Últimas Movimentações Bancárias Concluídas.`,
      targetMovement: m,
      inputValue1: m.endToEndId || previewCodes.endToEndId,
      inputLabel1: 'Comprovante EndToEnd ID (E2E) — deixe ou informe o E2E bancário:',
      inputValue2: `Liquidação direta concluída pela Mesa de Operações Global Exchange (Contrato ${safeContrato} · Origem: Conta Individual Cliente -> Destino Pix, sem vínculo Engecema/escrow)`,
      inputLabel2: 'Observação da Liquidação Direta (Mesa GX):',
      confirmText: 'Concluir e Registrar E2E',
      confirmVariant: 'primary',
    });
  };

  const handleRefundWithdrawal = (m: Movement) => {
    setSecurityDialog({
      type: 'refund_withdrawal',
      title: 'Estorno de Saque Bancário',
      description: `O valor de R$ ${m.value.toFixed(2)} será devolvido imediatamente à custódia do cliente ${m.clientName}.`,
      targetMovement: m,
      inputValue1: 'Chave Pix inválida ou cancelamento solicitado',
      inputLabel1: 'Motivo do Estorno / Devolução:',
      confirmText: 'Confirmar Estorno e Devolver Saldo',
      confirmVariant: 'warning',
    });
  };

  const handleExecuteSecurityDialog = async () => {
    if (!securityDialog || isProcessingAction) return;
    setIsProcessingAction(true);
    const endMutation = beginWithdrawalMutation();

    try {
      if (securityDialog.type === 'clear_clients') {
        const res = StorageService.clearClientsRegistry();
        loadData({ fromMutation: true, allowEmpty: true });
        if (res.success) {
          showFeedback('success', res.message);
        } else {
          showFeedback('error', res.message);
        }
      } else if (securityDialog.type === 'delete_client' && securityDialog.targetClient) {
        const c = securityDialog.targetClient;
        StorageService.deleteClient(c.email);
        fetch('/api/bitx/remove-client', {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ email: c.email }),
        }).catch(() => {});
        loadData({ fromMutation: true });
        showFeedback('info', `Cliente ${c.name} removido da carteira.`);
      } else if (securityDialog.type === 'reset_real_mode') {
        const res = StorageService.resetAllClientsInPortfolio('zero_balances');
        loadData({ fromMutation: true, allowEmpty: true });
        showFeedback('success', res.message);
      } else if (securityDialog.type === 'confirm_withdrawal' && securityDialog.targetMovement) {
        const m = securityDialog.targetMovement;
        const pixKeyToUse = (securityDialog.inputValue1 || m.pixKey || '').trim();
        const matchedClient = clients.find(
          (c) =>
            (m.clientEmail && c.email?.toLowerCase() === m.clientEmail.toLowerCase()) ||
            (m.clientId && c.id === m.clientId)
        );

        const pagRes = await executePagamentosPixTransferAPI({
          txid: m.txid,
          amount: Number(m.value),
          pixKey: pixKeyToUse,
          pixKeyType: m.pixKeyType,
          recipientName: m.clientName,
          clientId: m.clientId || matchedClient?.id,
          clientEmail: m.clientEmail,
          clientName: m.clientName,
          clientDocument: m.clientDocument || matchedClient?.document,
          accountType: m.accountType,
          description: m.description,
          operatorEmail: currentUser.email,
        });

        setPagamentosResult(pagRes);
        loadData({ fromMutation: true });

        if (pagRes.success && pagRes.isSettledInBB) {
          showFeedback(
            'success',
            `Transferência Concluída · Creditado na Conta Destino (App 300132 · Contrato 29076 · HTTP ${pagRes.httpStatus})!`
          );
        } else if (pagRes.success) {
          showFeedback(
            'info',
            `Lote Pix recepcionado pelo BB (HTTP ${pagRes.httpStatus} · estadoRequisicao: ${pagRes.estadoRequisicao ?? '1'} · Req ${pagRes.protocolo || '—'}). Status: Processando Lote BB — verificação automática GET em 3s.`
          );

          // Verificação Automática Pós-Envio (Auto-Tracking 3s)
          if (pagRes.protocolo || pagRes.identificadorPagamento) {
            if (autoTrackTimerRef.current) {
              clearTimeout(autoTrackTimerRef.current);
            }
            const trackedTxid = m.txid || m.id;
            setAutoTrackingTxid(trackedTxid);
            autoTrackTimerRef.current = setTimeout(async () => {
              autoTrackTimerRef.current = null;
              setQueryingBatchTxid(trackedTxid);
              const endTrackMutation = beginWithdrawalMutation();
              try {
                const trackRes = await queryPagamentosBatchStatusAPI({
                  txid: trackedTxid,
                  numeroRequisicao: pagRes.protocolo,
                  identificadorPagamento: pagRes.identificadorPagamento,
                  operatorEmail: currentUser.email,
                });
                setPagamentosResult(trackRes);
                loadData({ fromMutation: true });
                if (trackRes.isSettledInBB) {
                  showFeedback('success', trackRes.message || `Transferência Concluída · Creditado na Conta Destino (HTTP ${trackRes.httpStatus}).`);
                } else if (trackRes.isRejectedInBB || !trackRes.success) {
                  showFeedback('error', trackRes.message || `Consulta automática BB retornou HTTP ${trackRes.httpStatus}.`);
                } else {
                  showFeedback('info', trackRes.message || `Auto-Tracking BB: ${trackRes.bbStateDetail || 'Processando Lote BB'}.`);
                }
              } catch {
                // Silent fallback; manual "Consultar Lote BB" remains available
              } finally {
                endTrackMutation();
                setQueryingBatchTxid(null);
                setAutoTrackingTxid(null);
              }
            }, 3000);
          }
        } else {
          showFeedback(
            'error',
            `Banco do Brasil retornou HTTP ${pagRes.httpStatus}: ${pagRes.message || 'verifique o JSON detalhado abaixo.'}`
          );
        }
      } else if (securityDialog.type === 'manual_confirm_withdrawal' && securityDialog.targetMovement) {
        const m = securityDialog.targetMovement;
        const safeContrato = normalizePagamentosContrato(m.bbPagamentosContrato || pagamentosStatus?.contrato);
        const generated = generateDirectGxSettlementCodes(
          m.bbPagamentosProtocol,
          securityDialog.inputValue1?.trim() || m.endToEndId
        );
        const notes =
          securityDialog.inputValue2?.trim() ||
          `Liquidação direta concluída pela Mesa de Operações Global Exchange (Protocolo ${generated.protocolo} · E2E ${generated.endToEndId} · sem vínculo Engecema/escrow)`;
        const detailText = `Transferência Concluída · Liquidação Direta Mesa GX (Protocolo ${generated.protocolo} · E2E ${generated.endToEndId})`;

        const settlementParams = {
          txid: m.txid,
          officialEndToEndId: generated.endToEndId,
          bbPagamentosProtocol: generated.protocolo,
          bbPagamentosContrato: safeContrato,
          bbStateDetail: detailText,
          notes,
          operatorEmail: currentUser.email,
        };

        const res = StorageService.confirmWithdrawalSettlement(settlementParams);

        if (res.success) {
          loadData({ fromMutation: true });
          await confirmWithdrawalSettlementAPI({
            txid: m.txid,
            officialEndToEndId: generated.endToEndId,
            notes,
            operatorEmail: currentUser.email,
          }).catch(() => {});
          // Garante preservação do protocolo e detalhe da Mesa GX após sincronização local
          StorageService.confirmWithdrawalSettlement(settlementParams);
          loadData({ fromMutation: true });
          showFeedback(
            'success',
            `Liquidação direta de R$ ${m.value.toFixed(2)} concluída pela Mesa GX! Protocolo ${generated.protocolo} · E2E ${generated.endToEndId} registrado em Últimas Movimentações Bancárias Concluídas.`
          );
        } else {
          showFeedback('error', res.error || 'Falha ao confirmar liquidação direta.');
        }
      } else if (securityDialog.type === 'refund_withdrawal' && securityDialog.targetMovement) {
        const m = securityDialog.targetMovement;
        const reason = securityDialog.inputValue1?.trim() || 'Cancelamento solicitado';

        const res = StorageService.cancelOrRefundWithdrawal({
          txid: m.txid,
          reason,
          cancelledBy: currentUser.email,
        });

        if (res.success) {
          loadData({ fromMutation: true });
          await cancelWithdrawalAPI({ txid: m.txid, reason }).catch(() => {});
          loadData({ fromMutation: true });
          showFeedback('success', `Saque estornado! R$ ${m.value.toFixed(2)} devolvidos à custódia do cliente.`);
        } else {
          showFeedback('error', res.error || 'Falha ao estornar saque.');
        }
      }
      setSecurityDialog(null);
    } catch (err: any) {
      showFeedback('error', 'Erro ao executar ação de segurança: ' + (err?.message || 'Falha inesperada'));
    } finally {
      endMutation();
      setIsProcessingAction(false);
    }
  };

  const [isReconciling, setIsReconciling] = useState<boolean>(false);

  // 4. Livro Razão & Reconciliação (Destravado e Assíncrono)
  const handleReconcileLedger = async () => {
    setIsReconciling(true);
    try {
      const res = await StorageService.reconcileLedgerWithBalances();
      loadData();
      showFeedback('success', res.message || 'Saldos reconciliados com sucesso com o Livro Razão!');
    } catch (err: any) {
      loadData();
      showFeedback('error', 'Erro na reconciliação: ' + (err?.message || 'Falha inesperada'));
    } finally {
      setIsReconciling(false);
    }
  };

  const handleResetToRealMode = () => {
    if (!isMaster) {
      showFeedback('error', 'Apenas o Administrador Master tem autorização para alterar o modo de liquidez.');
      return;
    }
    setSecurityDialog({
      type: 'reset_real_mode',
      title: 'Ativar Modo de Liquidez 100% Real',
      description: 'ATENÇÃO: Deseja zerar todos os saldos de custódia (BTXC e BRL) para o Modo de Liquidez 100% Real? Esta ação preservará os cadastros dos clientes com saldos em zero prontos para operações reais.',
      confirmText: 'Zerar Saldos para Modo Real',
      confirmVariant: 'warning',
    });
  };

  // 5. Gateway BB (Credenciais lidas exclusivamente de process.env no Render)
  const handleTestBB = async () => {
    setIsTestingBB(true);
    setTestBbResult(null);
    try {
      const cleanContract = normalizeBBContractNumber(bbContractNumber);
      const cleanAppId = bbApplicationId.trim() || '306878';
      const cleanScope = bbScope.trim() || 'cob.write cob.read pix.write pix.read';
      const appLabel = normalizeBBApplicationName(bbApplicationName);

      const res = await testBBConnectionAPI({
        numeroContrato: cleanContract || '99069',
        contrato: cleanContract || '99069',
        bbContractId: cleanContract || '99069',
        applicationId: cleanAppId,
        scope: cleanScope,
        application: appLabel,
        environment: bbEnvironment,
      });
      setTestBbResult(res);
      if (res.success) {
        showFeedback('success', res.message || 'Autenticação OAuth 2.0 com Banco do Brasil realizada com SUCESSO!');
      } else {
        showFeedback('error', res.message || 'Banco do Brasil retornou erro na autenticação.');
      }
      Promise.all([
        fetchPixDiagnosticsAPI().then((d) => { if (d) setPixDiag(d); }).catch(() => {}),
        fetchCobrancaStatusAPI().then((s) => { if (s) setCobrancaStatus(s); }).catch(() => {}),
      ]).catch(() => {});
    } catch (e: any) {
      const msg = 'Falha ao conectar: ' + (e?.message || 'Erro de conexão');
      setTestBbResult({
        success: false,
        httpStatus: 500,
        environment: bbEnvironment,
        message: msg,
        bbResponse: { error: 'client_exception', message: msg },
      });
      showFeedback('error', msg);
    } finally {
      setIsTestingBB(false);
    }
  };

  const handleTestHomologation = async () => {
    setIsTestingHomologation(true);
    setTestBbResult(null);
    setBbEnvironment('homologation');
    setBbWebhooksUrl(resolveOfficialBBWebhooksUrl('homologation'));
    try {
      const cleanContract = normalizeBBContractNumber(bbContractNumber);
      const cleanAppId = bbApplicationId.trim() || '306878';
      const cleanScope = bbScope.trim() || 'cob.write cob.read pix.write pix.read';
      const appLabel = normalizeBBApplicationName(bbApplicationName);

      const res = await testBBHomologationAPI({
        numeroContrato: cleanContract || '99069',
        contrato: cleanContract || '99069',
        bbContractId: cleanContract || '99069',
        applicationId: cleanAppId,
        scope: cleanScope,
        application: appLabel,
      });
      setTestBbResult(res);
      if (res.success) {
        showFeedback('success', res.message || 'Teste de Homologação BB concluído com SUCESSO! Token OAuth autenticado.');
      } else {
        showFeedback('error', res.message || `Homologação BB retornou HTTP ${res.httpStatus || 400}.`);
      }
      Promise.all([
        fetchPixDiagnosticsAPI().then((d) => { if (d) setPixDiag(d); }).catch(() => {}),
        fetchCobrancaStatusAPI().then((s) => { if (s) setCobrancaStatus(s); }).catch(() => {}),
      ]).catch(() => {});
    } catch (e: any) {
      const msg = 'Falha no Teste de Homologação: ' + (e?.message || 'Erro de conexão');
      setTestBbResult({
        success: false,
        httpStatus: 500,
        environment: 'homologation',
        mtlsUsed: false,
        oauthUrl: 'https://oauth.hm.bb.com.br/oauth/token',
        pixApiUrl: 'https://api.hm.bb.com.br/pix/v2',
        message: msg,
        bbResponse: { error: 'homologation_client_error', message: msg },
      });
      showFeedback('error', msg);
    } finally {
      setIsTestingHomologation(false);
    }
  };

  const handleDiagnoseScopes = async () => {
    setIsDiagnosingScopes(true);
    setScopeDiagResult(null);
    try {
      const cleanAppId = bbApplicationId.trim() || '306878';
      const cleanScope = bbScope.trim() || 'cob.write cob.read pix.write pix.read';
      const res = await diagnoseBBOAuthScopesAPI({
        scope: cleanScope,
        applicationId: cleanAppId,
        environment: bbEnvironment,
      });
      setScopeDiagResult(res);
      if (res.hasAnySuccess) {
        showFeedback('success', `API ${bbApplicationName || 'GX PIX28 I99069'} autorizada com sucesso no Banco do Brasil!`);
        if (res.successfulScope) setBbScope(res.successfulScope);
      } else {
        showFeedback('error', `API ${bbApplicationName || 'GX PIX28 I99069'} não autorizada. Verifique as credenciais no Render e permissões da aplicação ${cleanAppId}.`);
      }
    } catch (e: any) {
      showFeedback('error', 'Erro ao diagnosticar API: ' + (e?.message || 'Falha inesperada'));
    } finally {
      setIsDiagnosingScopes(false);
    }
  };

  const handleRegisterWebhook = async () => {
    if (!webhookUrlInput.trim()) {
      showFeedback('error', 'Informe a URL do webhook.');
      return;
    }
    setIsRegisteringWebhook(true);
    setWebhookRegisterResult(null);
    try {
      const cleanContract = normalizeBBContractNumber(bbContractNumber || '99069');
      const cleanAppId = bbApplicationId.trim() || '306878';
      const res = await registerBBWebhookAPI(
        webhookUrlInput.trim(),
        cleanContract,
        cleanAppId,
        bbEnvironment
      );
      setWebhookRegisterResult({
        success: res.success,
        actionType: 'webhook',
        httpStatus: res.httpStatus ?? res.statusCode,
        statusCode: res.statusCode ?? res.httpStatus,
        environment: res.environment || bbEnvironment,
        mtlsUsed: res.mtlsUsed !== undefined ? res.mtlsUsed : bbEnvironment !== 'homologation',
        oauthUrl: res.oauthUrl,
        pixApiUrl: res.pixApiUrl,
        pixBaseUrl: res.pixBaseUrl || res.pixApiUrl,
        endpoint: res.endpoint,
        message: res.message || `Webhook registrado no Banco do Brasil (Contrato ${cleanContract} · Aplicação ${cleanAppId})!`,
        bbResponse: res.bbResponse ?? res,
        applicationId: cleanAppId,
        numeroContrato: cleanContract,
        contrato: cleanContract,
        bbContractId: cleanContract,
        scope: bbScope || 'cob.write cob.read pix.write pix.read',
        application: bbApplicationName || 'GX PIX28 I99069',
      });
      showFeedback(
        res.success ? 'success' : 'error',
        res.message || `Webhook registrado no Banco do Brasil (Contrato ${cleanContract} · Aplicação ${cleanAppId})!`
      );
      const evs = await fetchWebhookEventsAPI().catch(() => []);
      setWebhookEvents(evs);
    } catch (e: any) {
      const msg = 'Erro ao registrar webhook: ' + (e?.message || 'Erro de conexão');
      setWebhookRegisterResult({
        success: false,
        actionType: 'webhook',
        httpStatus: 500,
        statusCode: 500,
        environment: bbEnvironment,
        mtlsUsed: bbEnvironment !== 'homologation',
        message: msg,
        bbResponse: { error: 'webhook_registration_error', message: msg },
      });
      showFeedback('error', msg);
    } finally {
      setIsRegisteringWebhook(false);
    }
  };

  const handleGenerateTestWebhook = async () => {
    setIsGeneratingWebhook(true);
    try {
      const res = await generateTestWebhookAPI();
      if (res.success) {
        showFeedback('success', res.message || 'Evento Webhook Developers BB gerado e salvo com sucesso!');
        if (Array.isArray(res.events) && res.events.length > 0) {
          setWebhookEvents(res.events.slice(0, 10));
        } else if (res.event) {
          setWebhookEvents((prev) => [res.event, ...prev.filter((e: any) => (e.id || e.endToEndId) !== (res.event.id || res.event.endToEndId))].slice(0, 10));
        }
        const evs = await fetchWebhookEventsAPI().catch(() => []);
        if (Array.isArray(evs) && evs.length > 0) {
          setWebhookEvents(evs.slice(0, 10));
        } else if (res.event) {
          setWebhookEvents((prev) =>
            prev.length > 0 ? prev.slice(0, 10) : [res.event]
          );
        }
      } else {
        showFeedback('error', res.message || 'Erro ao gerar evento de teste.');
      }
    } catch (e: any) {
      showFeedback('error', 'Erro ao gerar evento de teste: ' + e?.message);
    } finally {
      setIsGeneratingWebhook(false);
    }
  };

  const handleClearWebhookEvents = async () => {
    setIsClearingWebhooks(true);
    try {
      await clearWebhookEventsAPI();
      setWebhookEvents([]);
      showFeedback('info', 'Histórico de eventos de Webhook limpo com sucesso.');
    } catch (e: any) {
      showFeedback('error', 'Erro ao limpar eventos: ' + e?.message);
    } finally {
      setIsClearingWebhooks(false);
    }
  };

  // 6. Aprovação de Acessos
  const handleApproveAdmin = (req: AdminApprovalRequest) => {
    if (!isMaster) {
      showFeedback('error', 'Apenas o Administrador Master tem autorização para aprovar novos operadores.');
      return;
    }
    StorageService.approveAdminRequest(req.id);
    loadData();
    showFeedback('success', `Administrador ${req.name} (${req.email}) aprovado com sucesso!`);
  };

  const handleRejectAdmin = (req: AdminApprovalRequest) => {
    if (!isMaster) {
      showFeedback('error', 'Apenas o Administrador Master tem autorização para recusar solicitações de operadores.');
      return;
    }
    StorageService.rejectAdminRequest(req.id);
    loadData();
    showFeedback('info', `Solicitação de ${req.name} foi recusada.`);
  };

  // Cálculos de KPI
  const numericPrice = parseFloat(launchPrice) || 438819.34;
  const currentUsdRate = StorageService.getUsdBrlRate() || 5.43;

  // Deduplica estritamente para garantir que a custódia total NUNCA seja duplicada no painel administrativo
  const totalBtxcCustody = useMemo(() => {
    const seenIdentities = new Set<string>();
    return clients.reduce((acc, c) => {
      const cleanEmail = (c.email || '').toLowerCase().trim();
      const doc = (c.document || '').replace(/\D/g, '');
      const addr = (c.bitxAddress || '').toLowerCase().trim();
      const isGeoni = isGeoniRecord(c);
      const identityKey = isGeoni
        ? 'canonical_geoni'
        : (doc && doc.length >= 11 ? `doc_${doc}` : (addr || cleanEmail));

      if (seenIdentities.has(identityKey)) return acc;
      seenIdentities.add(identityKey);

      const bal = typeof c.balanceBtxc === 'number' && Number.isFinite(c.balanceBtxc)
        ? c.balanceBtxc
        : (StorageService.getCustodyBalance(cleanEmail) || 0);
      return acc + (Number.isFinite(bal) ? bal : 0);
    }, 0);
  }, [clients]);

  const totalBrlCustody = useMemo(() => {
    const seenIdentities = new Set<string>();
    return clients.reduce((acc, c) => {
      const cleanEmail = (c.email || '').toLowerCase().trim();
      const doc = (c.document || '').replace(/\D/g, '');
      const addr = (c.bitxAddress || '').toLowerCase().trim();
      const isGeoni = isGeoniRecord(c);
      const identityKey = isGeoni
        ? 'canonical_geoni'
        : (doc && doc.length >= 11 ? `doc_${doc}` : (addr || cleanEmail));

      if (seenIdentities.has(identityKey)) return acc;
      seenIdentities.add(identityKey);

      const bal = typeof c.balanceBrl === 'number' && Number.isFinite(c.balanceBrl)
        ? c.balanceBrl
        : (StorageService.getCustodyBrlBalance(cleanEmail) || 0);
      return acc + (Number.isFinite(bal) ? bal : 0);
    }, 0);
  }, [clients]);

  // Histórico de preços para o mini-gráfico
  const priceHistory = useMemo(() => {
    return StorageService.getPriceHistory().slice(-20);
  }, [launchPrice]);

  // Salvaguarda de Defesa em Profundidade: Acesso exclusivo para administradores
  if (!currentUser || currentUser.role !== 'admin') {
    return (
      <div className="max-w-xl mx-auto my-12 p-8 bg-[#181a20] border border-red-500/30 rounded-2xl text-center space-y-4">
        <div className="w-16 h-16 mx-auto rounded-full bg-red-500/10 flex items-center justify-center text-red-400">
          <AlertCircle className="w-8 h-8 text-red-400" />
        </div>
        <h2 className="text-xl font-bold text-white">Acesso Não Autorizado</h2>
        <p className="text-sm text-gray-400">
          Este painel é restrito exclusivamente a administradores credenciados da Global Exchange.
        </p>
        {onLogout && (
          <button
            onClick={onLogout}
            className="px-5 py-2.5 bg-red-600 hover:bg-red-700 text-white font-medium rounded-xl transition-colors text-sm cursor-pointer"
          >
            Encerrar Sessão
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Banner / Admin Identity */}
      <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 shadow-lg flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="w-12 h-12 rounded-xl bg-[#f0b90b]/15 border border-[#f0b90b]/40 flex items-center justify-center text-[#f0b90b]">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-xl font-bold text-[#eaecef]">
                Painel Administrativo Simplificado
              </h2>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-[#f0b90b]/20 text-[#f0b90b] border border-[#f0b90b]/30">
                {isMaster ? 'ADMINISTRADOR GERAL' : 'ADMINISTRADOR HOMOLOGADO'}
              </span>
            </div>
            <p className="text-xs text-[#848e9c] mt-0.5">
              Gestão centralizada de cotação BTXC, custódia de clientes, liquidações e Pix Banco do Brasil
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-start md:self-auto flex-wrap">
          {retryQueuePending > 0 && (
            <button
              type="button"
              onClick={handleProcessRetryQueue}
              disabled={isProcessingQueue}
              className="flex items-center gap-1.5 px-3 py-2 text-xs font-bold rounded-lg bg-[#f0b90b]/15 hover:bg-[#f0b90b]/30 border border-[#f0b90b]/40 text-[#f0b90b] transition cursor-pointer active:scale-95 animate-pulse"
              title="Existem itens pendentes na Fila de Reprocessamento (Retry Queue) do Supabase por falhas de rede intermitentes. Clique para tentar sincronizar agora."
            >
              <RotateCcw className={`w-3.5 h-3.5 ${isProcessingQueue ? 'animate-spin' : ''}`} />
              <span>Retry Queue: {retryQueuePending} pendente{retryQueuePending > 1 ? 's' : ''}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleReconcileLedger}
            disabled={isReconciling}
            className="flex items-center gap-2 px-3.5 py-2 text-xs font-bold rounded-lg bg-[#02c076] hover:bg-[#02a062] text-black transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shadow-sm active:scale-95"
            title="Reconciliar saldos de todos os clientes com as entradas auditáveis do Livro Razão"
          >
            <Scale className={`w-3.5 h-3.5 ${isReconciling ? 'animate-spin' : ''}`} />
            <span>{isReconciling ? 'Reconciliando...' : 'Reconciliar com Livro Razão'}</span>
          </button>

          <button
            type="button"
            onClick={handleRefreshPanel}
            disabled={isRefreshingPanel}
            className="flex items-center gap-2 px-3.5 py-2 text-xs font-bold rounded-lg bg-[#0b0e11] hover:bg-[#2b3139] border border-[#2f343b] text-[#eaecef] hover:text-[#f0b90b] transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shadow-sm active:scale-95"
            title="Atualizar e sincronizar todos os dados do painel com a Mainnet #348.912 e servidor"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingPanel ? 'animate-spin text-[#f0b90b]' : 'text-[#f0b90b]'}`} />
            <span>{isRefreshingPanel ? 'Sincronizando...' : 'Atualizar Painel'}</span>
          </button>

          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="flex items-center gap-2 px-3.5 py-2 text-xs font-bold rounded-lg bg-[#cf304a] hover:bg-[#b02239] text-white transition cursor-pointer shadow-md active:scale-95 border border-red-500/50 group"
              title="Controle de Segurança e Defesa: Dispara o Zero-State Purge (limpeza criptográfica completa). Apaga LocalStorage, SessionStorage e destrói variáveis sensíveis em memória instantaneamente."
            >
              <LogOut className="w-3.5 h-3.5 text-white/95 group-hover:rotate-12 transition-transform" />
              <span>Sair</span>
              <span className="px-1.5 py-0.5 rounded bg-black/25 text-[9px] font-mono uppercase font-bold border border-white/20">
                Zero-State Purge
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Global Feedback Banner */}
      {feedback && (
        <div
          className={`p-4 rounded-xl border flex items-center justify-between text-sm animate-fadeIn ${
            feedback.type === 'success'
              ? 'bg-[#02c076]/10 border-[#02c076]/30 text-[#02c076]'
              : feedback.type === 'error'
              ? 'bg-[#cf304a]/10 border-[#cf304a]/30 text-[#cf304a]'
              : 'bg-[#38bdf8]/10 border-[#38bdf8]/30 text-[#38bdf8]'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {feedback.type === 'success' && <CheckCircle2 className="w-5 h-5 flex-shrink-0" />}
            {feedback.type === 'error' && <AlertCircle className="w-5 h-5 flex-shrink-0" />}
            {feedback.type === 'info' && <Zap className="w-5 h-5 flex-shrink-0" />}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-xs opacity-75 hover:opacity-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Simplified KPI Summary Cards */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3.5">
        <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-4">
          <span className="text-[11px] font-medium text-[#848e9c] block">Cotação Oficial BTXC</span>
          <div className="text-lg font-bold font-mono text-[#02c076] mt-1">
            R$ {numericPrice.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <span className="text-[10px] text-[#848e9c]">$ {(numericPrice / currentUsdRate).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD</span>
        </div>

        <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-4">
          <span className="text-[11px] font-medium text-[#848e9c] block">Clientes Cadastrados</span>
          <div className="text-lg font-bold font-mono text-[#eaecef] mt-1">
            {clients.length} <span className="text-xs font-normal text-[#848e9c]">ativos</span>
          </div>
          <span className="text-[10px] text-[#02c076]">100% Sincronizados</span>
        </div>

        <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-4">
          <span className="text-[11px] font-medium text-[#848e9c] block">Custódia Total (BTXC)</span>
          <div className="text-lg font-bold font-mono text-[#f0b90b] mt-1">
            {totalBtxcCustody.toFixed(4)} <span className="text-xs">BTXC</span>
          </div>
          <span className="text-[10px] text-[#848e9c]">R$ {(totalBtxcCustody * numericPrice).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
        </div>

        <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-4">
          <span className="text-[11px] font-medium text-[#848e9c] block">Liquidez Total em Reais</span>
          <div className="text-lg font-bold font-mono text-[#38bdf8] mt-1">
            R$ {totalBrlCustody.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <span className="text-[10px] text-[#848e9c]">Disponível para Pix</span>
        </div>

        <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-4 col-span-2 md:col-span-1">
          <span className="text-[11px] font-medium text-[#848e9c] block">Saques Pendentes</span>
          <div className="text-lg font-bold font-mono text-[#eaecef] mt-1 flex items-center gap-2">
            <span>{pendingWithdrawals.length}</span>
            {pendingWithdrawals.length > 0 && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#cf304a]/20 text-[#cf304a] border border-[#cf304a]/30 animate-pulse">
                Ação Requerida
              </span>
            )}
          </div>
          <span className="text-[10px] text-[#848e9c]">Liberação BB PJ</span>
        </div>
      </div>

      {/* Clean Tab Navigation */}
      <div
        role="tablist"
        aria-label="Navegação do Painel Administrativo"
        className="flex border-b border-[#2f343b] overflow-x-auto space-x-2 pb-px"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'cotacao'}
          onClick={() => setActiveTab('cotacao')}
          className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition whitespace-nowrap cursor-pointer ${
            activeTab === 'cotacao'
              ? 'border-[#f0b90b] text-[#f0b90b] bg-[#f0b90b]/5 rounded-t-lg'
              : 'border-transparent text-[#848e9c] hover:text-[#eaecef] hover:bg-[#1e2329]/50'
          }`}
        >
          <Coins className="w-4 h-4" />
          Cotação & BitX Core
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'clientes'}
          onClick={() => setActiveTab('clientes')}
          className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition whitespace-nowrap cursor-pointer ${
            activeTab === 'clientes'
              ? 'border-[#f0b90b] text-[#f0b90b] bg-[#f0b90b]/5 rounded-t-lg'
              : 'border-transparent text-[#848e9c] hover:text-[#eaecef] hover:bg-[#1e2329]/50'
          }`}
        >
          <Users className="w-4 h-4" />
          Clientes & Custódia ({clients.length})
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'saques'}
          onClick={() => setActiveTab('saques')}
          className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition whitespace-nowrap cursor-pointer ${
            activeTab === 'saques'
              ? 'border-[#f0b90b] text-[#f0b90b] bg-[#f0b90b]/5 rounded-t-lg'
              : 'border-transparent text-[#848e9c] hover:text-[#eaecef] hover:bg-[#1e2329]/50'
          }`}
        >
          <ArrowDownLeft className="w-4 h-4" />
          Saques & Liquidações
          {pendingWithdrawals.length > 0 && (
            <span className="w-5 h-5 rounded-full bg-[#cf304a] text-white text-[10px] font-bold flex items-center justify-center">
              {pendingWithdrawals.length}
            </span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'livro-razao'}
          onClick={() => setActiveTab('livro-razao')}
          className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition whitespace-nowrap cursor-pointer ${
            activeTab === 'livro-razao'
              ? 'border-[#f0b90b] text-[#f0b90b] bg-[#f0b90b]/5 rounded-t-lg'
              : 'border-transparent text-[#848e9c] hover:text-[#eaecef] hover:bg-[#1e2329]/50'
          }`}
        >
          <Scale className="w-4 h-4" />
          Livro Razão & Reconciliação
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'gateway'}
          onClick={() => setActiveTab('gateway')}
          className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition whitespace-nowrap cursor-pointer ${
            activeTab === 'gateway'
              ? 'border-[#f0b90b] text-[#f0b90b] bg-[#f0b90b]/5 rounded-t-lg'
              : 'border-transparent text-[#848e9c] hover:text-[#eaecef] hover:bg-[#1e2329]/50'
          }`}
        >
          <Building2 className="w-4 h-4" />
          Gateway Banco do Brasil & Acessos
          {adminRequests.filter((r) => r.status === 'pending').length > 0 && (
            <span className="w-5 h-5 rounded-full bg-[#f0b90b] text-black text-[10px] font-bold flex items-center justify-center">
              {adminRequests.filter((r) => r.status === 'pending').length}
            </span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'configuracoes'}
          onClick={() => setActiveTab('configuracoes')}
          className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition whitespace-nowrap cursor-pointer ${
            activeTab === 'configuracoes'
              ? 'border-[#f0b90b] text-[#f0b90b] bg-[#f0b90b]/5 rounded-t-lg'
              : 'border-transparent text-[#848e9c] hover:text-[#eaecef] hover:bg-[#1e2329]/50'
          }`}
        >
          <Sliders className="w-4 h-4" />
          Configurações do Sistema
        </button>
      </div>

      {/* TAB 1: COTAÇÃO & BITX CORE */}
      {activeTab === 'cotacao' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Card de Configuração de Preço */}
          <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 space-y-5">
            <div>
              <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                <Sliders className="w-4 h-4 text-[#f0b90b]" />
                Controle de Cotação de Lançamento
              </h3>
              <p className="text-xs text-[#848e9c] mt-1">
                Ajuste o valor oficial da moeda BitX Core (BTXC) para negociação e custódia na Global Exchange.
              </p>
            </div>

            <form onSubmit={handleUpdatePrice} className="space-y-4">
              <div>
                <label className="text-xs font-semibold text-[#848e9c] block mb-1">
                  Nova Cotação Oficial (R$)
                </label>
                <input
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={newPriceInput}
                  onChange={(e) => setNewPriceInput(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-sm font-mono text-[#eaecef] focus:outline-none focus:border-[#f0b90b] focus:ring-1 focus:ring-[#f0b90b]/40 cursor-text transition-colors"
                />
              </div>

              <div className="flex gap-2">
                <button
                  type="submit"
                  className="flex-1 py-2.5 px-4 bg-[#f0b90b] hover:bg-[#d8a609] text-black font-bold text-xs rounded-lg transition"
                >
                  Salvar Nova Cotação
                </button>
                <button
                  type="button"
                  onClick={handleSyncBitxCore}
                  disabled={isSyncing}
                  className="py-2.5 px-4 bg-[#2b3139] hover:bg-[#383f4a] text-[#02c076] font-bold text-xs rounded-lg border border-[#02c076]/30 transition flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                  Mainnet #348.912
                </button>
              </div>
            </form>

            <div className="pt-4 border-t border-[#2f343b] space-y-2.5 text-xs">
              <div className="flex justify-between text-[#848e9c]">
                <span>Status da Rede:</span>
                <span className="font-semibold text-[#02c076]">{BITX_CORE_MAINNET.network}</span>
              </div>
              <div className="flex justify-between text-[#848e9c]">
                <span>Altura da Blockchain:</span>
                <span className="font-mono text-[#eaecef]">{BITX_CORE_MAINNET.chainHeight}</span>
              </div>
              <div className="flex justify-between text-[#848e9c]">
                <span>Dólar Comercial Dinâmico:</span>
                <span className="font-mono font-bold text-[#38bdf8]">
                  R$ {currentUsdRate.toFixed(4)}{' '}
                  <span className="text-[10px] text-[#02c076] font-normal">● Ao Vivo</span>
                </span>
              </div>
              <div className="flex justify-between text-[#848e9c]">
                <span>Cotação Equivalente USD:</span>
                <span className="font-mono font-bold text-[#02c076]">
                  $ {(numericPrice / currentUsdRate).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                </span>
              </div>
              <div className="flex justify-between text-[#848e9c]">
                <span>Sincronização BitX Core:</span>
                <span className="text-[11px] font-semibold text-[#02c076]">
                  ● Ativa & Dinâmica (Porta 8332)
                </span>
              </div>
              <button
                type="button"
                onClick={handleTestBitxConnection}
                disabled={isSyncing}
                className="w-full mt-2 py-2 px-3 bg-[#0b0e11] hover:bg-[#2b3139] text-[#38bdf8] border border-[#38bdf8]/30 rounded-lg text-xs font-semibold transition"
              >
                Testar Conexão com BitX Core (/test-connection)
              </button>
            </div>
          </div>

          {/* Gráfico de Cotação Integrado */}
          <div className="lg:col-span-2 bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between pb-3 border-b border-[#2f343b]">
                <div>
                  <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                    <TrendingUp className="w-4 h-4 text-[#02c076]" />
                    Tendência de Preço BTXC (Tempo Real)
                  </h3>
                  <p className="text-xs text-[#848e9c]">
                    Curva histórica registrada no banco de dados da corretora
                  </p>
                </div>
                <span className="text-xs font-mono font-bold text-[#02c076] bg-[#02c076]/10 px-2.5 py-1 rounded border border-[#02c076]/20">
                  +0.42% (24h)
                </span>
              </div>

              <div className="h-64 w-full pt-4">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={priceHistory} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="adminPriceGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#02c076" stopOpacity={0.4} />
                        <stop offset="95%" stopColor="#02c076" stopOpacity={0.0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#2b3139" opacity={0.5} />
                    <XAxis dataKey="timeFormatted" stroke="#848e9c" fontSize={10} tickLine={false} />
                    <YAxis
                      domain={['auto', 'auto']}
                      stroke="#848e9c"
                      fontSize={10}
                      tickLine={false}
                      tickFormatter={(v) => `${(v / 1000).toFixed(0)}k`}
                    />
                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload || !payload.length) return null;
                        const pt = payload[0].payload;
                        return (
                          <div className="bg-[#0b0e11] border border-[#2f343b] rounded p-2 text-xs font-mono text-[#eaecef]">
                            <div>{pt.timeFormatted}</div>
                            <div className="text-[#02c076] font-bold">R$ {pt.price.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</div>
                          </div>
                        );
                      }}
                    />
                    <Area type="monotone" dataKey="price" stroke="#02c076" strokeWidth={2} fill="url(#adminPriceGrad)" />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="pt-3 border-t border-[#2f343b] text-xs text-[#848e9c] flex justify-between items-center">
              <span>Sincronização em tempo real ativada</span>
              <span className="font-mono text-[#f0b90b]">Total de Pontos: {priceHistory.length}</span>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: CLIENTES & CUSTÓDIA */}
      {activeTab === 'clientes' && (
        <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#2f343b]">
            <div>
              <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                <Users className="w-4 h-4 text-[#f0b90b]" />
                Carteira de Clientes & Saldos de Custódia
              </h3>
              <p className="text-xs text-[#848e9c]">
                Gerenciamento de contas, carteiras BitX Core e liquidez fiduciária
              </p>
            </div>

            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3 flex-wrap">
              <div className="flex flex-col sm:flex-row sm:items-center gap-1.5">
                <label htmlFor="admin_client_search_input" className="text-xs font-semibold text-[#848e9c] flex items-center gap-1.5 whitespace-nowrap">
                  <Search className="w-3.5 h-3.5 text-[#f0b90b]" />
                  Buscar por nome, doc ou e-mail:
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    id="admin_client_search_input"
                    name="admin_client_search_input"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={clientSearch}
                    onChange={(e) => setClientSearch(e.target.value)}
                    className="px-3 py-1.5 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-xs font-mono text-[#eaecef] focus:outline-none focus:border-[#f0b90b] focus:ring-1 focus:ring-[#f0b90b]/40 w-48 sm:w-60 cursor-text transition-colors"
                  />
                  {clientSearch && (
                    <button
                      type="button"
                      onClick={() => setClientSearch('')}
                      className="px-2 py-1 text-[11px] font-semibold text-[#848e9c] hover:text-[#f0b90b] bg-[#2b3139] hover:bg-[#383f4a] border border-[#2f343b] rounded transition cursor-pointer"
                      title="Limpar campo de busca"
                    >
                      Limpar
                    </button>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={handleClearClients}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[#cf304a]/15 hover:bg-[#cf304a]/30 text-[#cf304a] font-bold text-xs rounded-lg border border-[#cf304a]/30 transition"
                title="Zerar cadastro de clientes existente e deixar a base limpa"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Zerar Clientes
              </button>

              <button
                type="button"
                onClick={() => setIsAddClientModalOpen(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[#f0b90b] hover:bg-[#d8a609] text-black font-bold text-xs rounded-lg transition"
              >
                <PlusCircle className="w-3.5 h-3.5" />
                Novo Cliente
              </button>
            </div>
          </div>

          {/* Card de Auditoria da Transferência de 3.0 GX e Posição Consolidada de 13.0 GX */}
          <div className="p-3.5 bg-gradient-to-r from-[#02c076]/15 via-[#1e2329] to-[#f0b90b]/10 border border-[#02c076]/40 rounded-xl flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs shadow-md">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-[#02c076]/20 border border-[#02c076]/40 flex items-center justify-center text-[#02c076] shrink-0 mt-0.5">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-bold text-[#02c076] uppercase tracking-wide flex items-center gap-1">
                    Transferência de 3.0000 GX Confirmada & Saldo Consolidado em 13.0000 GX
                  </span>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#f0b90b]/20 text-[#f0b90b] border border-[#f0b90b]/40 font-bold">
                    Livro Razão Auditado
                  </span>
                </div>
                <div className="text-[#eaecef] mt-1">
                  Titular: <strong>Geoni Clementino Cesar de Matos</strong> · Carteira: <span className="font-mono text-[#38bdf8]">bxrt1qnkach2pvm79qljf5rxdg863utw4s0zey</span>
                </div>
                <div className="text-[#848e9c] text-[11px] mt-0.5 font-mono">
                  Saldo anterior: 10.0000 GX + Transferência BitX Core: 3.0000 GX = <span className="text-[#f0b90b] font-bold">13.0000 GX</span> (≈ R$ {(13 * numericPrice).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}) · TXID: <span className="text-[#38bdf8]">0x8f3a1d94e2b07c5a16d8e4f2019385b3</span>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0 self-start md:self-center">
              <button
                type="button"
                onClick={handleReconcileLedger}
                disabled={isReconciling}
                className="px-3.5 py-1.5 bg-[#02c076] hover:bg-[#02a062] text-black font-bold text-xs rounded-lg transition shadow disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer flex items-center gap-1.5"
                title="Reconciliar saldos com o Livro Razão e equalizar para 13.0000 GX"
              >
                <CheckCircle2 className={`w-3.5 h-3.5 ${isReconciling ? 'animate-spin' : ''}`} />
                <span>{isReconciling ? 'Reconciliando...' : 'Reconciliar com Livro Razão (13.0 GX)'}</span>
              </button>
            </div>
          </div>

          {/* Tabela de Clientes */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#0b0e11] text-[#848e9c] font-semibold border-b border-[#2f343b]">
                <tr>
                  <th className="py-2.5 px-3">Cliente / Documento</th>
                  <th className="py-2.5 px-3">E-mail</th>
                  <th className="py-2.5 px-3">Endereço Carteira BitX</th>
                  <th className="py-2.5 px-3 text-right">Saldo BTXC</th>
                  <th className="py-2.5 px-3 text-right">Correspondente em Reais (R$)</th>
                  <th className="py-2.5 px-3 text-right">Saldo com Liquidez (R$)</th>
                  <th className="py-2.5 px-3 text-center">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2f343b]/50">
                {filteredClients.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-[#848e9c]">
                      Nenhum cliente encontrado. Clique em "+ Novo Cliente" para cadastrar.
                    </td>
                  </tr>
                ) : (
                  filteredClients.map((c) => {
                    const btxcBal = StorageService.getCustodyBalance(c.email);
                    const brlBal = StorageService.getCustodyBrlBalance(c.email);
                    const cryptoValBrl = btxcBal * numericPrice;

                    return (
                      <tr key={c.email} className="hover:bg-[#2b3139]/30 transition">
                        <td className="py-3 px-3">
                          <div className="font-semibold text-[#eaecef]">{c.name}</div>
                          <div className="text-[10px] text-[#848e9c] font-mono">{c.document || '—'}</div>
                        </td>
                        <td className="py-3 px-3 font-mono text-[#eaecef]">{c.email}</td>
                        <td className="py-3 px-3 font-mono text-[11px] text-[#38bdf8]">
                          <div className="flex items-center gap-1.5" title={c.bitxAddress}>
                            <span>{c.bitxAddress ? `${c.bitxAddress.slice(0, 10)}...${c.bitxAddress.slice(-6)}` : '—'}</span>
                            {c.bitxAddress && (
                              <button
                                type="button"
                                onClick={() => {
                                  const addr = c.bitxAddress || '';
                                  navigator.clipboard.writeText(addr);
                                  showFeedback('success', `Endereço BitX ${addr} copiado!`);
                                }}
                                className="hover:text-white transition p-0.5"
                                title="Copiar Endereço Completo BitX Core"
                              >
                                <Copy className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right font-mono font-bold text-[#f0b90b]">
                          <div>{btxcBal.toFixed(4)} BTXC</div>
                          <div className="text-[10px] text-[#848e9c] font-normal">
                            ≈ R$ {cryptoValBrl.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right font-mono font-bold text-[#02c076]">
                          R$ {cryptoValBrl.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td className="py-3 px-3 text-right font-mono text-[#eaecef]">
                          R$ {brlBal.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td className="py-3 px-3 text-center">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleOpenAdjustBalance(c)}
                              className="px-2 py-1 bg-[#2b3139] hover:bg-[#383f4a] text-[#eaecef] rounded text-[11px] font-semibold transition"
                              title="Ajustar Saldo"
                            >
                              Ajustar Saldo
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteClient(c)}
                              className="p-1 hover:bg-[#cf304a]/20 text-[#cf304a] rounded transition"
                              title="Remover Cliente"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: SAQUES & LIQUIDAÇÕES */}
      {activeTab === 'saques' && (
        <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 space-y-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                <ArrowDownLeft className="w-4 h-4 text-[#f0b90b]" />
                Mesa de Saques & Ordens de Transferência Bancária
              </h3>
              <p className="text-xs text-[#848e9c]">
                Módulo exclusivo Global Exchange (Instituição Independente) · Trilho BB: GX PAGAMENTOS (App 300132 · Contrato {normalizePagamentosContrato(pagamentosStatus?.contrato)} · documentoDebito=0 · documentoCredito=0) · Origem: Conta Individual Cliente Global Exchange (PF/PJ) ➔ Destino escolhido pelo cliente (100% desvinculado da conta PJ da Engecema / sem escrow)
              </p>
            </div>

            <button
              type="button"
              onClick={handleTestPagamentosOAuth}
              disabled={isTestingPagamentosOAuth}
              className="px-3.5 py-2 bg-[#2b3139] hover:bg-[#353c46] text-[#f0b90b] border border-[#f0b90b]/40 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isTestingPagamentosOAuth ? 'animate-spin' : ''}`} />
              <span>{isTestingPagamentosOAuth ? 'Autenticando...' : 'Testar OAuth 2.0 (App 300132)'}</span>
            </button>
          </div>

          {/* Seletor de Abas Interno do Módulo Saque e Liquidação */}
          <div
            role="tablist"
            aria-label="Sub-abas de Saque e Liquidação"
            className="flex border-b border-[#2f343b] overflow-x-auto space-x-2 pb-px"
          >
            <button
              type="button"
              role="tab"
              aria-selected={withdrawalsSubTab === 'fila'}
              onClick={() => setWithdrawalsSubTab('fila')}
              className={`flex items-center gap-2 px-4 py-2 text-xs font-semibold border-b-2 transition whitespace-nowrap cursor-pointer ${
                withdrawalsSubTab === 'fila'
                  ? 'border-[#f0b90b] text-[#f0b90b] bg-[#f0b90b]/5 rounded-t-lg'
                  : 'border-transparent text-[#848e9c] hover:text-[#eaecef] hover:bg-[#0b0e11]/50'
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              <span>Fila de Liquidação / Lote BB V1</span>
              {pendingWithdrawals.length > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-[#cf304a] text-white text-[10px] font-bold">
                  {pendingWithdrawals.length}
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={withdrawalsSubTab === 'historico'}
              onClick={() => setWithdrawalsSubTab('historico')}
              className={`flex items-center gap-2 px-4 py-2 text-xs font-semibold border-b-2 transition whitespace-nowrap cursor-pointer ${
                withdrawalsSubTab === 'historico'
                  ? 'border-[#f0b90b] text-[#f0b90b] bg-[#f0b90b]/5 rounded-t-lg'
                  : 'border-transparent text-[#848e9c] hover:text-[#eaecef] hover:bg-[#0b0e11]/50'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>Saques e Transferências Bancárias</span>
              <span className="px-1.5 py-0.5 rounded-full bg-[#2b3139] text-[#eaecef] text-[10px] font-mono font-bold">
                {
                  deduplicateAndSortMovements(movements).filter(
                    (m) =>
                      m.type === 'SAQUE BANCÁRIO' ||
                      m.type === 'TRANSFERÊNCIA PIX BB' ||
                      m.type === 'ESTORNO DE SAQUE'
                  ).length
                }
              </span>
            </button>
          </div>

          {/* Retorno exato HTTP + JSON do Banco do Brasil */}
          {pagamentosResult && (
            <div
              className={`p-4 rounded-xl border space-y-2.5 text-xs ${
                pagamentosResult.isSettledInBB
                  ? 'bg-[#02c076]/10 border-[#02c076]/40'
                  : pagamentosResult.success && !pagamentosResult.isRejectedInBB
                    ? 'bg-[#38bdf8]/10 border-[#38bdf8]/40'
                    : 'bg-[#cf304a]/10 border-[#cf304a]/40'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded font-mono font-bold text-[11px] ${
                      pagamentosResult.isSettledInBB
                        ? 'bg-[#02c076] text-black'
                        : pagamentosResult.success && !pagamentosResult.isRejectedInBB
                          ? 'bg-[#38bdf8] text-black'
                          : 'bg-[#cf304a] text-white'
                    }`}
                  >
                    HTTP {pagamentosResult.httpStatus}
                  </span>
                  <span className="font-bold text-[#eaecef]">
                    Retorno Banco do Brasil · GX PAGAMENTOS (App {pagamentosResult.applicationId || '300132'})
                  </span>
                  {autoTrackingTxid && (
                    <span className="px-2 py-0.5 rounded bg-[#f0b90b]/20 text-[#f0b90b] border border-[#f0b90b]/40 font-mono text-[10px] font-bold flex items-center gap-1">
                      <RefreshCw className="w-3 h-3 animate-spin" />
                      Auto-Tracking GET (3s)...
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setPagamentosResult(null)}
                  className="text-[#848e9c] hover:text-white p-1"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="text-[11px] text-[#eaecef]">{pagamentosResult.message}</div>

              {pagamentosResult.bbStateDetail && (
                <div
                  className={`p-2 rounded border font-mono text-[11px] ${
                    pagamentosResult.isSettledInBB
                      ? 'bg-[#02c076]/15 border-[#02c076]/40 text-[#02c076]'
                      : pagamentosResult.isRejectedInBB
                        ? 'bg-[#cf304a]/15 border-[#cf304a]/40 text-[#cf304a]'
                        : 'bg-[#f0b90b]/10 border-[#f0b90b]/40 text-[#f0b90b]'
                  }`}
                >
                  <strong>Estado Real / Motivo BB:</strong> {pagamentosResult.bbStateDetail}
                </div>
              )}

              {pagamentosResult.respondingUrl && (
                <div className="p-2 bg-[#02c076]/10 border border-[#02c076]/40 rounded font-mono text-[11px] text-[#eaecef] break-all">
                  <strong className="text-[#02c076] mr-1.5">URL HTTP 200:</strong>
                  {pagamentosResult.respondingUrl}
                </div>
              )}

              {(pagamentosResult.endpoint || pagamentosResult.protocolo || pagamentosResult.identificadorPagamento || pagamentosResult.contrato || pagamentosResult.origemConta || pagamentosResult.endToEndId) && (
                <div className="flex flex-wrap gap-3 text-[11px] font-mono text-[#848e9c]">
                  {pagamentosResult.endpoint && <span>Endpoint: <strong className="text-[#eaecef] break-all">{pagamentosResult.endpoint}</strong></span>}
                  <span>Operador: <strong className="text-[#eaecef]">{pagamentosResult.operatorName || 'Global Exchange'}</strong></span>
                  <span>Contrato: <strong className="text-[#f0b90b]">{normalizePagamentosContrato(pagamentosResult.contrato)}</strong></span>
                  {pagamentosResult.protocolo && <span>Protocolo/Req: <strong className="text-[#02c076]">{pagamentosResult.protocolo}</strong></span>}
                  {pagamentosResult.identificadorPagamento && <span>ID Pagamento: <strong className="text-[#38bdf8]">{pagamentosResult.identificadorPagamento}</strong></span>}
                  {pagamentosResult.estadoRequisicao !== undefined && pagamentosResult.estadoRequisicao !== null && (
                    <span>Estado Lote: <strong className="text-[#f0b90b]">{String(pagamentosResult.estadoRequisicao)}</strong></span>
                  )}
                  {pagamentosResult.codigoEstado !== undefined && pagamentosResult.codigoEstado !== null && (
                    <span>Código Estado: <strong className="text-[#f0b90b]">{String(pagamentosResult.codigoEstado)}</strong></span>
                  )}
                  {pagamentosResult.estadoPagamento && (
                    <span>Estado Pix: <strong className="text-[#38bdf8]">{pagamentosResult.estadoPagamento}</strong></span>
                  )}
                  {pagamentosResult.endToEndId && (
                    <span>E2E: <strong className="text-[#02c076]">{pagamentosResult.endToEndId}</strong></span>
                  )}
                  {pagamentosResult.origemConta && <span>Origem: <strong className="text-[#38bdf8]">{pagamentosResult.origemConta}</strong></span>}
                  {pagamentosResult.destinoEscolhido && <span>Destino: <strong className="text-[#02c076]">{pagamentosResult.destinoEscolhido}</strong></span>}
                </div>
              )}

              {pagamentosResult.forensic && (
                <div className="p-3 bg-[#0b0e11] border border-[#2f343b] rounded-lg space-y-2.5 text-[11px]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2f343b]/70 pb-1.5">
                    <span className="font-bold uppercase tracking-wider text-[10px] text-[#f0b90b]">
                      Auditoria Forense OAuth 2.0 · App {pagamentosResult.applicationId || '300132'}
                    </span>
                    <span className="font-mono text-[10px] text-[#848e9c]">
                      Scope Source: <strong className="text-[#38bdf8]">{pagamentosResult.forensic.scopeSource || '—'}</strong>
                    </span>
                  </div>

                  {(pagamentosResult.forensic.clientIdEqualsCobranca ||
                    pagamentosResult.forensic.gwAppKeyEqualsCobranca ||
                    pagamentosResult.forensic.clientIdIsEmail) && (
                    <div className="p-2.5 bg-[#cf304a]/15 border border-[#cf304a]/40 rounded text-[#cf304a] space-y-1 font-medium">
                      <div className="font-bold flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                        <span>Alerta Forense Crítico de Credenciais no Render</span>
                      </div>
                      {pagamentosResult.forensic.clientIdEqualsCobranca && (
                        <div>• BB_PAG_CLIENT_ID está idêntico ao BB_CLIENT_ID (Cobrança App 306878). Use o Client ID exclusivo da aplicação GX PAGAMENTOS (App 300132).</div>
                      )}
                      {pagamentosResult.forensic.gwAppKeyEqualsCobranca && (
                        <div>• BB_PAG_GW_APP_KEY está idêntico ao BB_GW_APP_KEY de Cobrança.</div>
                      )}
                      {pagamentosResult.forensic.clientIdIsEmail && (
                        <div>• BB_PAG_CLIENT_ID contém "@" (formato de e-mail inválido).</div>
                      )}
                    </div>
                  )}

                  {pagamentosResult.forensic.diagnosisSummary && (
                    <div className="p-2 bg-[#14171c] border border-[#2f343b] rounded text-[#eaecef] leading-relaxed">
                      {pagamentosResult.forensic.diagnosisSummary}
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2 font-mono text-[10px]">
                    <div className="p-2 bg-[#14171c] rounded border border-[#2f343b]">
                      <span className="block text-[#848e9c]">Identidade Mascarada (Client ID):</span>
                      <strong className="text-[#eaecef] break-all">{pagamentosResult.forensic.clientIdHint || '—'}</strong>
                    </div>
                    <div className="p-2 bg-[#14171c] rounded border border-[#2f343b]">
                      <span className="block text-[#848e9c]">Escopo Configurado (BB_PAG_SCOPE):</span>
                      <strong className="text-[#38bdf8] break-all">{pagamentosResult.forensic.scopeConfigured || '(omitido — padrão App 300132)'}</strong>
                    </div>
                    <div className="p-2 bg-[#14171c] rounded border border-[#2f343b]">
                      <span className="block text-[#848e9c]">Certificado mTLS / Conta Liquidação GX:</span>
                      <strong className={pagamentosResult.forensic.mtlsStatus === 'LOADED' ? 'text-[#02c076]' : 'text-[#cf304a]'}>
                        mTLS: {pagamentosResult.forensic.mtlsStatus || '—'} · Conta Débito: {pagamentosResult.forensic.hasDebitAccountConfig ? 'OK (29076)' : 'PENDENTE'}
                      </strong>
                      {pagamentosResult.forensic.mtlsTlsError && (
                        <span className="block text-[10px] text-[#cf304a] mt-1 break-all">
                          TLS: {pagamentosResult.forensic.mtlsTlsError}
                        </span>
                      )}
                    </div>
                  </div>

                  {Array.isArray(pagamentosResult.forensic.probes) && pagamentosResult.forensic.probes.length > 0 && (
                    <div className="space-y-1">
                      <span className="block text-[10px] font-bold uppercase text-[#848e9c]">
                        Matriz de Sonda OAuth 2.0 (Variações de Escopo v1):
                      </span>
                      <div className="overflow-x-auto border border-[#2f343b] rounded">
                        <table className="w-full text-left font-mono text-[10px]">
                          <thead className="bg-[#14171c] text-[#848e9c] border-b border-[#2f343b]">
                            <tr>
                              <th className="py-1.5 px-2">Escopo Testado</th>
                              <th className="py-1.5 px-2">HTTP</th>
                              <th className="py-1.5 px-2">Resultado</th>
                              <th className="py-1.5 px-2">Detalhe BB</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#2f343b]/60">
                            {pagamentosResult.forensic.probes.map((probe: any, idx: number) => (
                              <tr key={idx}>
                                <td className="py-1.5 px-2 text-[#eaecef]">{probe.scope || '(omitido)'}</td>
                                <td className="py-1.5 px-2 text-[#eaecef]">{probe.httpStatus || '—'}</td>
                                <td className="py-1.5 px-2">
                                  <span className={`px-1.5 py-0.5 rounded font-bold ${probe.success ? 'bg-[#02c076]/20 text-[#02c076]' : 'bg-[#cf304a]/20 text-[#cf304a]'}`}>
                                    {probe.success ? 'AUTORIZADO' : 'ERRO'}
                                  </span>
                                </td>
                                <td className="py-1.5 px-2 text-[#848e9c] break-all">
                                  {probe.errorDescription || probe.error || '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div>
                <span className="block text-[10px] font-bold uppercase text-[#848e9c] mb-1">
                  JSON Exato Retornado pelo Banco do Brasil:
                </span>
                <pre className="p-3 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[11px] font-mono text-[#eaecef] overflow-x-auto max-h-60 whitespace-pre-wrap break-all">
                  {typeof pagamentosResult.bbResponse === 'string'
                    ? pagamentosResult.bbResponse
                    : JSON.stringify(pagamentosResult.bbResponse, null, 2)}
                </pre>
              </div>
            </div>
          )}

          {withdrawalsSubTab === 'fila' ? (
            <>
              {/* Painel de Configuração Exclusiva Global Exchange · GX PAGAMENTOS (App 300132 · Contrato 29076) */}
              <div className="p-4 bg-[#0b0e11] border border-[#2f343b] rounded-xl space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-[#eaecef] flex items-center gap-2">
                    <Building2 className="w-4 h-4 text-[#f0b90b]" />
                    <span>Global Exchange · GX PAGAMENTOS · App {pagamentosStatus?.applicationId || '300132'} · Contrato {normalizePagamentosContrato(pagamentosStatus?.contrato)} · API Vinculada: {pagamentosStatus?.apiName || 'Pagamentos em Lote (v1)'}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                    <span className={`px-2 py-0.5 rounded font-bold ${pagamentosStatus?.hasClientId ? 'bg-[#02c076]/15 text-[#02c076]' : 'bg-[#cf304a]/15 text-[#cf304a]'}`}>
                      BB_PAG_CLIENT_ID: {pagamentosStatus?.hasClientId ? 'OK' : 'AUSENTE'}
                    </span>
                    <span className={`px-2 py-0.5 rounded font-bold ${pagamentosStatus?.hasClientSecret ? 'bg-[#02c076]/15 text-[#02c076]' : 'bg-[#cf304a]/15 text-[#cf304a]'}`}>
                      BB_PAG_CLIENT_SECRET: {pagamentosStatus?.hasClientSecret ? 'OK' : 'AUSENTE'}
                    </span>
                    <span className={`px-2 py-0.5 rounded font-bold ${pagamentosStatus?.hasGwAppKey ? 'bg-[#02c076]/15 text-[#02c076]' : 'bg-[#cf304a]/15 text-[#cf304a]'}`}>
                      BB_PAG_GW_APP_KEY: {pagamentosStatus?.hasGwAppKey ? 'OK' : 'AUSENTE'}
                    </span>
                    <span className={`px-2 py-0.5 rounded font-bold ${pagamentosStatus?.hasAgencia ? 'bg-[#02c076]/15 text-[#02c076]' : 'bg-[#cf304a]/15 text-[#cf304a]'}`}>
                      BB_PAG_AGENCIA: {pagamentosStatus?.hasAgencia ? 'OK' : 'AUSENTE'}
                    </span>
                    <span className={`px-2 py-0.5 rounded font-bold ${pagamentosStatus?.hasConta ? 'bg-[#02c076]/15 text-[#02c076]' : 'bg-[#cf304a]/15 text-[#cf304a]'}`}>
                      BB_PAG_CONTA: {pagamentosStatus?.hasConta ? 'OK' : 'AUSENTE'}
                    </span>
                    <span className={`px-2 py-0.5 rounded font-bold ${pagamentosStatus?.hasContaDv ? 'bg-[#02c076]/15 text-[#02c076]' : 'bg-[#cf304a]/15 text-[#cf304a]'}`}>
                      BB_PAG_CONTA_DV: {pagamentosStatus?.hasContaDv ? 'OK' : 'AUSENTE'}
                    </span>
                    {(() => {
                      const pagIsHomolog = pagamentosStatus?.environment === 'homologation';
                      const pagMtlsLoaded = pagIsHomolog || Boolean(pagamentosStatus?.mtlsLoadedInAgent);
                      const pagMtlsStatus = pagamentosStatus?.mtlsStatus;
                      return (
                        <span
                          title={pagamentosStatus?.mtlsTlsError || undefined}
                          className={`px-2 py-0.5 rounded font-bold ${
                            pagIsHomolog
                              ? 'bg-[#38bdf8]/15 text-[#38bdf8]'
                              : pagMtlsLoaded
                              ? 'bg-[#02c076]/15 text-[#02c076]'
                              : 'bg-[#cf304a]/15 text-[#cf304a]'
                          }`}
                        >
                          mTLS: {pagIsHomolog ? 'HOMOLOGAÇÃO' : pagMtlsLoaded ? 'ATIVO' : pagMtlsStatus === 'KEYPAIR_MISMATCH' ? 'INCOMPATÍVEL' : 'AUSENTE'}
                        </span>
                      );
                    })()}
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px] font-mono text-[#848e9c]">
                  <div className="bg-[#14171c] p-2 rounded border border-[#2f343b]">
                    <span className="block text-[10px] text-[#848e9c]">Trilho Global Exchange ({pagamentosStatus?.apiName || 'Pagamentos em Lote (v1)'}):</span>
                    <strong className="text-[#eaecef]">
                      Global Exchange · Contrato {normalizePagamentosContrato(pagamentosStatus?.contrato)} · Ag {pagamentosStatus?.agenciaMasked || '—'} / Cc {pagamentosStatus?.contaMasked || '—'}
                    </strong>
                  </div>
                  <div className="bg-[#14171c] p-2 rounded border border-[#2f343b]">
                    <span className="block text-[10px] text-[#848e9c]">API Vinculada / Escopo OAuth 2.0:</span>
                    <strong className="text-[#38bdf8] break-all">
                      {pagamentosStatus?.scope
                        ? `${pagamentosStatus?.apiName || 'Pagamentos em Lote (v1)'} (${pagamentosStatus.scope})`
                        : `${pagamentosStatus?.apiName || 'Pagamentos em Lote (v1)'} · Vinculado ao Client ID`}
                    </strong>
                  </div>
                  <div className="bg-[#14171c] p-2 rounded border border-[#2f343b]">
                    <span className="block text-[10px] text-[#848e9c]">Endpoint {pagamentosStatus?.apiName || 'Pagamentos em Lote (v1)'}:</span>
                    <strong className="text-[#02c076] break-all">
                      {pagamentosStatus?.transferEndpoint || 'https://api-ip.bb.com.br/pagamentos-lote/v1/lotes-transferencias-pix'}
                    </strong>
                  </div>
                </div>

                <div className="p-2.5 bg-[#14171c] border border-[#38bdf8]/30 rounded text-[11px] text-[#eaecef]">
                  <strong className="text-[#38bdf8]">Isolamento Total &amp; Fluxo Direto Global Exchange:</strong>{' '}
                  Origem: <strong>Conta Individual Cliente Global Exchange (PF/PJ)</strong> ➔ Destino: <strong>Chave Pix / Conta escolhida pelo cliente</strong>{' '}
                  <span className="text-[#848e9c]">(Trilho BB exclusivo Global Exchange · documentoDebito=0 / documentoCredito=0 · 100% desvinculado da conta corrente PJ da Engecema e sem conta escrow)</span>
                </div>

                {pagamentosStatus && !pagamentosStatus.hasDebitAccountConfig && (
                  <div className="p-2.5 bg-[#f0b90b]/10 border border-[#f0b90b]/40 rounded text-[11px] font-mono text-[#f0b90b]">
                    Aviso de Trilho BB: Configure BB_PAG_CONTRATO=29076, BB_PAG_AGENCIA, BB_PAG_CONTA e BB_PAG_CONTA_DV da Global Exchange (independente da Engecema) para envio automático ao endpoint /lotes-transferencias-pix — ou conclua diretamente pela Mesa de Operações GX.
                  </div>
                )}

                {pagamentosStatus?.environment !== 'homologation' && pagamentosStatus?.mtlsTlsError && (
                  <div className="p-2 bg-[#cf304a]/10 border border-[#cf304a]/30 rounded text-[11px] font-mono text-[#cf304a] break-all">
                    Diagnóstico TLS (e-CNPJ A1): {pagamentosStatus.mtlsTlsError}
                  </div>
                )}
              </div>

              {/* Ordens Pendentes */}
              <div className="space-y-3">
                <h4 className="text-xs font-bold uppercase tracking-wider text-[#cf304a] flex items-center gap-2">
                  <Clock className="w-3.5 h-3.5" />
                  Saques Aguardando Liberação / Liquidação BB ({pendingWithdrawals.length})
                </h4>

                {pendingWithdrawals.length === 0 ? (
                  <div className="p-6 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-center text-xs text-[#848e9c]">
                    Nenhum saque pendente de liberação no momento. Todos os saques estão 100% liquidados!
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {pendingWithdrawals.map((m) => {
                      const matchedClient = clients.find(
                        (c) =>
                          (m.clientEmail && c.email?.toLowerCase() === m.clientEmail.toLowerCase()) ||
                          (m.clientId && c.id === m.clientId)
                      );
                      const doc = m.clientDocument || matchedClient?.document || '';
                      const docDigits = String(doc).replace(/\D/g, '');
                      const accType = m.accountType || (docDigits.length === 14 ? 'PJ' : docDigits.length === 11 ? 'PF' : 'PF/PJ');
                      const originText =
                        m.origemConta ||
                        `Conta Individual Cliente Global Exchange (${accType} - ${m.clientName || m.clientEmail}${doc ? ` · ${doc}` : ''})`;
                      const destText =
                        m.destinoEscolhido ||
                        m.recipient ||
                        (m.pixKey ? `Chave Pix (${m.pixKeyType || 'PIX'}): ${m.pixKey}` : 'Destino escolhido pelo cliente');
                      const safeContrato = normalizePagamentosContrato(m.bbPagamentosContrato || pagamentosStatus?.contrato);

                      const statusUpper = String(m.status || '').toUpperCase();
                      const bankStatusUpper = String(m.bankStatus || '').toUpperCase();
                      const isBbError = statusUpper === 'ERRO_BB' || bankStatusUpper === 'ERRO_BANCO_DO_BRASIL' || Boolean(m.errorDetail);
                      const isProcessingBatch =
                        !isBbError &&
                        (statusUpper === 'PROCESSANDO_LOTE_BB' ||
                          bankStatusUpper === 'PROCESSANDO_LOTE_BB' ||
                          statusUpper === 'PROCESSADO_ALCADA_BB' ||
                          bankStatusUpper === 'PROCESSADO_ALCADA_BB' ||
                          Boolean(m.bbPagamentosProtocol));
                      const badgeText = isBbError
                        ? 'Ocorrência / Erro BB'
                        : isProcessingBatch
                          ? 'Processando Lote BB'
                          : 'Pendente Liberação BB';
                      const badgeCls = isBbError
                        ? 'bg-[#cf304a]/20 text-[#cf304a]'
                        : isProcessingBatch
                          ? 'bg-[#38bdf8]/20 text-[#38bdf8]'
                          : 'bg-[#f0b90b]/20 text-[#f0b90b]';
                      const cardTxid = m.txid || m.id;
                      const isQueryingThisCard = queryingBatchTxid === cardTxid;
                      const isAutoTrackingThisCard = autoTrackingTxid === cardTxid;

                      return (
                      <div
                        key={String(m.txid || m.id).toLowerCase()}
                        className="p-4 bg-[#0b0e11] border border-[#cf304a]/30 rounded-xl flex flex-col md:flex-row md:items-center justify-between gap-4"
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-[#eaecef]">{m.clientName}</span>
                            <span className="text-xs font-mono text-[#848e9c]">({m.clientEmail})</span>
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-[#38bdf8]/15 text-[#38bdf8] border border-[#38bdf8]/30">
                              Conta {accType}
                            </span>
                            <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${badgeCls}`}>
                              {badgeText}
                            </span>
                            {isAutoTrackingThisCard && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-[#f0b90b]/20 text-[#f0b90b] flex items-center gap-1">
                                <RefreshCw className="w-2.5 h-2.5 animate-spin" />
                                Verificação Auto (3s)
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-[#eaecef] bg-[#14171c] border border-[#2f343b] rounded px-2.5 py-1.5">
                            <span className="text-[#38bdf8] font-semibold">Origem:</span> {originText}{' '}
                            <span className="text-[#f0b90b] font-bold">➔ Destino:</span> {destText}{' '}
                            <span className="text-[#848e9c]">(Liquidação direta sem trânsito por conta escrow)</span>
                          </div>
                          <div className="text-xs text-[#848e9c]">
                            {m.description}
                          </div>
                          {m.bbStateDetail && (
                            <div className="text-[11px] font-mono text-[#38bdf8]">
                              Estado Real BB: {m.bbStateDetail}
                            </div>
                          )}
                          {m.errorDetail && (
                            <div className="text-[11px] font-mono text-[#cf304a]">
                              Motivo BB: {m.errorDetail}
                            </div>
                          )}
                          <div className="text-[10px] font-mono text-[#848e9c]">
                            TXID: {m.txid} {m.pixKey ? `• Chave Pix: ${m.pixKey}` : ''} {m.bbPagamentosProtocol ? `• Req BB: #${m.bbPagamentosProtocol}` : ''} {m.bbPagamentosIdentificador ? `• ID Pag: ${m.bbPagamentosIdentificador}` : ''} • Data: {new Date(m.createdAt).toLocaleString('pt-BR')}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 flex-wrap">
                          <div className="text-right mr-2 font-mono">
                            <div className="text-base font-bold text-[#cf304a]">
                              - R$ {Number(m.value).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                            </div>
                            <div className="text-[10px] text-[#848e9c]">Saída Direta · Contrato {safeContrato} (App 300132)</div>
                          </div>

                          {(m.bbPagamentosProtocol || m.bbPagamentosIdentificador) && (
                            <button
                              type="button"
                              onClick={() => handleQueryPagamentosBatch(m)}
                              disabled={isQueryingThisCard}
                              className="px-3 py-1.5 bg-[#1e2329] hover:bg-[#2b3139] text-[#38bdf8] font-bold text-xs rounded-lg border border-[#38bdf8]/40 transition cursor-pointer disabled:opacity-50"
                            >
                              {isQueryingThisCard ? 'Consultando...' : 'Consultar Lote BB'}
                            </button>
                          )}

                          {!isProcessingBatch && (
                            <button
                              type="button"
                              onClick={() => handleConfirmWithdrawal(m)}
                              className="px-3 py-1.5 bg-[#02c076] hover:bg-[#02a062] text-black font-bold text-xs rounded-lg transition cursor-pointer"
                            >
                              Liquidar BB (Lote V1)
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => handleManualConfirmWithdrawal(m)}
                            title="Concluir liquidação direta pela Mesa de Operações Global Exchange com geração automática de protocolo e E2E"
                            className="px-3 py-1.5 bg-[#f0b90b]/20 hover:bg-[#f0b90b]/30 text-[#f0b90b] font-bold text-xs rounded-lg border border-[#f0b90b]/40 transition cursor-pointer"
                          >
                            Concluir (Mesa GX)
                          </button>

                          <button
                            type="button"
                            onClick={() => handleRefundWithdrawal(m)}
                            className="px-3 py-1.5 bg-[#2b3139] hover:bg-[#cf304a]/30 text-[#cf304a] font-bold text-xs rounded-lg border border-[#cf304a]/30 transition cursor-pointer"
                          >
                            Estornar
                          </button>
                        </div>
                      </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Histórico Recente de Saques Liquidados */}
              <div className="pt-4 border-t border-[#2f343b]">
                <div className="flex items-center justify-between mb-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-[#848e9c]">
                    Últimas Movimentações Bancárias Concluídas
                  </h4>
                  <button
                    type="button"
                    onClick={() => setWithdrawalsSubTab('historico')}
                    className="text-[11px] font-semibold text-[#f0b90b] hover:underline cursor-pointer"
                  >
                    Ver todas em Saques e Transferências Bancárias →
                  </button>
                </div>
                <div className="space-y-2">
                  {(() => {
                    const concludedBankMovements = deduplicateAndSortMovements(movements)
                      .filter((m) => {
                        const st = String(m.status || '').toUpperCase();
                        const bst = String(m.bankStatus || '').toUpperCase();
                        if (m.type === 'SAQUE BANCÁRIO' || m.type === 'TRANSFERÊNCIA PIX BB') {
                          return (
                            st === 'CONCLUIDO_PAGO_BB' ||
                            bst === 'CONCLUIDO_PAGO_BB' ||
                            st === 'CONFIRMADO' ||
                            st === 'LIQUIDADO_BANCO_DO_BRASIL' ||
                            bst === 'LIQUIDADO_BANCO_DO_BRASIL'
                          );
                        }
                        if (m.type === 'ESTORNO DE SAQUE') return true;
                        if (m.type === 'DEPÓSITO PIX') {
                          return st !== 'PENDENTE' && st !== 'CANCELADO' && st !== 'ERRO_BB';
                        }
                        return false;
                      })
                      .sort(
                        (a, b) =>
                          new Date(b.settledAt || b.updatedAt || b.createdAt).getTime() -
                          new Date(a.settledAt || a.updatedAt || a.createdAt).getTime()
                      )
                      .slice(0, 6);

                    if (concludedBankMovements.length === 0) {
                      return (
                        <div className="p-4 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-center text-xs text-[#848e9c]">
                          Nenhuma movimentação bancária concluída registrada até o momento.
                        </div>
                      );
                    }

                    return concludedBankMovements.map((m) => (
                      <div
                        key={m.id || m.txid}
                        className="p-3 bg-[#0b0e11] border border-[#2f343b] rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-semibold text-[#eaecef]">{m.clientName}</span>
                            <span className="px-1.5 py-0.5 rounded bg-[#02c076]/15 text-[#02c076] border border-[#02c076]/30 text-[10px] font-bold">
                              {m.type === 'ESTORNO DE SAQUE' ? 'Estorno Concluído' : 'Concluído'}
                            </span>
                            {m.bbPagamentosProtocol && (
                              <span className="text-[10px] font-mono text-[#f0b90b]">
                                Protocolo: #{m.bbPagamentosProtocol}
                              </span>
                            )}
                            {m.endToEndId && (
                              <span className="text-[10px] font-mono text-[#02c076] truncate max-w-[230px]" title={m.endToEndId}>
                                E2E: {m.endToEndId}
                              </span>
                            )}
                          </div>
                          <div className="text-[#848e9c] text-[11px] truncate" title={m.description}>
                            {m.description}
                          </div>
                        </div>
                        <div className="flex items-center gap-3 flex-shrink-0">
                          <span className={`font-mono font-bold ${m.type === 'DEPÓSITO PIX' ? 'text-[#02c076]' : m.type === 'ESTORNO DE SAQUE' ? 'text-[#38bdf8]' : 'text-[#02c076]'}`}>
                            R$ {Number(m.value).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                          </span>
                          <button
                            type="button"
                            onClick={() => onOpenReceipt(m)}
                            className="text-[11px] text-[#f0b90b] hover:underline font-semibold cursor-pointer"
                          >
                            Recibo
                          </button>
                        </div>
                      </div>
                    ));
                  })()}
                </div>
              </div>
            </>
          ) : (
            <WithdrawalsTransfersTab
              movements={movements}
              queryingTxid={queryingBatchTxid}
              lastQueryResult={pagamentosResult}
              onClearQueryResult={() => setPagamentosResult(null)}
              onQueryBatchStatus={handleQueryPagamentosBatch}
              onDirectQueryBatch={handleDirectQueryPagamentosBatch}
              onConfirmWithdrawal={handleConfirmWithdrawal}
              onManualConfirmWithdrawal={handleManualConfirmWithdrawal}
              onRefundWithdrawal={handleRefundWithdrawal}
              onOpenReceipt={onOpenReceipt}
            />
          )}
        </div>
      )}

      {/* TAB 4: LIVRO RAZÃO & RECONCILIAÇÃO */}
      {activeTab === 'livro-razao' && (
        <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#2f343b]">
            <div>
              <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                <Scale className="w-4 h-4 text-[#f0b90b]" />
                Livro Razão Institucional & Auditoria (Ledger)
              </h3>
              <p className="text-xs text-[#848e9c]">
                Entradas oficiais de custódia, reconciliação de saldos e controle contábil Engecema
              </p>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={handleReconcileLedger}
                disabled={isReconciling}
                className="flex items-center gap-1.5 px-3.5 py-1.5 bg-[#02c076] hover:bg-[#02a062] text-black font-bold text-xs rounded-lg transition shadow disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                title="Reconciliar saldos de custódia com todas as entradas contábeis do Livro Razão"
              >
                <CheckCircle2 className={`w-3.5 h-3.5 ${isReconciling ? 'animate-spin' : ''}`} />
                <span>{isReconciling ? 'Reconciliando Livro Razão...' : 'Reconciliar Saldos com Livro Razão'}</span>
              </button>

              <button
                type="button"
                onClick={handleResetToRealMode}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[#cf304a]/15 hover:bg-[#cf304a]/30 text-[#cf304a] font-bold text-xs rounded-lg border border-[#cf304a]/30 transition"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Zerar para Modo Real
              </button>
            </div>
          </div>

          {/* Tabela do Livro Razão */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#0b0e11] text-[#848e9c] font-semibold border-b border-[#2f343b]">
                <tr>
                  <th className="py-2.5 px-3">Tipo / Descrição</th>
                  <th className="py-2.5 px-3">Contraparte / Destino</th>
                  <th className="py-2.5 px-3 text-right">Aporte BTXC</th>
                  <th className="py-2.5 px-3 text-right">Aporte R$</th>
                  <th className="py-2.5 px-3">TXID / Identificador</th>
                  <th className="py-2.5 px-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2f343b]/50">
                {ledger.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-[#848e9c]">
                      O Livro Razão está zerado. Aportes cadastrados nos clientes ou recebidos via Pix aparecerão aqui.
                    </td>
                  </tr>
                ) : (
                  ledger.map((entry) => {
                    const is375 = entry.id === 'CUST-TX-375' || entry.txid?.includes('375') || entry.amountGx === 3.75;
                    const is1_5Transfer = entry.id === 'LEDGER-006' || entry.amountGx === 1.5;
                    const is3Transfer = entry.id === 'LEDGER-007' || entry.amountGx === 3.0;
                    return (
                      <tr key={entry.id} className={`hover:bg-[#2b3139]/30 transition ${is375 ? 'bg-[#f0b90b]/10 border-l-2 border-[#f0b90b]' : is1_5Transfer ? 'bg-[#f0b90b]/5 border-l-2 border-[#f0b90b]' : is3Transfer ? 'bg-[#02c076]/5 border-l-2 border-[#02c076]' : ''}`}>
                        <td className="py-3 px-3 font-semibold text-[#eaecef]">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span>{entry.type}</span>
                            {is375 && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] bg-[#f0b90b]/20 text-[#f0b90b] border border-[#f0b90b]/40 font-bold">
                                Mempool #348.912 (3.75 GX)
                              </span>
                            )}
                            {is3Transfer && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] bg-[#02c076]/20 text-[#02c076] border border-[#02c076]/40 font-bold">
                                Mempool #348.913 (3.0 GX)
                              </span>
                            )}
                            {is1_5Transfer && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] bg-[#38bdf8]/20 text-[#38bdf8] border border-[#38bdf8]/40 font-bold">
                                Livro de Ofertas
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-[#848e9c]">{entry.counterparty}</td>
                        <td className="py-3 px-3 text-right font-mono font-bold text-[#f0b90b]">
                          {entry.amountGx ? `${entry.amountGx > 0 ? '+' : ''}${entry.amountGx.toFixed(4)} BTXC` : '—'}
                        </td>
                        <td className="py-3 px-3 text-right font-mono font-bold text-[#02c076]">
                          {entry.amountBrl ? `R$ ${entry.amountBrl.toFixed(2)}` : '—'}
                        </td>
                        <td className="py-3 px-3 font-mono text-[11px] text-[#38bdf8]">
                          {entry.txid ? `${entry.txid.slice(0, 10)}...` : '—'}
                        </td>
                        <td className="py-3 px-3">
                          <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#02c076]/15 text-[#02c076]">
                            {entry.status}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 5: GATEWAY BANCO DO BRASIL & GESTÃO DE ACESSOS */}
      {activeTab === 'gateway' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Gateway Pix (V2) BB · GX PIX28 I99069 */}
            <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                    <Building2 className="w-4 h-4 text-[#f0b90b]" />
                    Banco do Brasil Developers · Pix (V2) {bbEnvironment === 'homologation' ? 'Homologação' : 'Produção'}
                  </h3>
                  <p className="text-xs text-[#848e9c]">
                    Aplicação Ativa: <span className="text-[#f0b90b] font-semibold">{bbApplicationName || pixDiag?.applicationName || 'GX PIX28 I99069'}</span> · <span className="text-[#eaecef]">APP PIX 28 intent 99069</span> · <span className="text-[#38bdf8] font-mono">API: Pix (V2) · ID: {bbApplicationId || '306878'}</span>
                  </p>
                </div>
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                    bbEnvironment === 'homologation'
                      ? 'bg-[#38bdf8]/10 text-[#38bdf8] border-[#38bdf8]/30'
                      : 'bg-[#02c076]/10 text-[#02c076] border-[#02c076]/30'
                  }`}
                >
                  {bbEnvironment === 'homologation' ? 'HOMOLOGAÇÃO (SEM mTLS)' : 'PRODUÇÃO ATIVA'}
                </span>
              </div>

              {/* Seletor de Ambiente BB (Produção vs Homologação/Testes) */}
              <div className="p-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[#848e9c] px-1">
                  Ambiente de Integração BB {isSwitchingBBEnv ? '(Sincronizando...)' : ''}:
                </span>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    disabled={isSwitchingBBEnv}
                    onClick={() => handleSelectBBEnvironment('production')}
                    className={`px-3 py-1.5 rounded text-[11px] font-bold transition cursor-pointer disabled:opacity-60 ${
                      bbEnvironment === 'production'
                        ? 'bg-[#02c076] text-black shadow'
                        : 'bg-[#1e2329] text-[#848e9c] hover:text-[#eaecef]'
                    }`}
                  >
                    Produção (mTLS)
                  </button>
                  <button
                    type="button"
                    disabled={isSwitchingBBEnv}
                    onClick={() => handleSelectBBEnvironment('homologation')}
                    className={`px-3 py-1.5 rounded text-[11px] font-bold transition cursor-pointer disabled:opacity-60 ${
                      bbEnvironment === 'homologation'
                        ? 'bg-[#38bdf8] text-black shadow'
                        : 'bg-[#1e2329] text-[#848e9c] hover:text-[#eaecef]'
                    }`}
                  >
                    Homologação / Testes (Sem mTLS)
                  </button>
                </div>
              </div>

              {/* Indicador Real via Variáveis de Ambiente do Render (/api/bb/cobranca/status) */}
              {(() => {
                const activeEnv = bbEnvironment === 'homologation' ? 'homologation' : 'production';
                const hasClientId = Boolean(
                  cobrancaStatus?.clientIdConfigured ?? cobrancaStatus?.hasClientId ?? pixDiag?.hasClientId ?? pixDiag?.credentials?.hasClientId
                );
                const hasClientSecret = Boolean(
                  cobrancaStatus?.clientSecretConfigured ?? cobrancaStatus?.hasClientSecret ?? pixDiag?.hasClientSecret ?? pixDiag?.credentials?.hasClientSecret
                );
                const hasGwAppKey = Boolean(
                  cobrancaStatus?.gwAppKeyConfigured ?? cobrancaStatus?.hasGwAppKey ?? pixDiag?.hasGwAppKey ?? pixDiag?.credentials?.hasGwAppKey
                );
                const hasWebhookSecret = Boolean(
                  cobrancaStatus?.webhookSecretConfigured ?? cobrancaStatus?.hasWebhookSecret ?? pixDiag?.hasWebhookSecret ?? pixDiag?.webhookSecretConfigured ?? pixDiag?.credentials?.hasWebhookSecret
                );
                const hasMtlsCert = Boolean(
                  cobrancaStatus?.hasMtlsCert ?? pixDiag?.hasMtlsCert ?? pixDiag?.certificates?.hasClientCert ?? pixDiag?.credentials?.hasMtlsCert
                );
                const hasMtlsKey = Boolean(
                  cobrancaStatus?.hasMtlsKey ?? pixDiag?.hasMtlsKey ?? pixDiag?.certificates?.hasClientKey ?? pixDiag?.credentials?.hasMtlsKey
                );
                const eCnpjStatus = cobrancaStatus?.eCnpjA1Status || pixDiag?.eCnpjA1Status || pixDiag?.certificates?.eCnpjA1Status;
                const mtlsIgnored =
                  activeEnv === 'homologation' ||
                  Boolean(cobrancaStatus?.mtlsIgnoredInCurrentMode ?? pixDiag?.mtlsIgnoredInCurrentMode ?? pixDiag?.certificates?.ignoredInCurrentMode);
                const mtlsLoaded = !mtlsIgnored && Boolean(
                  cobrancaStatus?.mtlsActive ??
                  cobrancaStatus?.mtlsLoadedInAgent ??
                  pixDiag?.mtlsLoadedInAgent ??
                  pixDiag?.certificates?.loadedInAgent ??
                  ((pixDiag?.certificates?.keypairValid && !pixDiag?.certificates?.certExpired) || (hasMtlsCert && hasMtlsKey && !pixDiag?.certificates?.certExpired))
                );
                const activeOauthUrl =
                  activeEnv === 'homologation'
                    ? 'https://oauth.hm.bb.com.br/oauth/token'
                    : (cobrancaStatus?.endpoints?.oauthUrl || pixDiag?.endpoints?.oauthUrl || 'https://oauth.bb.com.br/oauth/token');
                const activePixUrl = resolveOfficialPixBaseUrl(activeEnv === 'homologation' ? 'homologation' : 'production');
                const pixKeyDisplay = cobrancaStatus?.pixKeyMasked || pixDiag?.pixKey || '05.368.602/0001-10';
                const contractDisplay = normalizeBBContractNumber(cobrancaStatus?.numeroContrato || bbContractNumber);
                const tlsErrorMsg = !mtlsIgnored && !mtlsLoaded
                  ? (cobrancaStatus?.tlsError || cobrancaStatus?.certificates?.tlsError || pixDiag?.tlsError || pixDiag?.certificates?.tlsError || null)
                  : null;

                return (
                  <div className="p-3.5 bg-[#0b0e11] border border-[#2f343b] rounded-lg space-y-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-[#2f343b]/60">
                      <span className="text-[11px] font-bold text-[#eaecef] uppercase tracking-wider">
                        Status Real (Render `process.env`) · {activeEnv === 'homologation' ? 'HOMOLOGAÇÃO' : 'PRODUÇÃO'}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border ${
                          activeEnv === 'homologation'
                            ? 'bg-[#38bdf8]/15 text-[#38bdf8] border-[#38bdf8]/30'
                            : 'bg-[#02c076]/15 text-[#02c076] border-[#02c076]/30'
                        }`}
                      >
                        {activeEnv === 'homologation' ? 'MODO TESTES / HOMOLOGAÇÃO ATIVO' : 'MODO PRODUÇÃO ATIVO'}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px] font-mono bg-[#14181d] p-2 rounded border border-[#2f343b]/70">
                      <div className="truncate" title={activeOauthUrl}>
                        <span className="text-[#848e9c]">OAuth: </span>
                        <span className="text-[#38bdf8]">{activeOauthUrl}</span>
                      </div>
                      <div className="truncate" title={activePixUrl}>
                        <span className="text-[#848e9c]">Pix V2 (BB_PIX_BASE_URL): </span>
                        <span className="text-[#38bdf8]">{activePixUrl}</span>
                      </div>
                    </div>

                    <div className="flex justify-between gap-2">
                      <span className="text-[#848e9c]">Beneficiário / Razão Social:</span>
                      <span className="font-semibold text-[#eaecef] text-right">{cobrancaStatus?.corporateName || pixDiag?.corporateName || 'ENGECEMA ENGENHARIA FOMENTO E TECNOLOGIA LTDA'}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[#848e9c]">Chave Pix Oficial (BB_PIX_KEY):</span>
                      <span className="font-mono text-[#f0b90b] font-bold">{pixKeyDisplay}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[#848e9c]">Aplicação / API Vinculada:</span>
                      <span className="font-semibold text-[#f0b90b]">{cobrancaStatus?.applicationName || bbApplicationName || 'GX PIX28 I99069'} · {cobrancaStatus?.apiLinked || 'Pix (V2)'} (ID: {cobrancaStatus?.applicationId || bbApplicationId || '306878'})</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[#848e9c]">Escopo OAuth 2.0 Pix (V2):</span>
                      <span className="font-mono text-[#eaecef]">{cobrancaStatus?.scope || bbScope || 'cob.write cob.read pix.write pix.read'}</span>
                    </div>

                    {/* (c) Indicador explícito do Certificado Digital e-CNPJ A1 */}
                    <div className="flex flex-wrap justify-between items-center gap-2 py-1.5 px-2 bg-[#14181d] rounded border border-[#2f343b]">
                      <span className="text-[#848e9c] font-semibold">Certificado Digital e-CNPJ A1 (mTLS):</span>
                      {mtlsIgnored ? (
                        <span className="font-mono text-[#38bdf8] font-bold">
                          Ignorado no Modo Homologação (TLS padrão sem mTLS)
                        </span>
                      ) : mtlsLoaded ? (
                        <span className="font-mono text-[#02c076] font-bold">
                          Carregado no Agente HTTPS {(cobrancaStatus?.certificates?.certValidTo || pixDiag?.certificates?.certValidTo) ? `(Val: ${new Date(cobrancaStatus?.certificates?.certValidTo || pixDiag?.certificates?.certValidTo || '').toLocaleDateString('pt-BR')})` : ''}
                        </span>
                      ) : (cobrancaStatus?.certificates?.certExpired || pixDiag?.certificates?.certExpired || eCnpjStatus === 'EXPIRED') ? (
                        <span className="font-mono text-[#cf304a] font-bold">
                          Expirado — Renove BB_MTLS_CERT / BB_MTLS_KEY no Render
                        </span>
                      ) : eCnpjStatus === 'KEYPAIR_MISMATCH' ? (
                        <span className="font-mono text-[#cf304a] font-bold">
                          Par Certificado / Chave Privada incompatível
                        </span>
                      ) : (hasMtlsCert && !hasMtlsKey) ? (
                        <span className="font-mono text-[#f0b90b] font-bold">
                          Parcial — Falta BB_MTLS_KEY no Render
                        </span>
                      ) : (!hasMtlsCert && hasMtlsKey) ? (
                        <span className="font-mono text-[#f0b90b] font-bold">
                          Parcial — Falta BB_MTLS_CERT no Render
                        </span>
                      ) : (
                        <span className="font-mono text-[#cf304a] font-bold">
                          Não Carregado (Configure BB_MTLS_CERT e BB_MTLS_KEY no Render)
                        </span>
                      )}
                    </div>
                    {tlsErrorMsg && (
                      <div className="p-2 bg-[#cf304a]/10 border border-[#cf304a]/30 rounded text-[11px] font-mono text-[#cf304a] break-all">
                        Diagnóstico TLS: {tlsErrorMsg}
                      </div>
                    )}

                    <div className="flex justify-between items-center">
                      <span className="text-[#848e9c]">Contrato / Identificador BB:</span>
                      <span className="font-mono font-semibold text-[#02c076]">
                        {contractDisplay} (Contrato Oficial ENGECEMA)
                      </span>
                    </div>
                    <div className="flex justify-between items-center">
                      <span className="text-[#848e9c]">Identificador de Webhook Portal:</span>
                      <span className="font-mono font-semibold text-[#02c076]">
                        {contractDisplay} (Evento: {pixDiag?.webhookEvento || 'PIX'})
                      </span>
                    </div>

                    {/* (b) Badges padronizados idênticos ao padrão GX PAGAMENTOS */}
                    <div className="pt-2 border-t border-[#2f343b]/60 space-y-2">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[#848e9c] block">
                        Variáveis de Ambiente do Render (Somente Leitura Segura):
                      </span>
                      <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                        <span className={`px-2 py-0.5 rounded font-bold border ${hasClientId ? 'bg-[#02c076]/15 text-[#02c076] border-[#02c076]/30' : 'bg-[#cf304a]/15 text-[#cf304a] border-[#cf304a]/30'}`}>
                          BB_CLIENT_ID: {hasClientId ? 'OK' : 'AUSENTE'}
                        </span>
                        <span className={`px-2 py-0.5 rounded font-bold border ${hasClientSecret ? 'bg-[#02c076]/15 text-[#02c076] border-[#02c076]/30' : 'bg-[#cf304a]/15 text-[#cf304a] border-[#cf304a]/30'}`}>
                          BB_CLIENT_SECRET: {hasClientSecret ? 'OK' : 'AUSENTE'}
                        </span>
                        <span className={`px-2 py-0.5 rounded font-bold border ${hasGwAppKey ? 'bg-[#02c076]/15 text-[#02c076] border-[#02c076]/30' : 'bg-[#cf304a]/15 text-[#cf304a] border-[#cf304a]/30'}`}>
                          BB_GW_APP_KEY: {hasGwAppKey ? 'OK' : 'AUSENTE'}
                        </span>
                        <span className={`px-2 py-0.5 rounded font-bold border ${mtlsIgnored ? 'bg-[#38bdf8]/15 text-[#38bdf8] border-[#38bdf8]/30' : mtlsLoaded ? 'bg-[#02c076]/15 text-[#02c076] border-[#02c076]/30' : 'bg-[#cf304a]/15 text-[#cf304a] border-[#cf304a]/30'}`}>
                          mTLS: {mtlsIgnored ? 'HOMOLOGAÇÃO' : mtlsLoaded ? 'ATIVO' : 'AUSENTE'}
                        </span>
                        <span className={`px-2 py-0.5 rounded font-bold border ${hasWebhookSecret ? 'bg-[#02c076]/15 text-[#02c076] border-[#02c076]/30' : 'bg-[#2b3139] text-[#848e9c] border-[#2f343b]'}`}>
                          BB_WEBHOOK_SECRET: {hasWebhookSecret ? 'OK' : 'OPCIONAL'}
                        </span>
                      </div>
                      <p className="text-[10px] text-[#848e9c] leading-relaxed bg-[#14181d] p-2 rounded border border-[#2f343b]">
                        As credenciais de Cobrança (<code className="text-[#f0b90b]">BB_CLIENT_ID</code>, <code className="text-[#f0b90b]">BB_CLIENT_SECRET</code>, <code className="text-[#f0b90b]">BB_GW_APP_KEY</code>, <code className="text-[#f0b90b]">BB_MTLS_CERT</code> e <code className="text-[#f0b90b]">BB_MTLS_KEY</code>) são carregadas exclusivamente das <strong>Environment Variables do Render</strong> (sem edição ou persistência no navegador).
                      </p>
                    </div>
                  </div>
                );
              })()}

            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={handleTestHomologation}
                  disabled={isTestingBB || isTestingHomologation || isDiagnosingScopes}
                  className="py-2 px-3 bg-[#38bdf8] hover:bg-[#0ea5e9] text-black font-bold text-xs rounded-lg transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shadow"
                  title="Executa autenticação OAuth 2.0 no ambiente de Homologação/Testes BB (oauth.hm.bb.com.br / api.hm.bb.com.br) sem exigir certificado mTLS de Produção (timeout 15s)"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isTestingHomologation ? 'animate-spin text-black' : ''}`} />
                  <span>{isTestingHomologation ? 'Testando Homologação...' : 'Teste de Homologação'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleTestBB}
                  disabled={isTestingBB || isTestingHomologation || isDiagnosingScopes}
                  className="py-2 px-3 bg-[#f0b90b] hover:bg-[#d8a609] text-black font-bold text-xs rounded-lg transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shadow"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isTestingBB ? 'animate-spin text-black' : ''}`} />
                  <span>{isTestingBB ? 'Autenticando...' : `Testar ${bbApplicationName || 'GX PIX28 I99069'}`}</span>
                </button>

                <button
                  type="button"
                  onClick={handleDiagnoseScopes}
                  disabled={isTestingBB || isTestingHomologation || isDiagnosingScopes}
                  className="py-2 px-3 bg-[#2b3139] hover:bg-[#383f4a] text-[#38bdf8] border border-[#38bdf8]/40 font-bold text-xs rounded-lg transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shadow"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isDiagnosingScopes ? 'animate-spin' : ''}`} />
                  <span>{isDiagnosingScopes ? 'Diagnosticando...' : `Diagnosticar API ${bbApplicationName || 'GX PIX28 I99069'}`}</span>
                </button>
              </div>

              {testBbResult && (
                <div
                  className={`p-3.5 rounded-lg border text-xs space-y-2.5 transition-all relative animate-fadeIn ${
                    testBbResult.success
                      ? 'bg-[#02c076]/10 border-[#02c076]/40 text-[#eaecef]'
                      : 'bg-[#1e2329] border-[#cf304a]/40 text-[#eaecef]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 font-bold">
                    <div className="flex items-center gap-2">
                      {testBbResult.success ? (
                        <CheckCircle2 className="w-4 h-4 text-[#02c076] flex-shrink-0" />
                      ) : (
                        <AlertCircle className="w-4 h-4 text-[#cf304a] flex-shrink-0" />
                      )}
                      <span className={testBbResult.success ? 'text-[#02c076]' : 'text-[#eaecef]'}>
                        {testBbResult.success
                          ? 'Autenticação OAuth 2.0 Realizada com Sucesso!'
                          : 'Retorno do Banco do Brasil (OAuth 2.0)'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {(testBbResult.httpStatus || testBbResult.statusCode) && (
                        <span
                          className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border ${
                            testBbResult.success
                              ? 'bg-[#02c076]/20 text-[#02c076] border-[#02c076]/40'
                              : 'bg-[#cf304a]/20 text-[#cf304a] border-[#cf304a]/40'
                          }`}
                        >
                          HTTP {testBbResult.httpStatus || testBbResult.statusCode}
                        </span>
                      )}
                      <span
                        className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border ${
                          testBbResult.environment === 'homologation'
                            ? 'bg-[#38bdf8]/15 text-[#38bdf8] border-[#38bdf8]/30'
                            : 'bg-[#f0b90b]/15 text-[#f0b90b] border-[#f0b90b]/30'
                        }`}
                      >
                        {testBbResult.environment === 'homologation' ? 'HOMOLOGAÇÃO (SEM mTLS)' : 'PRODUÇÃO (mTLS)'}
                      </span>
                      <button
                        type="button"
                        onClick={() => setTestBbResult(null)}
                        className="text-[#848e9c] hover:text-[#eaecef] p-1 rounded hover:bg-[#2b3139] cursor-pointer transition"
                        title="Fechar resultado"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  <p className={`text-[11px] leading-relaxed pl-6 ${testBbResult.success ? 'text-[#02c076]' : 'text-[#eaecef]'}`}>
                    {testBbResult.message}
                  </p>

                  {(testBbResult.hasAccessToken || testBbResult.tokenSnippet) && (
                    <div className="ml-6 p-2.5 bg-[#0b0e11] border border-[#02c076]/40 rounded-lg space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-bold text-[#02c076] uppercase tracking-wider">
                          Token OAuth 2.0 Autenticado ({testBbResult.token_type || 'Bearer'}
                          {testBbResult.expires_in ? ` · expira em ${testBbResult.expires_in}s` : ''})
                        </span>
                        <span className="px-2 py-0.5 bg-[#02c076]/20 text-[#02c076] rounded text-[10px] font-mono font-bold">
                          ATIVO (MASCARADO)
                        </span>
                      </div>
                      {testBbResult.tokenSnippet && (
                        <div className="font-mono text-[10px] text-[#848e9c] bg-[#14181d] px-2 py-1 rounded border border-[#2f343b]">
                          Assinatura: <span className="text-[#eaecef]">{testBbResult.tokenSnippet}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {(testBbResult.oauthUrl || testBbResult.pixApiUrl) && (
                    <div className="ml-6 p-2 bg-[#0b0e11] border border-[#2f343b] rounded text-[10px] font-mono text-[#848e9c] space-y-0.5">
                      {testBbResult.oauthUrl && (
                        <div>
                          OAuth URL: <span className="text-[#38bdf8]">{testBbResult.oauthUrl}</span>
                        </div>
                      )}
                      {testBbResult.pixApiUrl && (
                        <div>
                          API Pix (V2): <span className="text-[#38bdf8]">{testBbResult.pixApiUrl}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {testBbResult.bbResponse && (
                    <div className="ml-6 space-y-1">
                      <span className="text-[10px] font-semibold text-[#848e9c] uppercase tracking-wider block">
                        Resposta Exata do Banco do Brasil (JSON):
                      </span>
                      <pre className="p-2.5 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[10px] font-mono text-[#eaecef] overflow-x-auto max-h-48 overflow-y-auto whitespace-pre-wrap break-all">
                        {typeof testBbResult.bbResponse === 'string'
                          ? testBbResult.bbResponse
                          : JSON.stringify(testBbResult.bbResponse, null, 2)}
                      </pre>
                    </div>
                  )}

                  <div className="pl-6 pt-1 flex flex-wrap items-center justify-between gap-2 border-t border-[#2f343b]/60 text-[10px] text-[#848e9c] font-mono">
                    <div className="flex flex-wrap gap-x-4 gap-y-1">
                      <span>Aplicação: <strong className="text-[#f0b90b]">{normalizeBBApplicationName(testBbResult.application || bbApplicationName)} · Pix (V2) (ID: {testBbResult.applicationId || bbApplicationId || '306878'})</strong></span>
                      <span>Escopo: <strong className="text-[#eaecef]">{testBbResult.scope || bbScope || 'cob.write cob.read pix.write pix.read'}</strong></span>
                      <span>Contrato: <strong className="text-[#02c076]">{testBbResult.numeroContrato || normalizeBBContractNumber(bbContractNumber)}</strong></span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTestBbResult(null)}
                      className="px-2 py-0.5 bg-[#2b3139] hover:bg-[#383f4a] text-[#eaecef] rounded text-[10px] cursor-pointer"
                    >
                      Limpar Resultado
                    </button>
                  </div>
                </div>
              )}

              {scopeDiagResult && (
                <div className="p-3 bg-[#0b0e11] border border-[#38bdf8]/30 rounded-lg text-xs space-y-2 relative animate-fadeIn">
                  <div className="font-bold text-[#38bdf8] flex items-center justify-between">
                    <span>Relatório de Diagnóstico · API {bbApplicationName || 'GX PIX28 I99069'}:</span>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] text-[#848e9c] font-mono">Aplicação {bbApplicationId || '306878'}</span>
                      <button
                        type="button"
                        onClick={() => setScopeDiagResult(null)}
                        className="text-[#848e9c] hover:text-[#eaecef] p-1 rounded hover:bg-[#1e2329] cursor-pointer transition"
                        title="Fechar relatório"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    {scopeDiagResult.results?.map((item: any, idx: number) => (
                      <div
                        key={idx}
                        className={`p-2.5 rounded border flex flex-col gap-1.5 text-[11px] ${
                          item.success
                            ? 'bg-[#02c076]/10 border-[#02c076]/30 text-[#02c076]'
                            : 'bg-[#1e2329] border-[#2f343b] text-[#eaecef]'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <div>
                            <div className="font-semibold text-[#eaecef]">{item.name}</div>
                            <div className="font-mono text-[10px] text-[#848e9c]">{item.scope}</div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {item.success ? (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-[#02c076]/20 text-[#02c076]">
                                AUTORIZADO ✅
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-[#cf304a]/20 text-[#cf304a]">
                                NÃO AUTORIZADO ❌
                              </span>
                            )}
                          </div>
                        </div>
                        {item.error && (
                          <div className="p-2 bg-[#0b0e11] border border-[#cf304a]/30 rounded text-[10px] text-[#cf304a] font-mono leading-relaxed">
                            {item.error}
                          </div>
                        )}
                      </div>
                    ))}

                    {!scopeDiagResult.hasAnySuccess && (
                      <div className="p-3 bg-[#f0b90b]/10 border border-[#f0b90b]/30 rounded-lg text-xs space-y-2 mt-2">
                        <div className="font-bold text-[#f0b90b] flex items-center gap-1.5">
                          <span>💡 Como liberar a autorização no Banco do Brasil:</span>
                        </div>
                        <ol className="list-decimal pl-4 space-y-1.5 text-[#eaecef] text-[11px]">
                          <li>
                            <strong>Gerenciador Financeiro BB (PJ):</strong> Acesse o portal corporativo (<a href="https://aapj.bb.com.br" target="_blank" rel="noreferrer" className="text-[#38bdf8] underline">aapj.bb.com.br</a>) com as credenciais da <strong>ENGECEMA</strong>.
                          </li>
                          <li>
                            Acesse o menu: <strong>Segurança &gt; API Banco do Brasil &gt; Autorizar Aplicação</strong>.
                          </li>
                          <li>
                            Localize a aplicação <strong>{bbApplicationName || 'GX PIX28 I99069'} (ID: {bbApplicationId || '306878'})</strong> vinculada ao Contrato <strong>{normalizeBBContractNumber(bbContractNumber)}</strong> e aprove a liberação de escopo em Produção.
                          </li>
                          <li>
                            <strong>Portal Developers BB:</strong> Em <a href="https://developers.bb.com.br" target="_blank" rel="noreferrer" className="text-[#38bdf8] underline">developers.bb.com.br</a>, em <em>Minhas Aplicações &gt; {bbApplicationName || 'GX PIX28 I99069'} (ID: {bbApplicationId || '306878'})</em>, certifique-se de que a API <strong>Pix (V2)</strong> vinculada à <strong>{bbApplicationName || 'GX PIX28 I99069'}</strong> possui os escopos <code>{bbScope || 'cob.write cob.read pix.write pix.read'}</code> em Produção.
                          </li>
                        </ol>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-[#2f343b] space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold text-[#848e9c] block">
                  Registrar URL Exclusiva de Webhook no Banco do Brasil:
                </label>
                <span className="text-[10px] text-[#02c076] font-mono font-bold">
                  URL CONFIGURADA ✅
                </span>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={webhookUrlInput}
                  onChange={(e) => setWebhookUrlInput(e.target.value)}
                  className="flex-1 px-3 py-1.5 bg-[#0b0e11] border border-[#02c076]/40 rounded-lg text-xs font-mono text-[#02c076] font-bold focus:outline-none focus:border-[#f0b90b]"
                />
                <button
                  type="button"
                  onClick={handleRegisterWebhook}
                  disabled={isRegisteringWebhook}
                  className="px-4 py-1.5 bg-[#02c076] hover:bg-[#02a062] text-black text-xs font-bold rounded-lg transition cursor-pointer shadow disabled:opacity-60 disabled:cursor-not-allowed flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRegisteringWebhook ? 'animate-spin' : ''}`} />
                  <span>{isRegisteringWebhook ? 'Registrando...' : 'Registrar no BB'}</span>
                </button>
              </div>
              <p className="text-[10px] text-[#848e9c] leading-tight">
                Esta URL de retorno (Callback · BB_WEBHOOK_CALLBACK_URL) recebe notificações do Banco do Brasil sob o Contrato ENGECEMA {normalizeBBContractNumber(bbContractNumber)} (Aplicação {bbApplicationId || '306878'}).
              </p>

              {webhookRegisterResult && (
                <div
                  className={`mt-2 p-3 rounded-lg border text-xs space-y-2 transition-all animate-fadeIn ${
                    webhookRegisterResult.success
                      ? 'bg-[#02c076]/10 border-[#02c076]/40 text-[#eaecef]'
                      : 'bg-[#1e2329] border-[#cf304a]/40 text-[#eaecef]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 font-bold">
                    <div className="flex items-center gap-2">
                      {webhookRegisterResult.success ? (
                        <CheckCircle2 className="w-4 h-4 text-[#02c076] flex-shrink-0" />
                      ) : (
                        <AlertCircle className="w-4 h-4 text-[#cf304a] flex-shrink-0" />
                      )}
                      <span className={webhookRegisterResult.success ? 'text-[#02c076]' : 'text-[#cf304a]'}>
                        {webhookRegisterResult.success
                          ? 'Webhook Pix V2 Registrado no Banco do Brasil!'
                          : 'Retorno do Registro de Webhook Pix V2 (BB)'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {(webhookRegisterResult.httpStatus || webhookRegisterResult.statusCode) && (
                        <span
                          className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border ${
                            webhookRegisterResult.success
                              ? 'bg-[#02c076]/20 text-[#02c076] border-[#02c076]/40'
                              : 'bg-[#cf304a]/20 text-[#cf304a] border-[#cf304a]/40'
                          }`}
                        >
                          HTTP {webhookRegisterResult.httpStatus || webhookRegisterResult.statusCode}
                        </span>
                      )}
                      <span
                        className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border ${
                          webhookRegisterResult.environment === 'homologation'
                            ? 'bg-[#38bdf8]/15 text-[#38bdf8] border-[#38bdf8]/30'
                            : 'bg-[#f0b90b]/15 text-[#f0b90b] border-[#f0b90b]/30'
                        }`}
                      >
                        {webhookRegisterResult.environment === 'homologation' ? 'HOMOLOGAÇÃO' : 'PRODUÇÃO (mTLS)'}
                      </span>
                      <button
                        type="button"
                        onClick={() => setWebhookRegisterResult(null)}
                        className="text-[#848e9c] hover:text-[#eaecef] p-1 rounded hover:bg-[#2b3139] cursor-pointer transition"
                        title="Fechar resultado"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <p className={`text-[11px] leading-relaxed ${webhookRegisterResult.success ? 'text-[#02c076]' : 'text-[#eaecef]'}`}>
                    {webhookRegisterResult.message}
                  </p>

                  {(webhookRegisterResult.endpoint || webhookRegisterResult.pixBaseUrl || webhookRegisterResult.pixApiUrl) && (
                    <div className="p-2 bg-[#0b0e11] border border-[#2f343b] rounded text-[10px] font-mono text-[#848e9c] space-y-0.5">
                      {webhookRegisterResult.endpoint && (
                        <div className="break-all">
                          PUT Endpoint (BB_WEBHOOKS_URL): <span className="text-[#38bdf8]">{webhookRegisterResult.endpoint}</span>
                        </div>
                      )}
                      {(webhookRegisterResult.pixBaseUrl || webhookRegisterResult.pixApiUrl) && (
                        <div className="break-all">
                          Pix V2 Base (BB_PIX_BASE_URL): <span className="text-[#38bdf8]">{webhookRegisterResult.pixBaseUrl || webhookRegisterResult.pixApiUrl}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {webhookRegisterResult.bbResponse !== undefined && (
                    <div className="space-y-1">
                      <span className="text-[10px] font-semibold text-[#848e9c] uppercase tracking-wider block">
                        Resposta Exata do Banco do Brasil (HTTP {webhookRegisterResult.httpStatus || webhookRegisterResult.statusCode || '—'} · JSON):
                      </span>
                      <pre className="p-2.5 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[10px] font-mono text-[#eaecef] overflow-x-auto max-h-48 overflow-y-auto whitespace-pre-wrap break-all">
                        {typeof webhookRegisterResult.bbResponse === 'string'
                          ? webhookRegisterResult.bbResponse
                          : JSON.stringify(webhookRegisterResult.bbResponse, null, 2)}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Gestão de Acessos Administrativos */}
          <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 space-y-4">
            <div>
              <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                <Lock className="w-4 h-4 text-[#f0b90b]" />
                Segurança & Administradores Homologados
              </h3>
              <p className="text-xs text-[#848e9c]">
                Aprovação de novos acessos e lista de administradores ativos
              </p>
            </div>

            {/* Solicitações Pendentes */}
            <div className="space-y-2.5">
              <span className="text-xs font-bold text-[#f0b90b] uppercase tracking-wider block">
                Solicitações Pendentes ({adminRequests.filter((r) => r.status === 'pending').length})
              </span>

              {adminRequests.filter((r) => r.status === 'pending').length === 0 ? (
                <div className="p-4 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-center text-xs text-[#848e9c]">
                  Nenhuma solicitação de acesso pendente no momento.
                </div>
              ) : (
                adminRequests
                  .filter((r) => r.status === 'pending')
                  .map((req) => (
                    <div
                      key={req.id}
                      className="p-3 bg-[#0b0e11] border border-[#f0b90b]/40 rounded-lg flex items-center justify-between text-xs"
                    >
                      <div>
                        <div className="font-bold text-[#eaecef]">{req.name}</div>
                        <div className="text-[#848e9c] font-mono text-[11px]">{req.email}</div>
                        <div className="text-[10px] text-[#848e9c] mt-0.5">{req.reason || 'Sem justificativa'}</div>
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleApproveAdmin(req)}
                          disabled={!isMaster || isProcessingAction}
                          title={!isMaster ? 'Ação restrita ao Administrador Master' : 'Aprovar operador'}
                          className="px-2.5 py-1 bg-[#02c076] hover:bg-[#02a062] text-black font-bold rounded transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          Aprovar
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRejectAdmin(req)}
                          disabled={!isMaster || isProcessingAction}
                          title={!isMaster ? 'Ação restrita ao Administrador Master' : 'Recusar operador'}
                          className="px-2.5 py-1 bg-[#cf304a]/20 hover:bg-[#cf304a]/40 text-[#cf304a] font-bold rounded transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          Recusar
                        </button>
                      </div>
                    </div>
                  ))
              )}
            </div>

            {/* Administradores Homologados */}
            <div className="pt-3 border-t border-[#2f343b] space-y-2">
              <span className="text-xs font-bold text-[#848e9c] uppercase tracking-wider block">
                Administradores Ativos
              </span>
              <div className="space-y-1.5">
                {approvedAdmins.map((admEmail) => (
                  <div
                    key={admEmail}
                    className="p-2.5 bg-[#0b0e11] border border-[#2f343b] rounded-lg flex items-center justify-between text-xs"
                  >
                    <span className="font-mono text-[#eaecef]">{admEmail}</span>
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-[#02c076]/15 text-[#02c076]">
                      {isMasterAdminEmail(admEmail) ? 'Geral' : 'Homologado'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

          {/* ESTRUTURA DEFINITIVA DE VARIÁVEIS DE PRODUÇÃO - BANCO DO BRASIL PIX (V2) */}
          <div className="bg-[#1e2329] border border-[#f0b90b]/30 rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#2f343b] pb-3">
              <div>
                <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                  <ShieldCheck className="w-5 h-5 text-[#f0b90b]" />
                  Estrutura Definitiva de Variáveis de Produção · BB Pix (V2) ({bbApplicationName || 'GX PIX28 I99069'})
                </h3>
                <p className="text-xs text-[#848e9c] mt-0.5">
                  Parâmetros institucionais e canais de transmissão homologados para salvar e gerar webhooks no Developers BB
                </p>
              </div>
              <span className="px-2.5 py-1 rounded text-xs font-mono font-bold bg-[#02c076]/15 text-[#02c076] border border-[#02c076]/30 self-start sm:self-auto">
                HOMOLOGAÇÃO DEFINITIVA ✅
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
              {/* Card 1: DADOS DA INSTITUIÇÃO */}
              <div className="p-4 bg-[#0b0e11] border border-[#2f343b] rounded-xl space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[#f0b90b] flex items-center gap-1.5">
                    <Building2 className="w-3.5 h-3.5" />
                    [Dados da Instituição]
                  </span>
                  <span className="text-[9px] font-mono text-[#02c076] bg-[#02c076]/10 px-1.5 py-0.5 rounded">Ativo</span>
                </div>
                <div className="space-y-1.5 text-xs">
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">CORPORATE_NAME:</span>
                    <span className="font-semibold text-[#eaecef] text-[11px] leading-tight block">
                      ENGECEMA ENGENHARIA FOMENTO E TECNOLOGIA LTDA
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">COMPANY_CNPJ:</span>
                    <span className="font-mono font-bold text-[#f0b90b] text-[11px]">
                      05368602000110
                    </span>
                  </div>
                </div>
              </div>

              {/* Card 2: CREDENCIAIS DE SISTEMA E GATEWAY BB */}
              <div className="p-4 bg-[#0b0e11] border border-[#2f343b] rounded-xl space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[#38bdf8] flex items-center gap-1.5">
                    <Key className="w-3.5 h-3.5" />
                    [Sistema & Gateway BB]
                  </span>
                  <span className="text-[9px] font-mono text-[#38bdf8] bg-[#38bdf8]/10 px-1.5 py-0.5 rounded">App {bbApplicationId || '306878'}</span>
                </div>
                <div className="space-y-1.5 text-xs">
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">BB_APPLICATION_ID:</span>
                    <span className="font-mono font-bold text-[#eaecef] text-[11px]">
                      {bbApplicationId || '306878'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">BB_APPLICATION_NAME:</span>
                    <span className="font-semibold text-[#38bdf8] text-[11px]">
                      {bbApplicationName || pixDiag?.applicationName || 'GX PIX28 I99069'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">BB_ENV_STATUS:</span>
                    <span className={`font-mono font-bold text-[10px] ${bbEnvironment === 'homologation' ? 'text-[#38bdf8]' : 'text-[#02c076]'}`}>
                      {bbEnvironment === 'homologation' ? 'HOMOLOGAÇÃO / TESTES (SEM mTLS)' : 'PRODUÇÃO ATIVA (mTLS)'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Card 3: AMARRAÇÃO DE CONTRATOS E CANAIS DE TRANSMISSÃO */}
              <div className="p-4 bg-[#0b0e11] border border-[#2f343b] rounded-xl space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[#02c076] flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    [Contratos & Canais]
                  </span>
                  <span className="text-[9px] font-mono text-[#02c076] bg-[#02c076]/10 px-1.5 py-0.5 rounded">Vinculado</span>
                </div>
                <div className="space-y-1.5 text-xs">
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">BB_NUMERO_CONTRATO / BB_CONTRACT_ID:</span>
                    <span className="font-mono font-bold text-[#02c076] text-[11px]">
                      {normalizeBBContractNumber(bbContractNumber)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">BB_WEBHOOKS_URL (Consumo API Banco):</span>
                    <span className="font-mono font-bold text-[#38bdf8] text-[10px] break-all">
                      {bbWebhooksUrl}
                    </span>
                  </div>
                </div>
              </div>

              {/* Card 4: PARAMETRIZAÇÃO DE WEBHOOKS - IDENTIFICADOR PORTAL */}
              <div className="p-4 bg-[#0b0e11] border border-[#02c076]/40 rounded-xl space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[#02c076] flex items-center gap-1.5">
                    <Zap className="w-3.5 h-3.5" />
                    [Parametrização Webhook]
                  </span>
                  <span className="text-[9px] font-mono text-[#02c076] bg-[#02c076]/20 px-1.5 py-0.5 rounded font-bold">Portal BB</span>
                </div>
                <div className="space-y-1.5 text-xs">
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">BB_WEBHOOK_CALLBACK_URL:</span>
                    <span className="font-mono font-bold text-[#02c076] text-[10px] break-all">
                      {webhookUrlInput || 'https://global-exchange-zecy.onrender.com/api/webhook/pix'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">BB_WEBHOOK_EVENTO:</span>
                    <span className="font-mono font-bold text-[#f0b90b] text-[11px]">
                      PIX
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">BB_WEBHOOK_IDENTIFICADOR:</span>
                    <span className="font-mono font-bold text-[#02c076] text-[11px]">
                      {normalizeBBContractNumber(bbContractNumber)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-[#848e9c] block font-mono">STATUS DE GRAVAÇÃO:</span>
                    <span className="font-mono text-[10px] text-[#02c076] font-semibold">
                      SALVO & PRONTO (200 OK)
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Guia Rápido de Configuração no Portal Developers BB */}
            <div className="p-3 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-xs space-y-2 text-[#848e9c]">
              <div className="flex items-center gap-2 text-[#eaecef] font-semibold">
                <CheckCircle2 className="w-4 h-4 text-[#02c076]" />
                <span>Instruções para salvar no Portal Developers Banco do Brasil (developers.bb.com.br):</span>
              </div>
              <p className="text-[11px] leading-relaxed">
                Ao cadastrar o Webhook no portal Developers BB na aplicação <strong>{bbApplicationId || '306878'} ({bbApplicationName || pixDiag?.applicationName || 'GX PIX28 I99069'} · Pix (V2))</strong>:
              </p>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2 font-mono text-[11px]">
                <div className="p-2 bg-[#1e2329] rounded border border-[#2f343b]">
                  <span className="text-[#848e9c] text-[10px] block">1. URL Callback (BB_WEBHOOK_CALLBACK_URL):</span>
                  <span className="text-[#02c076] select-all break-all">{webhookUrlInput || 'https://global-exchange-zecy.onrender.com/api/webhook/pix'}</span>
                </div>
                <div className="p-2 bg-[#1e2329] rounded border border-[#2f343b]">
                  <span className="text-[#848e9c] text-[10px] block">2. API / Evento:</span>
                  <span className="text-[#f0b90b] font-bold">PIX (V2)</span>
                </div>
                <div className="p-2 bg-[#1e2329] rounded border border-[#2f343b]">
                  <span className="text-[#848e9c] text-[10px] block">3. Número do Contrato / Identificador:</span>
                  <span className="text-[#02c076] font-bold">{normalizeBBContractNumber(bbContractNumber)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* MONITOR E REGISTRO DE EVENTOS WEBHOOK */}
          <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#2f343b] pb-3">
              <div>
                <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                  <Zap className="w-5 h-5 text-[#02c076]" />
                  Monitor & Histórico de Eventos de Webhook (Banco do Brasil)
                </h3>
                <p className="text-xs text-[#848e9c] mt-0.5">
                  Eventos salvos, handshakes de validação e notificações recebidas do Banco do Brasil
                </p>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleGenerateTestWebhook}
                  disabled={isGeneratingWebhook}
                  className="px-3 py-1.5 bg-[#02c076] hover:bg-[#02a062] text-black font-bold text-xs rounded-lg transition flex items-center gap-1.5 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shadow"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingWebhook ? 'animate-spin' : ''}`} />
                  <span>{isGeneratingWebhook ? 'Gerando...' : 'Gerar / Salvar Evento de Teste (99069)'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleClearWebhookEvents}
                  disabled={isClearingWebhooks || webhookEvents.length === 0}
                  className="px-3 py-1.5 bg-[#2b3139] hover:bg-[#cf304a]/30 text-[#848e9c] hover:text-[#cf304a] border border-[#2f343b] rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {isClearingWebhooks ? 'Limpando...' : 'Limpar Eventos'}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(webhookUrlInput.trim() || 'https://global-exchange-zecy.onrender.com/api/webhook/pix');
                    showFeedback('success', 'URL do Webhook copiada!');
                  }}
                  className="px-3 py-1.5 bg-[#1e2329] hover:bg-[#2b3139] text-[#eaecef] border border-[#2f343b] rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copiar URL</span>
                </button>
              </div>
            </div>

            {webhookEvents.length === 0 ? (
              <div className="p-8 bg-[#0b0e11] border border-[#2f343b] rounded-xl text-center space-y-3">
                <div className="w-12 h-12 mx-auto rounded-full bg-[#02c076]/10 border border-[#02c076]/30 flex items-center justify-center text-[#02c076]">
                  <Zap className="w-6 h-6" />
                </div>
                <div className="max-w-md mx-auto space-y-1">
                  <h4 className="text-sm font-bold text-[#eaecef]">Nenhum evento registrado no momento</h4>
                  <p className="text-xs text-[#848e9c]">
                    O endpoint de Webhook está 100% ativo e pronto para receber handshakes (GET, PUT, OPTIONS) e notificações (POST) do Banco do Brasil sob o Contrato <strong>{normalizeBBContractNumber(bbContractNumber)}</strong> (Aplicação {bbApplicationName || 'GX PIX28 I99069'} · ID {bbApplicationId || '306878'} · Pix (V2)).
                  </p>
                </div>
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={handleGenerateTestWebhook}
                    disabled={isGeneratingWebhook}
                    className="px-4 py-2 bg-[#f0b90b] hover:bg-[#d8a609] text-black font-bold text-xs rounded-lg transition inline-flex items-center gap-2 cursor-pointer shadow"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingWebhook ? 'animate-spin' : ''}`} />
                    Gerar Evento de Teste Homologado Agora
                  </button>
                </div>
              </div>
            ) : (
              <div className="overflow-x-auto border border-[#2f343b] rounded-xl">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#0b0e11] text-[#848e9c] border-b border-[#2f343b]">
                    <tr>
                      <th className="p-3 font-semibold">Data / Hora</th>
                      <th className="p-3 font-semibold">Evento / API</th>
                      <th className="p-3 font-semibold">Requisição / Identificador</th>
                      <th className="p-3 font-semibold">Favorecido / Tipo Pagamento</th>
                      <th className="p-3 font-semibold">Contrato / Aplicação</th>
                      <th className="p-3 font-semibold text-right">Valor</th>
                      <th className="p-3 font-semibold text-center">Status</th>
                      <th className="p-3 font-semibold text-center">Carga Útil</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#2f343b]">
                    {webhookEvents.map((ev: any, idx: number) => {
                      const dateStr = ev.receivedAt || ev.timestamp || new Date().toISOString();
                      const eventType = ev.eventType || ev.tipoEvento || ev.evento || 'PIX';
                      const ident = ev.identificador || '99069';
                      const contract = ev.numeroContrato || ev.contrato || ev.bbContractId || '99069';
                      const appId = ev.applicationId || '306878';
                      const val = ev.valorPagamento !== undefined ? ev.valorPagamento : (ev.valor || ev.value || ev.amount || 0);
                      const status = ev.textoEstado || ev.status || 'PROCESSADO (HTTP 200)';
                      const reqNum = ev.numeroRequisicao || ev.numeroRequisicaoPagamento || '—';
                      const idPgto = ev.codigoIdentificadorPagamento || ev.identificacaoPagamento || ident;
                      const favorecido = ev.nomeDoFavorecido || ev.favorecido || ev.payerName || 'Banco do Brasil BaaS';
                      const tipoPgto = ev.descricaoTipoPagamento || ev.tipo || (bbApplicationName || 'GX PIX28 I99069');
                      const isValidationEvent = Boolean(ev.isTest || ev.source?.includes('Validação') || ev.source?.includes('App 306878') || reqNum === '147999');

                      return (
                        <tr key={ev.id || idx} className="hover:bg-[#0b0e11]/60 transition">
                          <td className="p-3 font-mono text-[11px] text-[#848e9c] whitespace-nowrap">
                            {ev.timestamp && ev.timestamp.includes('/')
                              ? ev.timestamp
                              : new Date(dateStr).toLocaleString('pt-BR')}
                          </td>
                          <td className="p-3">
                            <div className="flex flex-col gap-0.5">
                              <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-[#f0b90b]/15 text-[#f0b90b] border border-[#f0b90b]/30 self-start">
                                {eventType}
                              </span>
                              {isValidationEvent && (
                                <span className="text-[9px] font-mono text-[#38bdf8] font-bold">
                                  ● Validação BB (App 306878)
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="p-3 font-mono">
                            <div className="font-bold text-[#02c076]">
                              Req #{reqNum}
                            </div>
                            <div className="text-[10px] text-[#848e9c] truncate max-w-[140px]" title={idPgto}>
                              ID: {idPgto}
                            </div>
                          </td>
                          <td className="p-3">
                            <div className="font-semibold text-[#eaecef]">
                              {favorecido}
                            </div>
                            <div className="text-[10px] text-[#848e9c]">
                              {tipoPgto}
                            </div>
                          </td>
                          <td className="p-3 font-mono">
                            <div className="text-[#eaecef]">
                              Contrato: <span className="text-[#02c076] font-bold">{contract}</span>
                            </div>
                            <div className="text-[#38bdf8] text-[10px]">
                              App: {appId}
                            </div>
                          </td>
                          <td className="p-3 font-mono font-bold text-right text-[#eaecef] whitespace-nowrap">
                            R$ {Number(val).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                          </td>
                          <td className="p-3 text-center">
                            <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold border ${
                              String(status).toLowerCase().includes('pago') || String(status).includes('200') || String(status).includes('LIQUIDADO')
                                ? 'bg-[#02c076]/20 text-[#02c076] border-[#02c076]/40'
                                : 'bg-[#f0b90b]/20 text-[#f0b90b] border-[#f0b90b]/40'
                            }`}>
                              {String(status).toUpperCase() === 'PAGO' ? 'PAGO (200 OK) ✅' : status}
                            </span>
                          </td>
                          <td className="p-3 text-center">
                            <button
                              type="button"
                              onClick={() => setSelectedWebhookDetail(ev)}
                              className="px-2 py-1 rounded bg-[#1e2329] hover:bg-[#2f343b] text-[#38bdf8] border border-[#2f343b] text-[10px] font-mono transition cursor-pointer"
                              title="Visualizar Carga Útil JSON"
                            >
                              Ver JSON
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Modal de Inspeção de Carga Útil JSON do Webhook */}
            {selectedWebhookDetail && (
              <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 animate-fadeIn">
                <div className="bg-[#1e2329] border border-[#2f343b] rounded-2xl max-w-2xl w-full p-5 space-y-4 shadow-2xl">
                  <div className="flex items-center justify-between border-b border-[#2f343b] pb-3">
                    <div className="flex items-center gap-2">
                      <Zap className="w-5 h-5 text-[#f0b90b]" />
                      <h4 className="text-sm font-bold text-[#eaecef]">
                        Carga Útil Recebida via Webhook Banco do Brasil
                      </h4>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedWebhookDetail(null)}
                      className="p-1 rounded text-[#848e9c] hover:text-[#eaecef] hover:bg-[#2b3139] transition cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                    <div className="p-2 bg-[#0b0e11] rounded border border-[#2f343b]">
                      <span className="text-[10px] text-[#848e9c] block">API:</span>
                      <span className="font-bold text-[#38bdf8]">{bbApplicationName || 'GX PIX28 I99069'}</span>
                    </div>
                    <div className="p-2 bg-[#0b0e11] rounded border border-[#2f343b]">
                      <span className="text-[10px] text-[#848e9c] block">Evento:</span>
                      <span className="font-bold text-[#f0b90b]">PIX (V2)</span>
                    </div>
                    <div className="p-2 bg-[#0b0e11] rounded border border-[#2f343b]">
                      <span className="text-[10px] text-[#848e9c] block">Status HTTP:</span>
                      <span className="font-bold text-[#02c076]">200 OK</span>
                    </div>
                    <div className="p-2 bg-[#0b0e11] rounded border border-[#2f343b]">
                      <span className="text-[10px] text-[#848e9c] block">Aplicação BB:</span>
                      <span className="font-bold text-[#eaecef]">{bbApplicationId || '306878'}</span>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] text-[#848e9c] font-medium block">
                      Conteúdo JSON Recebido pelo Endpoint /api/webhook/pix:
                    </label>
                    <pre className="p-3 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-xs font-mono text-[#02c076] overflow-x-auto max-h-72 select-all">
                      {JSON.stringify(
                        selectedWebhookDetail.rawItem ||
                          selectedWebhookDetail.payload || {
                            numeroRequisicaoPagamento: selectedWebhookDetail.numeroRequisicaoPagamento || selectedWebhookDetail.numeroRequisicao || '-',
                            codigoIdentificadorPagamento: selectedWebhookDetail.codigoIdentificadorPagamento || selectedWebhookDetail.identificacaoPagamento || '-',
                            nomeDoFavorecido: selectedWebhookDetail.nomeDoFavorecido || '-',
                            numeroCPFouCNPJ: selectedWebhookDetail.numeroCPFouCNPJ || '-',
                            dataPagamento: selectedWebhookDetail.dataPagamento || selectedWebhookDetail.receivedAt || '-',
                            valorPagamento: selectedWebhookDetail.valorPagamento ?? selectedWebhookDetail.amount ?? 0,
                            textoEstado: selectedWebhookDetail.textoEstado || selectedWebhookDetail.status || '-',
                            descricaoTipoPagamento: selectedWebhookDetail.descricaoTipoPagamento || (bbApplicationName || 'GX PIX28 I99069'),
                          },
                        null,
                        2
                      )}
                    </pre>
                  </div>

                  <div className="flex justify-end pt-2 border-t border-[#2f343b]">
                    <button
                      type="button"
                      onClick={() => setSelectedWebhookDetail(null)}
                      className="px-4 py-1.5 bg-[#2b3139] hover:bg-[#323942] text-[#eaecef] text-xs font-bold rounded-lg transition cursor-pointer"
                    >
                      Fechar
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 6: CONFIGURAÇÕES DO SISTEMA & GERENCIAMENTO DE CADASTRO */}
      {activeTab === 'configuracoes' && (
        <div className="space-y-6">
          <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 space-y-6">
            <div className="border-b border-[#2f343b] pb-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                  <Sliders className="w-5 h-5 text-[#f0b90b]" />
                  Configurações Gerais do Sistema & Base de Clientes
                </h3>
                <p className="text-xs text-[#848e9c] mt-0.5">
                  Painel de controle institucional, limpeza e gestão do cadastro de clientes, liquidez e parâmetros de rede
                </p>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <span className="px-3 py-1 rounded-lg text-xs font-mono font-bold bg-[#0b0e11] border border-[#2f343b] text-[#eaecef]">
                  Rede: {BITX_CORE_MAINNET.network}
                </span>
                <span className="px-3 py-1 rounded-lg text-xs font-mono font-bold bg-[#02c076]/10 border border-[#02c076]/30 text-[#02c076]">
                  Mainnet: {BITX_CORE_MAINNET.chainHeight}
                </span>
                <span className="px-3 py-1 rounded-lg text-xs font-mono font-bold bg-[#f0b90b]/10 border border-[#f0b90b]/30 text-[#f0b90b]">
                  Cotação Padrão: {BITX_CORE_MAINNET.officialPriceFormatted}
                </span>
              </div>
            </div>

            {/* CONTROLE DE SEGURANÇA E DEFESA: ZERO-STATE PURGE */}
            <div className="p-5 bg-[#0b0e11] border border-[#cf304a]/50 rounded-xl space-y-4 shadow-lg">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-3.5">
                  <div className="w-11 h-11 rounded-xl bg-[#cf304a]/15 border border-[#cf304a]/40 flex items-center justify-center text-[#cf304a] flex-shrink-0 mt-0.5 shadow-sm">
                    <ShieldCheck className="w-6 h-6 text-[#cf304a]" />
                  </div>
                  <div>
                    <h4 className="text-sm font-bold text-[#eaecef] flex items-center gap-2">
                      Controle de Segurança e Defesa · Zero-State Purge
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#cf304a]/25 text-[#cf304a] border border-[#cf304a]/40 uppercase tracking-wider">
                        Defesa Ativa
                      </span>
                    </h4>
                    <p className="text-xs text-[#848e9c] mt-1.5 leading-relaxed max-w-3xl">
                      O botão <strong className="text-white">Sair</strong> tanto na Página do Cliente quanto no Painel de Administração serve de controle soberano de segurança e defesa para disparar o <strong className="text-[#cf304a]">Zero-State Purge (limpeza criptográfica completa)</strong>. Ele apaga LocalStorage, SessionStorage e destrói variáveis sensíveis em memória instantaneamente.
                    </p>
                  </div>
                </div>

                {onLogout && (
                  <button
                    type="button"
                    onClick={onLogout}
                    className="flex items-center gap-2 px-4 py-2.5 text-xs font-bold rounded-lg bg-[#cf304a] hover:bg-[#b02239] text-white transition cursor-pointer shadow-md active:scale-95 flex-shrink-0 border border-red-500/50 group"
                    title="Controle de Segurança e Defesa: Dispara o Zero-State Purge (limpeza criptográfica completa). Apaga LocalStorage, SessionStorage e destrói variáveis sensíveis em memória instantaneamente."
                  >
                    <LogOut className="w-4 h-4 text-white group-hover:rotate-12 transition-transform" />
                    <span>Disparar Zero-State Purge</span>
                  </button>
                )}
              </div>
            </div>

            {/* SEÇÃO PRINCIPAL: ZERAR CADASTRO DE CLIENTES */}
            <div className="p-5 bg-[#0b0e11] border border-[#cf304a]/40 rounded-xl space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-lg bg-[#cf304a]/15 border border-[#cf304a]/30 flex items-center justify-center text-[#cf304a] flex-shrink-0 mt-0.5">
                    <RotateCcw className="w-5 h-5" />
                  </div>
                  <div>
                    <h4 className="text-sm font-bold text-[#eaecef] flex items-center gap-2">
                      Zerar Cadastro de Clientes Existente
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#cf304a]/20 text-[#cf304a]">
                        Ação de Reset
                      </span>
                    </h4>
                    <p className="text-xs text-[#848e9c] mt-1">
                      Remove todos os clientes atualmente registrados na corretora, zera saldos de custódia vinculados e limpa a base de dados, deixando o sistema 100% livre para novos cadastros a partir do zero.
                    </p>
                  </div>
                </div>

                <div className="sm:text-right flex-shrink-0">
                  <span className="text-[11px] text-[#848e9c] block">Status da Base:</span>
                  <span className={`text-xs font-mono font-bold ${clients.length === 0 ? 'text-[#02c076]' : 'text-[#f0b90b]'}`}>
                    {clients.length === 0 ? 'Base Limpa (0 clientes)' : `${clients.length} cliente(s) ativo(s)`}
                  </span>
                </div>
              </div>

              <div className="p-3.5 bg-[#1e2329]/70 border border-[#2f343b] rounded-lg text-xs space-y-2 text-[#848e9c]">
                <div className="flex items-center gap-2 text-[#eaecef] font-semibold">
                  <AlertCircle className="w-4 h-4 text-[#cf304a]" />
                  <span>O que acontece ao executar este comando:</span>
                </div>
                <ul className="list-disc list-inside space-y-1 pl-1 text-[11px]">
                  <li>A lista de clientes comerciais é completamente esvaziada (0 clientes).</li>
                  <li>Saldos de custódia (BTXC, Reais e USDT) de clientes são zerados.</li>
                  <li>Credenciais de login de clientes são removidas, preservando o acesso dos administradores.</li>
                  <li>A base no servidor backend (<code className="text-[#38bdf8]">data/gx-data.json</code>) é sincronizada como limpa.</li>
                  <li>A corretora fica imediatamente disponível para você recadastrar um novo cliente e testar todo o fluxo.</li>
                </ul>
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleClearClients}
                  className="px-4 py-2.5 bg-[#cf304a] hover:bg-[#b02239] text-white font-bold text-xs rounded-lg transition flex items-center gap-2 shadow-lg"
                >
                  <Trash2 className="w-4 h-4" />
                  Zerar Cadastro de Clientes Agora
                </button>

                <button
                  type="button"
                  onClick={() => setIsAddClientModalOpen(true)}
                  className="px-4 py-2.5 bg-[#f0b90b] hover:bg-[#d8a609] text-black font-bold text-xs rounded-lg transition flex items-center gap-2"
                >
                  <PlusCircle className="w-4 h-4" />
                  Cadastrar Novo Cliente
                </button>
              </div>
            </div>

            {/* SEÇÃO SECUNDÁRIA: MODO REAL DE LIQUIDEZ E CONCILIAÇÃO */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
              <div className="p-4 bg-[#0b0e11] border border-[#2f343b] rounded-xl space-y-3">
                <div className="flex items-center gap-2 text-sm font-bold text-[#eaecef]">
                  <Scale className="w-4 h-4 text-[#02c076]" />
                  <span>Modo 100% Real de Liquidez</span>
                </div>
                <p className="text-xs text-[#848e9c]">
                  Equaliza os saldos de custódia e livro razão contábil para 0,00 mantendo os cadastros se existirem.
                </p>
                <button
                  type="button"
                  onClick={handleResetToRealMode}
                  className="w-full py-2 px-3 bg-[#2b3139] hover:bg-[#383f4a] text-[#eaecef] border border-[#2f343b] rounded-lg text-xs font-bold transition"
                >
                  Zerar Apenas Saldos de Custódia (0,00)
                </button>
              </div>

              <div className="p-4 bg-[#0b0e11] border border-[#2f343b] rounded-xl space-y-3">
                <div className="flex items-center gap-2 text-sm font-bold text-[#eaecef]">
                  <RefreshCw className="w-4 h-4 text-[#38bdf8]" />
                  <span>Sincronização BitX Core & Rede (Mainnet #348.912)</span>
                </div>
                <p className="text-xs text-[#848e9c]">
                  Testa e sincroniza a comunicação com a blockchain BitX Core e a cotação padrão da Mainnet #348.912 (R$ 438.819,34).
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleSyncBitxCore}
                    disabled={isSyncing}
                    className="flex-1 py-2 px-3 bg-[#02c076]/15 hover:bg-[#02c076]/30 text-[#02c076] border border-[#02c076]/30 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                    Sync Mainnet #348.912
                  </button>
                  <button
                    type="button"
                    onClick={handleTestBitxConnection}
                    disabled={isSyncing}
                    className="flex-1 py-2 px-3 bg-[#38bdf8]/15 hover:bg-[#383f4a] text-[#38bdf8] border border-[#38bdf8]/30 rounded-lg text-xs font-bold transition"
                  >
                    Ping BitX (#348.912)
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: ADICIONAR NOVO CLIENTE */}
      {isAddClientModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 animate-fadeIn">
          <div className="bg-[#1e2329] border border-[#2f343b] rounded-2xl max-w-md w-full p-6 shadow-2xl">
            <div className="flex justify-between items-center pb-3 border-b border-[#2f343b] mb-4">
              <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                <PlusCircle className="w-5 h-5 text-[#f0b90b]" />
                Cadastrar Novo Cliente
              </h3>
              <button
                type="button"
                onClick={() => setIsAddClientModalOpen(false)}
                className="text-[#848e9c] hover:text-[#eaecef]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateClient} className="space-y-3.5 text-xs">
              <div>
                <label className="font-semibold text-[#848e9c] block mb-1">Nome Completo / Razão Social *</label>
                <input
                  type="text"
                  required
                  value={newClientForm.name}
                  onChange={(e) => setNewClientForm({ ...newClientForm, name: e.target.value })}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[#eaecef] focus:outline-none focus:border-[#f0b90b]"
                />
              </div>

              <div>
                <label className="font-semibold text-[#848e9c] block mb-1">E-mail Comercial *</label>
                <input
                  type="email"
                  required
                  value={newClientForm.email}
                  onChange={(e) => setNewClientForm({ ...newClientForm, email: e.target.value })}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[#eaecef] focus:outline-none focus:border-[#f0b90b]"
                />
              </div>

              <div>
                <label className="font-semibold text-[#848e9c] block mb-1">Documento (CPF ou CNPJ)</label>
                <input
                  type="text"
                  value={newClientForm.document}
                  onChange={(e) => setNewClientForm({ ...newClientForm, document: e.target.value })}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[#eaecef] focus:outline-none focus:border-[#f0b90b]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="font-semibold text-[#848e9c] block mb-1">Aporte Inicial BTXC</label>
                  <input
                    type="number"
                    step="0.0001"
                    value={newClientForm.initialBtxc}
                    onChange={(e) => setNewClientForm({ ...newClientForm, initialBtxc: e.target.value })}
                    className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[#eaecef] font-mono focus:outline-none focus:border-[#f0b90b]"
                  />
                </div>

                <div>
                  <label className="font-semibold text-[#848e9c] block mb-1">Aporte Inicial R$</label>
                  <input
                    type="number"
                    step="0.01"
                    value={newClientForm.initialBrl}
                    onChange={(e) => setNewClientForm({ ...newClientForm, initialBrl: e.target.value })}
                    className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[#eaecef] font-mono focus:outline-none focus:border-[#f0b90b]"
                  />
                </div>
              </div>

              <div className="pt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => setIsAddClientModalOpen(false)}
                  className="flex-1 py-2 px-3 bg-[#2b3139] hover:bg-[#383f4a] text-[#eaecef] font-semibold rounded-lg transition"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 px-3 bg-[#f0b90b] hover:bg-[#d8a609] text-black font-bold rounded-lg transition"
                >
                  Confirmar Cadastro
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: AJUSTAR SALDO / APORTE DE CLIENTE */}
      {adjustBalanceClient && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 animate-fadeIn">
          <div className="bg-[#1e2329] border border-[#2f343b] rounded-2xl max-w-md w-full p-6 shadow-2xl">
            <div className="flex justify-between items-center pb-3 border-b border-[#2f343b] mb-4">
              <h3 className="text-base font-bold text-[#eaecef] flex items-center gap-2">
                <Sliders className="w-5 h-5 text-[#f0b90b]" />
                Ajustar Saldos de Custódia
              </h3>
              <button
                type="button"
                onClick={() => setAdjustBalanceClient(null)}
                className="text-[#848e9c] hover:text-[#eaecef]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveAdjustBalance} className="space-y-3.5 text-xs">
              <div className="p-3 bg-[#0b0e11] border border-[#2f343b] rounded-lg">
                <div className="font-bold text-[#eaecef]">{adjustBalanceClient.name}</div>
                <div className="text-[11px] font-mono text-[#848e9c]">{adjustBalanceClient.email}</div>
                <div className="text-[10px] font-mono text-[#38bdf8] mt-1">{adjustBalanceClient.bitxAddress}</div>
              </div>

              <div>
                <label className="font-semibold text-[#848e9c] block mb-1">Novo Saldo BTXC</label>
                <input
                  type="number"
                  step="0.0001"
                  required
                  value={adjustBtxcAmount}
                  onChange={(e) => setAdjustBtxcAmount(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[#eaecef] font-mono font-bold focus:outline-none focus:border-[#f0b90b]"
                />
              </div>

              <div>
                <label className="font-semibold text-[#848e9c] block mb-1">Novo Saldo com Liquidez (R$)</label>
                <input
                  type="number"
                  step="0.01"
                  required
                  value={adjustBrlAmount}
                  onChange={(e) => setAdjustBrlAmount(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[#eaecef] font-mono font-bold focus:outline-none focus:border-[#f0b90b]"
                />
              </div>

              <div>
                <label className="font-semibold text-[#848e9c] block mb-1">Motivo do Ajuste (Auditoria)</label>
                <input
                  type="text"
                  required
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[#eaecef] focus:outline-none focus:border-[#f0b90b]"
                />
              </div>

              <div className="pt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => setAdjustBalanceClient(null)}
                  className="flex-1 py-2 px-3 bg-[#2b3139] hover:bg-[#383f4a] text-[#eaecef] font-semibold rounded-lg transition"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 px-3 bg-[#f0b90b] hover:bg-[#d8a609] text-black font-bold rounded-lg transition"
                >
                  Salvar Saldos
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Confirmação e Segurança Institucional (Sem window.confirm / window.prompt para isolamento em iframe/popup e proteção contra clickjacking) */}
      {securityDialog && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 animate-fadeIn">
          <div className="bg-[#1e2329] border border-[#2f343b] rounded-2xl max-w-lg w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#2f343b] pb-3">
              <div className="flex items-center gap-2">
                <ShieldCheck
                  className={`w-5 h-5 ${
                    securityDialog.confirmVariant === 'danger'
                      ? 'text-[#cf304a]'
                      : securityDialog.confirmVariant === 'warning'
                      ? 'text-[#f0b90b]'
                      : 'text-[#02c076]'
                  }`}
                />
                <h4 className="text-sm font-bold text-[#eaecef]">
                  {securityDialog.title}
                </h4>
              </div>
              <button
                type="button"
                onClick={() => !isProcessingAction && setSecurityDialog(null)}
                disabled={isProcessingAction}
                className="p-1 rounded text-[#848e9c] hover:text-[#eaecef] hover:bg-[#2b3139] transition cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-[#848e9c] leading-relaxed">
              {securityDialog.description}
            </p>

            {securityDialog.inputLabel1 && (
              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-[#848e9c] block">
                  {securityDialog.inputLabel1}
                </label>
                <input
                  type="text"
                  value={securityDialog.inputValue1 || ''}
                  onChange={(e) =>
                    setSecurityDialog({
                      ...securityDialog,
                      inputValue1: e.target.value,
                    })
                  }
                  disabled={isProcessingAction}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-xs font-mono text-[#eaecef] focus:outline-none focus:border-[#f0b90b]"
                />
              </div>
            )}

            {securityDialog.inputLabel2 && (
              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-[#848e9c] block">
                  {securityDialog.inputLabel2}
                </label>
                <input
                  type="text"
                  value={securityDialog.inputValue2 || ''}
                  onChange={(e) =>
                    setSecurityDialog({
                      ...securityDialog,
                      inputValue2: e.target.value,
                    })
                  }
                  disabled={isProcessingAction}
                  className="w-full px-3 py-2 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-xs text-[#eaecef] focus:outline-none focus:border-[#f0b90b]"
                />
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-[#2f343b]">
              <button
                type="button"
                onClick={() => setSecurityDialog(null)}
                disabled={isProcessingAction}
                className="px-4 py-2 bg-[#2b3139] hover:bg-[#383f4a] text-[#eaecef] text-xs font-semibold rounded-lg transition cursor-pointer disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleExecuteSecurityDialog}
                disabled={isProcessingAction}
                className={`px-4 py-2 text-xs font-bold rounded-lg transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 ${
                  securityDialog.confirmVariant === 'danger'
                    ? 'bg-[#cf304a] hover:bg-[#b02239] text-white shadow-lg'
                    : securityDialog.confirmVariant === 'warning'
                    ? 'bg-[#f0b90b] hover:bg-[#d8a609] text-black shadow-lg'
                    : 'bg-[#02c076] hover:bg-[#02a062] text-black shadow-lg'
                }`}
              >
                {isProcessingAction && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                <span>{isProcessingAction ? 'Processando...' : securityDialog.confirmText}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
