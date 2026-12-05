import React, { useState, useMemo, useRef, useEffect } from 'react';
import { Movement } from '../types/exchange';
import { deduplicateAndSortMovements } from '../services/storage';
import { PagamentosTransferResult } from '../services/pixBB';
import {
  Search,
  RefreshCw,
  FileText,
  Download,
  CheckCircle2,
  Clock,
  AlertTriangle,
  RotateCcw,
  Send,
  Copy,
  Check,
  Eye,
  X,
  Building2,
  ArrowUpRight,
} from 'lucide-react';

export type WithdrawalFilterStatus =
  | 'TODOS'
  | 'PENDENTE'
  | 'PROCESSANDO'
  | 'CONCLUIDO'
  | 'ESTORNADO_ERRO';

interface WithdrawalsTransfersTabProps {
  movements: Movement[];
  queryingTxid: string | null;
  lastQueryResult?: PagamentosTransferResult | null;
  onClearQueryResult?: () => void;
  onQueryBatchStatus: (movement: Movement) => Promise<PagamentosTransferResult | null | void> | void;
  onDirectQueryBatch?: (params: { endToEndId?: string; numeroRequisicao?: string }) => Promise<PagamentosTransferResult | null | void> | void;
  onConfirmWithdrawal: (movement: Movement) => void;
  onManualConfirmWithdrawal: (movement: Movement) => void;
  onRefundWithdrawal: (movement: Movement) => void;
  onOpenReceipt: (movement: Movement) => void;
}

type NormalizedCategory = 'PENDENTE' | 'PROCESSANDO' | 'CONCLUIDO' | 'ESTORNADO_ERRO';

function classifyWithdrawalOrder(m: Movement): {
  category: NormalizedCategory;
  label: string;
  badgeClass: string;
} {
  const status = String(m.status || '').toUpperCase();
  const bankStatus = String(m.bankStatus || '').toUpperCase();

  if (
    m.type === 'ESTORNO DE SAQUE' ||
    status === 'ESTORNADO' ||
    status === 'CANCELADO' ||
    bankStatus === 'ESTORNADO_CUSTODIA'
  ) {
    return {
      category: 'ESTORNADO_ERRO',
      label: m.type === 'ESTORNO DE SAQUE' ? 'Estorno Creditado' : 'Estornado / Cancelado',
      badgeClass: 'bg-[#38bdf8]/15 text-[#38bdf8] border border-[#38bdf8]/30',
    };
  }

  if (
    status === 'CONCLUIDO' ||
    bankStatus === 'CONCLUIDO' ||
    status === 'CONCLUIDO_PAGO_BB' ||
    bankStatus === 'CONCLUIDO_PAGO_BB' ||
    status === 'CONFIRMADO' ||
    status === 'LIQUIDADO_BANCO_DO_BRASIL' ||
    bankStatus === 'LIQUIDADO_BANCO_DO_BRASIL'
  ) {
    const isMesaGx =
      String(m.bbStateDetail || '').includes('Mesa GX') ||
      String(m.note || '').includes('Mesa de Operações Global Exchange');
    return {
      category: 'CONCLUIDO',
      label: isMesaGx ? 'Concluído · Mesa GX' : 'Concluído / Compensado BB',
      badgeClass: 'bg-[#02c076]/15 text-[#02c076] border border-[#02c076]/30',
    };
  }

  if (
    status === 'AGUARDANDO_COMPENSACAO_SPI' ||
    bankStatus === 'AGUARDANDO_COMPENSACAO_SPI' ||
    status === 'PROCESSANDO_LOTE_BB' ||
    bankStatus === 'PROCESSANDO_LOTE_BB' ||
    status === 'PROCESSADO_ALCADA_BB' ||
    bankStatus === 'PROCESSADO_ALCADA_BB'
  ) {
    return {
      category: 'PROCESSANDO',
      label: 'Aguardando Compensação SPI',
      badgeClass: 'bg-[#38bdf8]/15 text-[#38bdf8] border border-[#38bdf8]/30',
    };
  }

  if (
    status === 'ERRO_BB' ||
    status === 'ERRO_GLOBAL_EXCHANGE' ||
    bankStatus === 'ERRO_BANCO_DO_BRASIL' ||
    Boolean(m.errorDetail) ||
    (m.bbPagamentosHttpStatus !== undefined && m.bbPagamentosHttpStatus >= 400 && m.bbPagamentosHttpStatus !== 404)
  ) {
    return {
      category: 'ESTORNADO_ERRO',
      label:
        status === 'ERRO_BB' || status === 'ERRO_GLOBAL_EXCHANGE' || bankStatus === 'ERRO_BANCO_DO_BRASIL'
          ? 'Ocorrência / Erro Integração'
          : `Erro API (HTTP ${m.bbPagamentosHttpStatus || 'API'})`,
      badgeClass: 'bg-[#cf304a]/15 text-[#cf304a] border border-[#cf304a]/30',
    };
  }

  return {
    category: 'PENDENTE',
    label: 'Aguardando Disparo GX',
    badgeClass: 'bg-[#f0b90b]/15 text-[#f0b90b] border border-[#f0b90b]/30',
  };
}

function sanitizeOperationalNote(rawNote?: string): string {
  return String(rawNote || '')
    .replace(/\s*·?\s*Contrato\s*\d+/gi, '')
    .replace(/GX PAGAMENTOS\s*\([^)]*\)/gi, 'Global Exchange · Pix v2')
    .replace(/Pagamentos em Lote\s*\(v1\)/gi, 'Global Exchange + BB Pix v2')
    .trim();
}

