import React from 'react';
import { Movement } from '../types/exchange';
import { PIX_BB_CONFIG } from '../services/pixBB';
import { X, CheckCircle2, Printer, ShieldCheck } from 'lucide-react';

interface ReceiptModalProps {
  movement: Movement | null;
  onClose: () => void;
}

export const ReceiptModal: React.FC<ReceiptModalProps> = ({
  movement,
  onClose,
}) => {
  if (!movement) return null;

  const isWithdrawalFlow =
    movement.type === 'SAQUE BANCÁRIO' ||
    movement.type === 'TRANSFERÊNCIA PIX BB' ||
    movement.type === 'ESTORNO DE SAQUE';
  const docDigits = String(movement.clientDocument || '').replace(/\D/g, '');
  const accountType =
    movement.accountType ||
    (docDigits.length === 14 ? 'PJ' : docDigits.length === 11 ? 'PF' : 'PF/PJ');
  const originDisplay =
    movement.origemConta ||
    `Conta Individual Cliente Global Exchange (${accountType} - ${movement.clientName || movement.clientEmail}${movement.clientDocument ? ` · ${movement.clientDocument}` : ''})`;
  const destDisplay =
    movement.destinoEscolhido ||
    movement.recipient ||
    (movement.pixKey ? `Chave Pix (${movement.pixKeyType || 'PIX'}): ${movement.pixKey}` : 'Destino escolhido pelo cliente');
  const sanitizedNote = String(movement.note || '')
    .replace(/\s*·?\s*Contrato\s*\d+/gi, '')
    .replace(/GX PAGAMENTOS\s*\([^)]*\)/gi, 'Global Exchange · Trilho Pix Direto')
    .trim();

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-sm">
      <div className="bg-[#1e2329] border border-[#474d57] rounded-xl max-w-lg w-full p-6 text-[#eaecef] shadow-2xl relative">
        <button
          onClick={onClose}
          className="absolute top-4 right-4 text-[#848e9c] hover:text-white p-1 rounded"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="text-center pb-4 border-b border-[#2f343b] mb-4">
          <div className="text-lg font-bold text-[#f0b90b] tracking-wider">
            GX GLOBAL EXCHANGE
          </div>
          <div className="text-xs text-[#848e9c]">
            Comprovante Oficial de Operação Auditável
          </div>
          {movement.status === 'ESTORNADO' || movement.bankStatus === 'ESTORNADO_CUSTODIA' ? (
            <div className="inline-flex items-center gap-1 text-[11px] font-bold text-[#38bdf8] mt-2 bg-[#38bdf8]/10 px-2.5 py-0.5 rounded border border-[#38bdf8]/30">
              <ShieldCheck className="w-3.5 h-3.5 text-[#38bdf8]" />
              Status: SAQUE ESTORNADO PARA A CUSTÓDIA (SALDO DEVOLVIDO)
            </div>
          ) : movement.type === 'ESTORNO DE SAQUE' ? (
            <div className="inline-flex items-center gap-1 text-[11px] font-bold text-[#02c076] mt-2 bg-[#02c076]/10 px-2.5 py-0.5 rounded border border-[#02c076]/30">
              <CheckCircle2 className="w-3.5 h-3.5 text-[#02c076]" />
              Status: CRÉDITO DE ESTORNO LIQUIDADO NA CUSTÓDIA
            </div>
          ) : movement.type === 'SAQUE BANCÁRIO' || movement.type === 'TRANSFERÊNCIA PIX BB' ? (
            movement.status === 'CONCLUIDO' ||
            movement.bankStatus === 'CONCLUIDO' ||
            movement.status === 'CONCLUIDO_PAGO_BB' ||
            movement.bankStatus === 'CONCLUIDO_PAGO_BB' ||
            movement.bankStatus === 'LIQUIDADO_BANCO_DO_BRASIL' ||
            movement.status === 'CONFIRMADO' ? (
              <div className="inline-flex items-center gap-1 text-[11px] font-bold text-[#02c076] mt-2 bg-[#02c076]/10 px-2.5 py-0.5 rounded border border-[#02c076]/20">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Status: CONCLUÍDO · COMPENSADO NO BANCO DO BRASIL
              </div>
            ) : movement.status === 'ERRO_BB' || movement.bankStatus === 'ERRO_BANCO_DO_BRASIL' || Boolean(movement.errorDetail) ? (
              <div className="inline-flex items-center gap-1 text-[11px] font-bold text-[#cf304a] mt-2 bg-[#cf304a]/10 px-2.5 py-0.5 rounded border border-[#cf304a]/30">
                <ShieldCheck className="w-3.5 h-3.5 text-[#cf304a]" />
                Status: ESTORNADO / ERRO NO DISPARO
              </div>
            ) : movement.status === 'AGUARDANDO_COMPENSACAO_SPI' ||
              movement.bankStatus === 'AGUARDANDO_COMPENSACAO_SPI' ||
              movement.status === 'PROCESSANDO_LOTE_BB' ||
              movement.bankStatus === 'PROCESSANDO_LOTE_BB' ||
              movement.status === 'PROCESSADO_ALCADA_BB' ||
              movement.bankStatus === 'PROCESSADO_ALCADA_BB' ||
              Boolean(movement.endToEndId) ? (
              <div className="inline-flex items-center gap-1 text-[11px] font-bold text-[#38bdf8] mt-2 bg-[#38bdf8]/10 px-2.5 py-0.5 rounded border border-[#38bdf8]/30">
                <ShieldCheck className="w-3.5 h-3.5 text-[#38bdf8]" />
                Status: AGUARDANDO COMPENSAÇÃO SPI (EM TRÂNSITO NO BACEN)
              </div>
            ) : (
              <div className="inline-flex items-center gap-1 text-[11px] font-bold text-[#f0b90b] mt-2 bg-[#f0b90b]/10 px-2.5 py-0.5 rounded border border-[#f0b90b]/30">
                <ShieldCheck className="w-3.5 h-3.5 text-[#f0b90b]" />
                Status: AGUARDANDO DISPARO GLOBAL EXCHANGE
              </div>
            )
          ) : (
            <div className="inline-flex items-center gap-1 text-[11px] font-bold text-[#02c076] mt-2 bg-[#02c076]/10 px-2.5 py-0.5 rounded border border-[#02c076]/20">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Status: CONFIRMADO NA REDE
            </div>
          )}
        </div>

        <div className="space-y-3 text-xs leading-relaxed">
          <div className="p-3 bg-[#0b0e11] rounded-lg border border-[#2f343b]">
            <span className="text-[#848e9c] block text-[11px] mb-1">
              Chave Criptográfica Única de Transação (TXID):
            </span>
            <code className="text-[#f0b90b] font-mono break-all text-[11px] font-bold block">
              {movement.txid}
            </code>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className="text-[#848e9c] block text-[11px]">Data e Horário:</span>
              <strong className="text-white">
                {new Date(movement.createdAt).toLocaleString('pt-BR')}
              </strong>
            </div>
            <div>
              <span className="text-[#848e9c] block text-[11px]">Tipo de Operação:</span>
              <strong className="text-white uppercase">{movement.type}</strong>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className="text-[#848e9c] block text-[11px]">Titular da Conta:</span>
              <strong className="text-white">{movement.clientName || movement.clientEmail}</strong>
            </div>
            <div>
              <span className="text-[#848e9c] block text-[11px]">Valor da Operação:</span>
              <strong className="text-[#02c076] font-mono text-sm">
                {movement.currency === 'BRL' || movement.type === 'DEPÓSITO PIX' || movement.type === 'SAQUE BANCÁRIO' || movement.type === 'TRANSFERÊNCIA PIX BB' ? 'R$' : 'GX'}{' '}
                {movement.value.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
              </strong>
            </div>
          </div>

          <div>
            <span className="text-[#848e9c] block text-[11px]">Descrição Completa:</span>
            <p className="bg-[#0b0e11] p-2.5 rounded border border-[#2f343b] text-white">
              {movement.description}
            </p>
          </div>

          {isWithdrawalFlow && (
            <div className="p-3 bg-[#0b0e11] border border-[#38bdf8]/30 rounded-lg space-y-1 text-[11px]">
              <div>
                <span className="text-[#38bdf8] font-bold">Origem:</span>{' '}
                <span className="text-[#eaecef]">{originDisplay}</span>
              </div>
              <div>
                <span className="text-[#f0b90b] font-bold">➔ Destino:</span>{' '}
                <span className="text-[#eaecef]">{destDisplay}</span>
              </div>
              <div className="text-[10px] text-[#848e9c]">
                Liquidação direta sem trânsito por conta escrow · Trilho: Global Exchange · Trilho Pix Direto
              </div>
            </div>
          )}

          {movement.recipient && (
            <div>
              <span className="text-[#848e9c] block text-[11px]">Destinatário Registrado:</span>
              <code className="text-[#38bdf8] bg-[#0b0e11] px-2 py-1 rounded border border-[#2f343b] block">
                {movement.recipient}
              </code>
            </div>
          )}

          {(movement.numeroRequisicao || movement.bbPagamentosProtocol || movement.identificadorPagamento || movement.bbPagamentosIdentificador) && (
            <div className="grid grid-cols-2 gap-2">
              {(movement.numeroRequisicao || movement.bbPagamentosProtocol) && (
                <div>
                  <span className="text-[#848e9c] block text-[11px]">Nº Requisição Lote (App 300132):</span>
                  <code className="text-[#f0b90b] bg-[#0b0e11] px-2 py-1 rounded border border-[#2f343b] block font-mono text-[11px]">
                    {movement.numeroRequisicao || movement.bbPagamentosProtocol}
                  </code>
                </div>
              )}
              {(movement.identificadorPagamento || movement.bbPagamentosIdentificador) && (
                <div>
                  <span className="text-[#848e9c] block text-[11px]">Identificador Pagamento BB:</span>
                  <code className="text-[#38bdf8] bg-[#0b0e11] px-2 py-1 rounded border border-[#2f343b] block font-mono text-[11px]">
                    {movement.identificadorPagamento || movement.bbPagamentosIdentificador}
                  </code>
                </div>
              )}
            </div>
          )}

          {movement.inboundEndToEndId && (
            <div>
              <span className="text-[#848e9c] block text-[11px]">E2E Entrada Pix V2 (App 306867 · Contrato 99069):</span>
              <code className="text-[#38bdf8] bg-[#0b0e11] px-2 py-1 rounded border border-[#2f343b] block font-mono text-[11px]">
                {movement.inboundEndToEndId}
              </code>
            </div>
          )}

          {movement.endToEndId && (
            <div>
              <span className="text-[#848e9c] block text-[11px]">Identificador Bacen EndToEnd ID:</span>
              <code className="text-[#02c076] bg-[#0b0e11] px-2 py-1 rounded border border-[#2f343b] block font-mono text-[11px]">
                {movement.endToEndId}
              </code>
            </div>
          )}

          {(movement.bbPagamentosHttpStatus !== undefined || movement.endToEndId || movement.bbPagamentosResponse) && (
            <div className="p-3 bg-[#0b0e11] border border-[#02c076]/30 rounded-lg space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-bold text-[#02c076]">
                  Comprovante Global Exchange / BB Pix v2
                </span>
                {movement.bbPagamentosHttpStatus !== undefined && (
                  <span
                    className={`px-1.5 py-0.5 rounded font-mono font-bold text-[10px] ${
                      movement.bbPagamentosHttpStatus === 404
                        ? 'bg-[#38bdf8]/15 text-[#38bdf8]'
                        : movement.bbPagamentosHttpStatus >= 200 && movement.bbPagamentosHttpStatus < 300
                          ? 'bg-[#02c076]/15 text-[#02c076]'
                          : 'bg-[#cf304a]/15 text-[#cf304a]'
                    }`}
                  >
                    HTTP {movement.bbPagamentosHttpStatus}
                    {movement.bbPagamentosHttpStatus === 404 ? ' (SPI)' : ''}
                  </span>
                )}
              </div>
              {movement.bbStateDetail && (
                <div className="text-[11px] font-mono text-[#38bdf8]">
                  Estado Real: <strong>{movement.bbStateDetail}</strong>
                </div>
              )}
              {movement.errorDetail && (
                <div className="text-[11px] font-mono text-[#cf304a]">
                  Motivo / Ocorrência: <strong>{movement.errorDetail}</strong>
                </div>
              )}
              {movement.bbPagamentosResponse && (
                <pre className="text-[10px] font-mono text-[#848e9c] bg-[#14171c] p-2 rounded border border-[#2f343b] overflow-x-auto max-h-36 whitespace-pre-wrap break-all">
                  {typeof movement.bbPagamentosResponse === 'string'
                    ? movement.bbPagamentosResponse
                    : JSON.stringify(movement.bbPagamentosResponse, null, 2)}
                </pre>
              )}
            </div>
          )}

          {movement.status === 'ESTORNADO' || movement.bankStatus === 'ESTORNADO_CUSTODIA' ? (
            <div className="p-2.5 bg-[#38bdf8]/10 border border-[#38bdf8]/30 rounded text-[11px] text-[#eaecef] leading-relaxed">
              <strong className="text-[#38bdf8] block mb-0.5">Nota de Estorno da Conta Individual:</strong>
              Esta ordem de saque foi estornada. O valor integral de R$ {movement.value.toFixed(2)} foi restituído de imediato para o Saldo Real com Liquidez do cliente na Global Exchange. {sanitizedNote}
            </div>
          ) : (movement.type === 'SAQUE BANCÁRIO' || movement.type === 'TRANSFERÊNCIA PIX BB') &&
            movement.status !== 'CONCLUIDO' &&
            movement.bankStatus !== 'CONCLUIDO' &&
            movement.status !== 'CONCLUIDO_PAGO_BB' &&
            movement.bankStatus !== 'CONCLUIDO_PAGO_BB' &&
            movement.bankStatus !== 'LIQUIDADO_BANCO_DO_BRASIL' &&
            movement.status !== 'CONFIRMADO' ? (
            <div className="p-2.5 bg-[#f0b90b]/10 border border-[#f0b90b]/30 rounded text-[11px] text-[#eaecef] leading-relaxed">
              <strong className="text-[#f0b90b] block mb-0.5">Nota Operacional Global Exchange · Fluxo em 2 Etapas (Pix V2 ➔ Pagamentos em Lote):</strong>
              O montante foi reservado da sua conta na Global Exchange em AGUARDANDO_COMPENSACAO_SPI. Assim que o Webhook Pix V2 (App 306867 · Contrato 99069) confirmar a entrada dos recursos, o repasse é enviado automaticamente pela API Pagamentos em Lote (App 300132) para a sua chave Pix até a confirmação final (CONCLUIDO). Caso ainda não tenha sido disparado, é possível estornar no painel.
            </div>
          ) : null}

          <div className="pt-2 border-t border-[#2f343b] flex items-center justify-between text-[11px] text-[#848e9c]">
            <span className="flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-[#f0b90b]" />
              {isWithdrawalFlow
                ? 'Global Exchange · Trilho Pix Direto'
                : `Custódia Escrow Engecema (CNPJ ${PIX_BB_CONFIG.formattedCnpj})`}
            </span>
            <span>{isWithdrawalFlow ? 'Liquidação Direta Sem Escrow' : 'Campinas do Piauí - PI'}</span>
          </div>
        </div>

        <div className="mt-5 pt-4 border-t border-[#2f343b] flex gap-2">
          <button
            type="button"
            onClick={handlePrint}
            className="flex-1 py-2.5 bg-[#2b3139] hover:bg-[#353c46] text-white font-semibold text-xs rounded transition flex items-center justify-center gap-1.5"
          >
            <Printer className="w-3.5 h-3.5 text-[#f0b90b]" />
            Imprimir Comprovante
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2.5 bg-[#f0b90b] hover:bg-[#e0ab07] text-black font-bold text-xs rounded transition"
          >
            Fechar
          </button>
        </div>
      </div>
    </div>
  );
};