function resolveDirectFlowMetadata(m: Movement): {
  accountType: string;
  originLabel: string;
  destLabel: string;
} {
  const docDigits = String(m.clientDocument || '').replace(/\D/g, '');
  const accountType = m.accountType || (docDigits.length === 14 ? 'PJ' : docDigits.length === 11 ? 'PF' : 'PF/PJ');
  const holderIdentity = `${m.clientName || 'Cliente'}${m.clientDocument ? ` · ${m.clientDocument}` : m.clientEmail ? ` · ${m.clientEmail}` : ''}`;
  const originLabel =
    m.origemConta ||
    `Conta Individual Cliente Global Exchange (${accountType} - ${holderIdentity})`;
  const destLabel =
    m.destinoEscolhido ||
    (m.pixKey
      ? `Chave Pix (${m.pixKeyType || 'PIX'}): ${m.pixKey}`
      : m.bankAgency || m.bankAccount
        ? `Conta BB · Ag ${m.bankAgency || '—'} · Cc ${m.bankAccount || '—'}${m.accountDigit ? `-${m.accountDigit}` : ''}`
        : m.recipient || 'Destino escolhido pelo cliente');
  return { accountType, originLabel, destLabel };
}

function downloadMovementReceiptFile(m: Movement): void {
  const classified = classifyWithdrawalOrder(m);
  const flow = resolveDirectFlowMetadata(m);
  const cleanNote = sanitizeOperationalNote(m.note);

  const lines = [
    '====================================================================',
    'GLOBAL EXCHANGE · SAÍDA PIX DIRETA + CONFIRMAÇÃO BB PIX V2 (E2E)',
    'SAÍDA: API GLOBAL EXCHANGE | CONFIRMAÇÃO: BB PIX V2 (APP I99069)',
    'ISOLAMENTO: 100% DESVINCULADO DA CONTA PJ ENGECEMA (SEM ESCROW)',
    '====================================================================',
    `ID / TXID:         ${m.txid || m.id}`,
    `Tipo de Operação:  ${m.type}`,
    `Status:            ${classified.label} (${m.status})`,
    `Origem:            ${flow.originLabel}`,
    `Destino:           ${flow.destLabel} (Escolhido pelo cliente)`,
    `Liquidação:        Saída Global Exchange -> Confirmação E2E BB Pix v2`,
    `Valor:             R$ ${Number(m.value || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    `Data / Hora:       ${new Date(m.createdAt).toLocaleString('pt-BR')}`,
    m.settledAt ? `Liquidado em:      ${new Date(m.settledAt).toLocaleString('pt-BR')}` : '',
    m.refundedAt ? `Estornado em:      ${new Date(m.refundedAt).toLocaleString('pt-BR')}` : '',
    m.inboundEndToEndId ? `E2E Entrada (306867): ${m.inboundEndToEndId}` : '',
    (m.numeroRequisicao || m.bbPagamentosProtocol) ? `Nº Req Lote (300132): ${m.numeroRequisicao || m.bbPagamentosProtocol}` : '',
    (m.identificadorPagamento || m.bbPagamentosIdentificador) ? `ID Pagamento BB:   ${m.identificadorPagamento || m.bbPagamentosIdentificador}` : '',
    m.endToEndId ? `EndToEnd ID (E2E): ${m.endToEndId}` : '',
    'Trilho Bancário:   Pix V2 Entrada (App 306867) -> Pagamentos em Lote v1 (App 300132)',
    m.bbPagamentosHttpStatus ? `HTTP Retorno API:  ${m.bbPagamentosHttpStatus}` : '',
    m.bbPagamentosRespondingUrl ? `URL Consultada:    ${m.bbPagamentosRespondingUrl}` : '',
    m.bbStateDetail ? `Estado Real:       ${m.bbStateDetail}` : '',
    `Descrição:         ${m.description || '—'}`,
    cleanNote ? `Observação:        ${cleanNote}` : '',
    m.errorDetail ? `Detalhe do Erro:   ${m.errorDetail}` : '',
    m.bbPagamentosResponse
      ? `\nRetorno API:\n${typeof m.bbPagamentosResponse === 'string' ? m.bbPagamentosResponse : JSON.stringify(m.bbPagamentosResponse, null, 2)}`
      : '',
    '====================================================================',
  ].filter(Boolean);

  const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `comprovante-saque-${String(m.txid || m.id).slice(0, 16)}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export const WithdrawalsTransfersTab: React.FC<WithdrawalsTransfersTabProps> = ({
  movements,
  queryingTxid,
  lastQueryResult,
  onClearQueryResult,
  onQueryBatchStatus,
  onDirectQueryBatch,
  onConfirmWithdrawal,
  onManualConfirmWithdrawal,
  onRefundWithdrawal,
  onOpenReceipt,
}) => {
  const [statusFilter, setStatusFilter] = useState<WithdrawalFilterStatus>('TODOS');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [copiedTxid, setCopiedTxid] = useState<string | null>(null);
  const [copiedQueryJson, setCopiedQueryJson] = useState<boolean>(false);
  const [inspectingBbMovement, setInspectingBbMovement] = useState<Movement | null>(null);
  const [localQueryResult, setLocalQueryResult] = useState<PagamentosTransferResult | null>(null);
  const [manualEndToEndId, setManualEndToEndId] = useState<string>('');
  const queryCardRef = useRef<HTMLDivElement | null>(null);

  const activeQueryResult = localQueryResult ?? lastQueryResult ?? null;

  useEffect(() => {
    if (lastQueryResult) {
      setLocalQueryResult(lastQueryResult);
    }
  }, [lastQueryResult]);

  useEffect(() => {
    if (activeQueryResult && queryCardRef.current) {
      try {
        queryCardRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch {}
    }
  }, [activeQueryResult]);

  const allTransferOrders = useMemo(() => {
    return deduplicateAndSortMovements(movements)
      .filter(
        (m) =>
          m.type === 'SAQUE BANCÁRIO' ||
          m.type === 'TRANSFERÊNCIA PIX BB' ||
          m.type === 'ESTORNO DE SAQUE'
      )
      .sort((a, b) => {
        const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        if (diff !== 0) return diff;
        return String(b.txid || b.id || '').localeCompare(String(a.txid || a.id || ''));
      });
  }, [movements]);

  const counts = useMemo(() => {
    const summary = {
      TODOS: allTransferOrders.length,
      PENDENTE: 0,
      PROCESSANDO: 0,
      CONCLUIDO: 0,
      ESTORNADO_ERRO: 0,
      totalPendenteValor: 0,
      totalConcluidoValor: 0,
      totalEstornadoValor: 0,
    };
    allTransferOrders.forEach((m) => {
      const { category } = classifyWithdrawalOrder(m);
      summary[category] += 1;
      const val = Number(m.value) || 0;
      if (category === 'PENDENTE' || category === 'PROCESSANDO') {
        summary.totalPendenteValor += val;
      } else if (category === 'CONCLUIDO') {
        summary.totalConcluidoValor += val;
      } else {
        summary.totalEstornadoValor += val;
      }
    });
    return summary;
  }, [allTransferOrders]);

  const filteredOrders = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    return allTransferOrders.filter((m) => {
      const { category } = classifyWithdrawalOrder(m);
      if (statusFilter !== 'TODOS' && category !== statusFilter) {
        return false;
      }
      if (!q) return true;
      const haystack = [
        m.id,
        m.txid,
        m.clientName,
        m.clientEmail,
        m.recipient,
        m.pixKey,
        m.bankAgency,
        m.bankAccount,
        m.endToEndId,
        m.inboundEndToEndId,
        m.numeroRequisicao,
        m.identificadorPagamento,
        m.bbPagamentosIdentificador,
        m.bbPagamentosProtocol,
        m.description,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [allTransferOrders, statusFilter, searchQuery]);

  const handleCopyTxid = (txid: string) => {
    try {
      navigator.clipboard.writeText(txid);
      setCopiedTxid(txid);
      setTimeout(() => setCopiedTxid(null), 1800);
    } catch {}
  };

  const filterButtons: Array<{ id: WithdrawalFilterStatus; label: string; count: number }> = [
    { id: 'TODOS', label: 'Todos', count: counts.TODOS },
    { id: 'PENDENTE', label: 'Aguardando Disparo GX', count: counts.PENDENTE },
    { id: 'PROCESSANDO', label: 'Aguardando SPI', count: counts.PROCESSANDO },
    { id: 'CONCLUIDO', label: 'Concluído', count: counts.CONCLUIDO },
    { id: 'ESTORNADO_ERRO', label: 'Estornado/Erro', count: counts.ESTORNADO_ERRO },
  ];

  const handleRowQueryBatch = async (m: Movement) => {
    const res = await onQueryBatchStatus(m);
    if (res && typeof res === 'object') {
      setLocalQueryResult(res);
    }
  };

  const handleManualDirectLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onDirectQueryBatch) return;
    const rawInput = manualEndToEndId.trim();
    if (!rawInput) return;
    const isNumericReq = /^\d+$/.test(rawInput);
    const res = await onDirectQueryBatch(
      isNumericReq ? { numeroRequisicao: rawInput } : { endToEndId: rawInput }
    );
    if (res && typeof res === 'object') {
      setLocalQueryResult(res);
    }
  };

  const handleCopyQueryJson = () => {
    if (!activeQueryResult) return;
    try {
      const text =
        typeof activeQueryResult.bbResponse === 'string'
          ? activeQueryResult.bbResponse
          : JSON.stringify(activeQueryResult.bbResponse, null, 2);
      navigator.clipboard.writeText(text);
      setCopiedQueryJson(true);
      setTimeout(() => setCopiedQueryJson(false), 1800);
    } catch {}
  };

  return (
    <div className="space-y-4">
      <div className="bg-[#0b0e11] border border-[#38bdf8]/30 rounded-xl px-4 py-2.5 text-[11px] text-[#eaecef] flex flex-wrap items-center justify-between gap-2">
        <span>
          <strong className="text-[#f0b90b]">Global Exchange · Trilho Pix Direto (Instituição Independente · Doc Débito/Crédito: 0)</strong>
          {' · '}
          Origem: <strong>Conta Individual Cliente Global Exchange (PF/PJ)</strong> ➔ Destino: <strong>Chave Pix / Conta escolhida pelo cliente</strong>
        </span>
        <span className="text-[#38bdf8] font-semibold">100% desvinculado da conta PJ Engecema · Sem Escrow</span>
      </div>

      {/* Card Visível no Topo da Aba com Resultado Real da Consulta (Global Exchange / BB Pix v2) */}
      {activeQueryResult && (() => {
        const isSpiTransit =
          activeQueryResult.httpStatus === 404 ||
          activeQueryResult.status === 'AGUARDANDO_COMPENSACAO_SPI';
        const isRealError = !isSpiTransit && (activeQueryResult.isRejectedInBB || !activeQueryResult.success);
        return (
        <div
          ref={queryCardRef}
          className={`rounded-xl border p-4 space-y-3 shadow-lg ${
            activeQueryResult.isSettledInBB
              ? 'bg-[#02c076]/10 border-[#02c076]/40'
              : isRealError
                ? 'bg-[#cf304a]/10 border-[#cf304a]/40'
                : 'bg-[#38bdf8]/10 border-[#38bdf8]/40'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2f343b] pb-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`px-2 py-0.5 rounded font-mono font-bold text-xs ${
                  activeQueryResult.httpStatus >= 200 && activeQueryResult.httpStatus < 300
                    ? 'bg-[#02c076] text-black'
                    : isSpiTransit
                      ? 'bg-[#38bdf8] text-black'
                      : 'bg-[#cf304a] text-white'
                }`}
              >
                HTTP {activeQueryResult.httpStatus}
              </span>
              <span
                className={`px-2 py-0.5 rounded font-bold text-[11px] ${
                  activeQueryResult.isSettledInBB
                    ? 'bg-[#02c076]/20 text-[#02c076] border border-[#02c076]/40'
                    : isRealError
                      ? 'bg-[#cf304a]/20 text-[#cf304a] border border-[#cf304a]/40'
                      : 'bg-[#38bdf8]/20 text-[#38bdf8] border border-[#38bdf8]/40'
                }`}
              >
                {activeQueryResult.isSettledInBB
                  ? 'CONCLUIDO · Compensado e confirmado no BB'
                  : isSpiTransit
                    ? 'AGUARDANDO_COMPENSACAO_SPI · Em trânsito no BACEN / SPI'
                    : isRealError
                      ? 'Ocorrência / Erro na Integração'
                      : 'Disparado pela Global Exchange · Em Trânsito SPI'}
              </span>
              <span className="font-bold text-xs text-[#eaecef]">
                Retorno Pix · Global Exchange (Saída) ➔ Banco do Brasil Pix v2 (App I99069)
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopyQueryJson}
                className="px-2.5 py-1 bg-[#1e2329] hover:bg-[#2b3139] border border-[#2f343b] rounded text-[11px] font-semibold text-[#eaecef] flex items-center gap-1 cursor-pointer"
              >
                {copiedQueryJson ? <Check className="w-3 h-3 text-[#02c076]" /> : <Copy className="w-3 h-3 text-[#f0b90b]" />}
                <span>{copiedQueryJson ? 'JSON Copiado' : 'Copiar JSON'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setLocalQueryResult(null);
                  onClearQueryResult?.();
                }}
                className="text-[#848e9c] hover:text-white p-1 cursor-pointer"
                title="Fechar resultado"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="text-xs text-[#eaecef] font-medium">{activeQueryResult.message}</div>

          {activeQueryResult.bbStateDetail && (
            <div
              className={`p-2.5 rounded-lg text-xs font-mono border ${
                activeQueryResult.isSettledInBB
                  ? 'bg-[#02c076]/15 border-[#02c076]/40 text-[#02c076]'
                  : isRealError
                    ? 'bg-[#cf304a]/15 border-[#cf304a]/40 text-[#cf304a]'
                    : 'bg-[#38bdf8]/10 border-[#38bdf8]/40 text-[#38bdf8]'
              }`}
            >
              <strong>Estado Real / Detalhe:</strong> {activeQueryResult.bbStateDetail}
            </div>
          )}

          {activeQueryResult.rejectionReason && activeQueryResult.rejectionReason !== activeQueryResult.bbStateDetail && (
            <div className="p-2.5 bg-[#cf304a]/15 border border-[#cf304a]/40 rounded-lg text-xs font-mono text-[#cf304a]">
              <strong>Motivo exato:</strong> {activeQueryResult.rejectionReason}
            </div>
          )}

          {/* Endpoint consultado: GET [PIX_V2_E2E] ou POST [GLOBAL_EXCHANGE_PAYOUT] */}
          {(() => {
            const rawEndpoints = Array.isArray(activeQueryResult.queriedEndpoints)
              ? activeQueryResult.queriedEndpoints
              : [];
            const e2eEp =
              rawEndpoints.find((ep) => ep.tipo === 'PIX_V2_E2E') ||
              (Array.isArray(activeQueryResult.respondingUrls)
                ? activeQueryResult.respondingUrls.find((ru) => ru.tipo === 'PIX_V2_E2E')
                : undefined);
            const displayUrl =
              e2eEp?.url || activeQueryResult.respondingUrl || activeQueryResult.endpoint;
            const displayHttp = e2eEp?.httpStatus ?? activeQueryResult.httpStatus;

            if (!displayUrl) return null;

            const is2xx = displayHttp >= 200 && displayHttp < 300;
            const is404Spi = displayHttp === 404;
            const isGxDispatch = activeQueryResult.stage === 'gx_dispatch' && !e2eEp;
            return (
              <div
                className={`bg-[#0b0e11] border rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono ${
                  is2xx ? 'border-[#02c076]/40' : is404Spi ? 'border-[#38bdf8]/40' : 'border-[#cf304a]/40'
                }`}
              >
                <span className="text-[#eaecef] break-all">{displayUrl}</span>
                <span
                  className={`px-2 py-0.5 rounded font-bold text-[10px] ${
                    is2xx
                      ? 'bg-[#02c076]/20 text-[#02c076] border border-[#02c076]/40'
                      : is404Spi
                        ? 'bg-[#38bdf8]/20 text-[#38bdf8] border border-[#38bdf8]/40'
                        : 'bg-[#cf304a]/20 text-[#cf304a]'
                  }`}
                >
                  {isGxDispatch
                    ? `POST [GLOBAL_EXCHANGE] HTTP ${displayHttp}`
                    : `GET [PIX_V2_E2E] HTTP ${displayHttp}`}
                </span>
              </div>
            );
          })()}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono">
            <div className="bg-[#0b0e11] border border-[#2f343b] rounded p-2">
              <span className="text-[10px] text-[#848e9c] block">EndToEnd ID (E2E) Final:</span>
              <strong className="text-[#02c076] break-all">{activeQueryResult.endToEndId || '—'}</strong>
            </div>
            <div className="bg-[#0b0e11] border border-[#2f343b] rounded p-2">
              <span className="text-[10px] text-[#848e9c] block">Nº Requisição / ID Pagto:</span>
              <strong className="text-[#f0b90b] break-all">
                {activeQueryResult.numeroRequisicao || '—'}
                {activeQueryResult.identificadorPagamento ? ` / ${activeQueryResult.identificadorPagamento}` : ''}
              </strong>
            </div>
            <div className="bg-[#0b0e11] border border-[#2f343b] rounded p-2">
              <span className="text-[10px] text-[#848e9c] block">Status Mapeado:</span>
              <strong className={activeQueryResult.isSettledInBB ? 'text-[#02c076]' : isRealError ? 'text-[#cf304a]' : 'text-[#38bdf8]'}>
                {activeQueryResult.status || (activeQueryResult.isSettledInBB ? 'CONCLUIDO' : isSpiTransit ? 'AGUARDANDO_COMPENSACAO_SPI' : '—')}
              </strong>
            </div>
            <div className="bg-[#0b0e11] border border-[#2f343b] rounded p-2">
              <span className="text-[10px] text-[#848e9c] block">E2E Entrada (App 306867):</span>
              <strong className="text-[#38bdf8] break-all">{activeQueryResult.inboundEndToEndId || '/api/webhook/pix'}</strong>
            </div>
          </div>

          <div>
            <span className="block text-[10px] font-bold uppercase text-[#848e9c] mb-1">
              JSON Retornado pela API:
            </span>
            <pre className="p-3 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[11px] font-mono text-[#eaecef] overflow-x-auto max-h-72 whitespace-pre-wrap break-all">
              {typeof activeQueryResult.bbResponse === 'string'
                ? activeQueryResult.bbResponse
                : JSON.stringify(activeQueryResult.bbResponse, null, 2)}
            </pre>
          </div>
        </div>
        );
      })()}

      {/* Barra de Consulta Direta por Nº Requisição (Pagamentos em Lote) ou EndToEnd ID (E2E) */}
      {onDirectQueryBatch && (
        <form
          onSubmit={handleManualDirectLookup}
          className="bg-[#0b0e11] border border-[#2f343b] rounded-xl p-3 flex flex-col md:flex-row md:items-center gap-2.5 text-xs"
        >
          <span className="text-[11px] font-bold text-[#848e9c] whitespace-nowrap">
            Consulta Direta BB (Lote / E2E):
          </span>
          <input
            type="text"
            value={manualEndToEndId}
            onChange={(e) => setManualEndToEndId(e.target.value)}
            placeholder="Informe o Nº da Requisição (Pagamentos em Lote) ou EndToEnd ID (E2E)"
            className="flex-1 px-3 py-1.5 bg-[#1e2329] border border-[#2f343b] focus:border-[#38bdf8] rounded-lg text-xs font-mono text-[#eaecef] placeholder-[#848e9c] outline-none"
          />
          <button
            type="submit"
            disabled={queryingTxid === 'MANUAL_QUERY' || !manualEndToEndId.trim()}
            className="px-3.5 py-1.5 bg-[#38bdf8] hover:bg-[#0ea5e9] text-black font-bold text-xs rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${queryingTxid === 'MANUAL_QUERY' ? 'animate-spin' : ''}`} />
            <span>Consultar Liquidação BB</span>
          </button>
        </form>
      )}

      {/* Resumo Financeiro da Aba */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#0b0e11] border border-[#2f343b] rounded-xl p-3.5">
          <span className="text-[11px] text-[#848e9c] block">Total de Ordens Registradas</span>
          <div className="text-lg font-bold font-mono text-[#eaecef] mt-1">{counts.TODOS}</div>
          <span className="text-[10px] text-[#848e9c]">Saques Pix, TED BB & Estornos</span>
        </div>
        <div className="bg-[#0b0e11] border border-[#f0b90b]/30 rounded-xl p-3.5">
          <span className="text-[11px] text-[#848e9c] block">Aguardando Disparo GX / SPI</span>
          <div className="text-lg font-bold font-mono text-[#f0b90b] mt-1">
            {counts.PENDENTE + counts.PROCESSANDO}
          </div>
          <span className="text-[10px] font-mono text-[#848e9c]">
            R$ {counts.totalPendenteValor.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
          </span>
        </div>
        <div className="bg-[#0b0e11] border border-[#02c076]/30 rounded-xl p-3.5">
          <span className="text-[11px] text-[#848e9c] block">Concluídos (Confirmados BB)</span>
          <div className="text-lg font-bold font-mono text-[#02c076] mt-1">{counts.CONCLUIDO}</div>
          <span className="text-[10px] font-mono text-[#848e9c]">
            R$ {counts.totalConcluidoValor.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
          </span>
        </div>
        <div className="bg-[#0b0e11] border border-[#cf304a]/30 rounded-xl p-3.5">
          <span className="text-[11px] text-[#848e9c] block">Estornados / Ocorrências</span>
          <div className="text-lg font-bold font-mono text-[#cf304a] mt-1">{counts.ESTORNADO_ERRO}</div>
          <span className="text-[10px] font-mono text-[#848e9c]">
            R$ {counts.totalEstornadoValor.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
          </span>
        </div>
      </div>

      {/* Filtros Rápidos + Busca */}
      <div className="bg-[#0b0e11] border border-[#2f343b] rounded-xl p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {filterButtons.map((btn) => {
            const isActive = statusFilter === btn.id;
            return (
              <button
                key={btn.id}
                type="button"
                onClick={() => setStatusFilter(btn.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                  isActive
                    ? 'bg-[#f0b90b] text-black font-bold'
                    : 'bg-[#1e2329] text-[#848e9c] hover:text-[#eaecef] border border-[#2f343b]'
                }`}
              >
                <span>{btn.label}</span>
                <span
                  className={`px-1.5 py-0.2 rounded text-[10px] font-mono ${
                    isActive ? 'bg-black/20 text-black' : 'bg-[#0b0e11] text-[#848e9c]'
                  }`}
                >
                  {btn.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="relative w-full lg:w-80">
          <Search className="w-3.5 h-3.5 text-[#848e9c] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar por nome, CPF/Chave Pix ou TXID..."
            className="w-full pl-8 pr-8 py-2 bg-[#1e2329] border border-[#2f343b] focus:border-[#f0b90b] rounded-lg text-xs text-[#eaecef] placeholder-[#848e9c] outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#848e9c] hover:text-[#eaecef]"
              title="Limpar busca"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Tabela Completa de Saques e Transferências Bancárias */}
      <div className="bg-[#0b0e11] border border-[#2f343b] rounded-xl overflow-hidden">
        {filteredOrders.length === 0 ? (
          <div className="p-8 text-center text-xs text-[#848e9c]">
            Nenhuma ordem de saque ou transferência bancária encontrada para os filtros selecionados.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#14171c] border-b border-[#2f343b] text-[10px] uppercase tracking-wider text-[#848e9c]">
                <tr>
                  <th className="py-3 px-4">ID / TXID</th>
                  <th className="py-3 px-4">Beneficiário</th>
                  <th className="py-3 px-4">Chave Pix / Dados Bancários</th>
                  <th className="py-3 px-4 text-right">Valor</th>
                  <th className="py-3 px-4">Data / Hora</th>
                  <th className="py-3 px-4">Status Liquidação</th>
                  <th className="py-3 px-4">Retorno API BB</th>
                  <th className="py-3 px-4 text-right">Ações Rápidas</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2f343b]">
                {filteredOrders.map((m) => {
                  const classified = classifyWithdrawalOrder(m);
                  const flow = resolveDirectFlowMetadata(m);
                  const txid = m.txid || m.id;
                  const isWithdrawalOrder =
                    m.type === 'SAQUE BANCÁRIO' || m.type === 'TRANSFERÊNCIA PIX BB';
                  const isActionablePending =
                    isWithdrawalOrder &&
                    classified.category !== 'CONCLUIDO' &&
                    m.status !== 'ESTORNADO' &&
                    m.status !== 'CANCELADO' &&
                    m.bankStatus !== 'ESTORNADO_CUSTODIA';
                  const isQueryingThis = queryingTxid === txid;

                  return (
                    <tr key={String(txid).toLowerCase()} className="hover:bg-[#1e2329]/60 transition align-top">
                      {/* ID / TXID */}
                      <td className="py-3.5 px-4 font-mono">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[#f0b90b] font-bold" title={txid}>
                            {txid.length > 16 ? `${txid.slice(0, 10)}...${txid.slice(-4)}` : txid}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopyTxid(txid)}
                            className="text-[#848e9c] hover:text-[#eaecef] p-0.5 cursor-pointer"
                            title="Copiar TXID completo"
                          >
                            {copiedTxid === txid ? (
                              <Check className="w-3 h-3 text-[#02c076]" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                        </div>
                        {(m.numeroRequisicao || m.bbPagamentosProtocol) && (
                          <div className="text-[10px] text-[#f0b90b] mt-0.5 truncate max-w-[185px]" title={`Requisição #${m.numeroRequisicao || m.bbPagamentosProtocol}`}>
                            Req #{m.numeroRequisicao || m.bbPagamentosProtocol}
                          </div>
                        )}
                        {(m.identificadorPagamento || m.bbPagamentosIdentificador) && (
                          <div className="text-[10px] text-[#848e9c] mt-0.5 truncate max-w-[185px]" title={`ID Pagto ${m.identificadorPagamento || m.bbPagamentosIdentificador}`}>
                            ID Pgto: {m.identificadorPagamento || m.bbPagamentosIdentificador}
                          </div>
                        )}
                        {m.inboundEndToEndId && (
                          <div className="text-[10px] text-[#38bdf8] mt-0.5 truncate max-w-[185px]" title={m.inboundEndToEndId}>
                            E2E Entrada: {m.inboundEndToEndId}
                          </div>
                        )}
                        {m.endToEndId && (
                          <div className="text-[10px] text-[#02c076] mt-0.5 truncate max-w-[185px]" title={m.endToEndId}>
                            E2E: {m.endToEndId}
                          </div>
                        )}
                      </td>

                      {/* Origem: Conta Individual Cliente Global Exchange (PF/PJ) */}
                      <td className="py-3.5 px-4">
                        <div className="font-semibold text-[#eaecef]">{m.clientName || '—'}</div>
                        <div className="text-[11px] font-mono text-[#848e9c]">{m.clientEmail}</div>
                        <div className="text-[10px] text-[#38bdf8] mt-1">
                          Origem: Conta Individual Cliente GX ({flow.accountType})
                        </div>
                        <span className="inline-block mt-1 px-1.5 py-0.5 rounded bg-[#1e2329] border border-[#2f343b] text-[10px] text-[#848e9c]">
                          {m.type} · Sem Escrow
                        </span>
                      </td>

                      {/* Destino escolhido pelo cliente */}
                      <td className="py-3.5 px-4 max-w-[230px]">
                        {m.pixKey ? (
                          <div>
                            <span className="text-[10px] uppercase font-bold text-[#38bdf8] block">
                              Destino Pix ({m.pixKeyType || 'CHAVE'})
                            </span>
                            <span className="font-mono text-[#eaecef] break-all">{m.pixKey}</span>
                          </div>
                        ) : m.bankAgency || m.bankAccount ? (
                          <div className="font-mono text-[#eaecef]">
                            <span className="text-[10px] uppercase text-[#848e9c] block">
                              Destino Conta BB
                            </span>
                            Ag {m.bankAgency || '—'} · Cc {m.bankAccount || '—'}
                            {m.accountDigit ? `-${m.accountDigit}` : ''}
                          </div>
                        ) : (
                          <span className="text-[#848e9c] text-[11px] break-words">
                            {flow.destLabel}
                          </span>
                        )}
                      </td>

                      {/* Valor */}
                      <td className="py-3.5 px-4 text-right font-mono whitespace-nowrap">
                        <div
                          className={`font-bold text-sm ${
                            m.type === 'ESTORNO DE SAQUE'
                              ? 'text-[#38bdf8]'
                              : classified.category === 'CONCLUIDO'
                                ? 'text-[#02c076]'
                                : 'text-[#eaecef]'
                          }`}
                        >
                          {m.type === 'ESTORNO DE SAQUE' ? '+' : '-'} R${' '}
                          {Number(m.value || 0).toLocaleString('pt-BR', {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </div>
                        <div className="text-[10px] text-[#848e9c]">
                          Global Exchange · Trilho Pix Direto
                        </div>
                      </td>

                      {/* Data / Hora */}
                      <td className="py-3.5 px-4 font-mono text-[11px] text-[#848e9c] whitespace-nowrap">
                        <div className="text-[#eaecef]">
                          {new Date(m.createdAt).toLocaleString('pt-BR')}
                        </div>
                        {m.settledAt && (
                          <div className="text-[10px] text-[#02c076] mt-0.5">
                            Pago: {new Date(m.settledAt).toLocaleString('pt-BR')}
                          </div>
                        )}
                        {m.refundedAt && (
                          <div className="text-[10px] text-[#38bdf8] mt-0.5">
                            Estorno: {new Date(m.refundedAt).toLocaleString('pt-BR')}
                          </div>
                        )}
                      </td>

                      {/* Status Liquidação */}
                      <td className="py-3.5 px-4">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold whitespace-nowrap ${classified.badgeClass}`}
                        >
                          {classified.category === 'CONCLUIDO' && <CheckCircle2 className="w-3 h-3" />}
                          {classified.category === 'PENDENTE' && <Clock className="w-3 h-3" />}
                          {classified.category === 'PROCESSANDO' && <RefreshCw className="w-3 h-3" />}
                          {classified.category === 'ESTORNADO_ERRO' && <AlertTriangle className="w-3 h-3" />}
                          {classified.label}
                        </span>
                        {m.bbStateDetail && (
                          <div className="text-[10px] text-[#38bdf8] font-mono mt-1 max-w-[220px] break-words">
                            {m.bbStateDetail}
                          </div>
                        )}
                        {m.note && (
                          <div
                            className="text-[10px] text-[#848e9c] mt-1 max-w-[200px] line-clamp-2"
                            title={sanitizeOperationalNote(m.note)}
                          >
                            {sanitizeOperationalNote(m.note)}
                          </div>
                        )}
                      </td>

                      {/* Retorno API BB */}
                      <td className="py-3.5 px-4 max-w-[220px]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {m.bbPagamentosHttpStatus !== undefined ? (
                            <span
                              className={`px-1.5 py-0.5 rounded font-mono font-bold text-[10px] ${
                                m.bbPagamentosHttpStatus >= 200 && m.bbPagamentosHttpStatus < 300
                                  ? 'bg-[#02c076]/15 text-[#02c076]'
                                  : m.bbPagamentosHttpStatus === 404
                                    ? 'bg-[#38bdf8]/15 text-[#38bdf8] border border-[#38bdf8]/30'
                                    : 'bg-[#cf304a]/15 text-[#cf304a]'
                              }`}
                            >
                              {m.bbPagamentosHttpStatus === 404 ? 'HTTP 404 (SPI)' : `HTTP ${m.bbPagamentosHttpStatus}`}
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded bg-[#1e2329] text-[#848e9c] font-mono text-[10px]">
                              Sem retorno API
                            </span>
                          )}

                          {m.bbPagamentosResponse && (
                            <button
                              type="button"
                              onClick={() => setInspectingBbMovement(m)}
                              className="px-1.5 py-0.5 rounded bg-[#2b3139] hover:bg-[#353c46] text-[#f0b90b] text-[10px] font-semibold flex items-center gap-1 cursor-pointer"
                            >
                              <Eye className="w-3 h-3" />
                              JSON
                            </button>
                          )}
                        </div>
                        {m.errorDetail && (
                          <div className="text-[10px] text-[#cf304a] mt-1 break-words">
                            {m.errorDetail}
                          </div>
                        )}
                      </td>

                      {/* Ações Rápidas */}
                      <td className="py-3.5 px-4">
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          {isWithdrawalOrder && (Boolean(m.numeroRequisicao || m.bbPagamentosProtocol) || Boolean(m.endToEndId)) && (
                            <button
                              type="button"
                              onClick={() => handleRowQueryBatch(m)}
                              disabled={isQueryingThis}
                              title="Consultar liquidação no Banco do Brasil (Pagamentos em Lote / Pix V2)"
                              className="px-2.5 py-1 bg-[#1e2329] hover:bg-[#2b3139] text-[#38bdf8] border border-[#38bdf8]/30 rounded text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
                            >
                              <RefreshCw className={`w-3 h-3 ${isQueryingThis ? 'animate-spin' : ''}`} />
                              <span>{isQueryingThis ? 'Consultando...' : 'Consultar Liquidação BB'}</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onOpenReceipt(m)}
                            title="Visualizar comprovante oficial"
                            className="px-2.5 py-1 bg-[#1e2329] hover:bg-[#2b3139] text-[#f0b90b] border border-[#f0b90b]/30 rounded text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                          >
                            <FileText className="w-3 h-3" />
                            <span>Comprovante</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => downloadMovementReceiptFile(m)}
                            title="Baixar arquivo de comprovante (.txt)"
                            className="px-2 py-1 bg-[#1e2329] hover:bg-[#2b3139] text-[#eaecef] border border-[#2f343b] rounded text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                          >
                            <Download className="w-3 h-3" />
                          </button>

                          {isActionablePending && (
                            <>
                              {!m.numeroRequisicao && !m.bbPagamentosProtocol && !m.endToEndId && (
                                <button
                                  type="button"
                                  onClick={() => onConfirmWithdrawal(m)}
                                  title="Disparar repasse via Pagamentos em Lote (v1 · App 300132)"
                                  className="px-2.5 py-1 bg-[#02c076] hover:bg-[#02a062] text-black rounded text-[11px] font-bold flex items-center gap-1 transition cursor-pointer"
                                >
                                  <Send className="w-3 h-3" />
                                  <span>Disparar Lote (BB 300132)</span>
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => onManualConfirmWithdrawal(m)}
                                title="Concluir liquidação direta pela Mesa de Operações Global Exchange com registro de E2E"
                                className="px-2.5 py-1 bg-[#f0b90b]/20 hover:bg-[#f0b90b]/30 text-[#f0b90b] border border-[#f0b90b]/40 rounded text-[11px] font-bold flex items-center gap-1 transition cursor-pointer"
                              >
                                <ArrowUpRight className="w-3 h-3" />
                                <span>Concluir (Mesa GX)</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => onRefundWithdrawal(m)}
                                title="Estornar saque e devolver saldo ao cliente"
                                className="px-2.5 py-1 bg-[#2b3139] hover:bg-[#cf304a]/25 text-[#cf304a] border border-[#cf304a]/30 rounded text-[11px] font-bold flex items-center gap-1 transition cursor-pointer"
                              >
                                <RotateCcw className="w-3 h-3" />
                                <span>Estornar</span>
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal de Inspeção do JSON Retornado pela API */}
      {inspectingBbMovement && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-[#1e2329] border border-[#474d57] rounded-xl max-w-2xl w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#2f343b] pb-3">
              <div className="flex items-center gap-2">
                <Building2 className="w-4 h-4 text-[#f0b90b]" />
                <h4 className="text-sm font-bold text-[#eaecef]">
                  Retorno da API · Global Exchange / Banco do Brasil Pix v2
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setInspectingBbMovement(null)}
                className="text-[#848e9c] hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] font-mono">
              <div className="bg-[#0b0e11] p-2.5 rounded border border-[#2f343b]">
                <span className="text-[#848e9c] block text-[10px]">TXID da Ordem:</span>
                <strong className="text-[#f0b90b] break-all">{inspectingBbMovement.txid}</strong>
              </div>
              <div className="bg-[#0b0e11] p-2.5 rounded border border-[#2f343b]">
                <span className="text-[#848e9c] block text-[10px]">EndToEnd ID (E2E):</span>
                <strong className="text-[#02c076] break-all">
                  {inspectingBbMovement.endToEndId || '—'}
                </strong>
              </div>
              <div className="bg-[#0b0e11] p-2.5 rounded border border-[#2f343b]">
                <span className="text-[#848e9c] block text-[10px]">Status HTTP API:</span>
                <strong
                  className={
                    inspectingBbMovement.bbPagamentosHttpStatus &&
                    inspectingBbMovement.bbPagamentosHttpStatus < 300
                      ? 'text-[#02c076]'
                      : inspectingBbMovement.bbPagamentosHttpStatus === 404
                        ? 'text-[#38bdf8]'
                        : 'text-[#cf304a]'
                  }
                >
                  {inspectingBbMovement.bbPagamentosHttpStatus === 404
                    ? 'HTTP 404 (SPI)'
                    : `HTTP ${inspectingBbMovement.bbPagamentosHttpStatus ?? '—'}`}
                </strong>
              </div>
            </div>

            <pre className="p-3 bg-[#0b0e11] border border-[#2f343b] rounded-lg text-[11px] font-mono text-[#eaecef] overflow-x-auto max-h-80 whitespace-pre-wrap break-all">
              {typeof inspectingBbMovement.bbPagamentosResponse === 'string'
                ? inspectingBbMovement.bbPagamentosResponse
                : JSON.stringify(inspectingBbMovement.bbPagamentosResponse, null, 2)}
            </pre>

            <div className="flex justify-end gap-2 pt-2 border-t border-[#2f343b]">
              <button
                type="button"
                onClick={() => downloadMovementReceiptFile(inspectingBbMovement)}
                className="px-3.5 py-2 bg-[#2b3139] hover:bg-[#353c46] text-[#eaecef] rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[#f0b90b]" />
                Baixar Comprovante
              </button>
              <button
                type="button"
                onClick={() => setInspectingBbMovement(null)}
                className="px-4 py-2 bg-[#f0b90b] hover:bg-[#e0ab07] text-black rounded-lg text-xs font-bold cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
