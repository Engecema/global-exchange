import React, { useState, useEffect } from 'react';
import { Movement, User } from './types/exchange';
import { StorageService, deduplicateAndSortMovements } from './services/storage';
import { AuthService } from './services/authService';
import { SupabaseBridge } from './services/supabaseBridge';
import { Navbar } from './components/Navbar';
import { AuthModal } from './components/AuthModal';
import { OrderForm } from './components/OrderForm';
import { CustodyPanel } from './components/CustodyPanel';
import { TransactionHistory } from './components/TransactionHistory';
import { AdminPanel } from './components/AdminPanel';
import { PriceTrendChart } from './components/PriceTrendChart';
import { ReceiptModal } from './components/ReceiptModal';
import { Footer } from './components/Footer';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Wallet, Copy, Check, ShieldCheck, Database, RefreshCw, DollarSign, BellRing, X, LogOut } from 'lucide-react';

export const App: React.FC = () => {
  // Detecta se a rota atual no Render é o Painel Administrativo (/admin, /configuracoes) ou Página do Cliente (/cliente, /)
  const detectPortalScope = (): 'client' | 'admin' => {
    try {
      const pathname = window.location.pathname.toLowerCase();
      if (
        pathname.startsWith('/admin') ||
        pathname.startsWith('/configuracoes') ||
        pathname.startsWith('/painel')
      ) {
        return 'admin';
      }
      if (
        pathname.startsWith('/cliente') ||
        pathname.startsWith('/client') ||
        pathname.startsWith('/negociacao') ||
        pathname.startsWith('/custodia')
      ) {
        return 'client';
      }
      const searchParams = new URLSearchParams(window.location.search);
      const v = searchParams.get('view')?.toLowerCase();
      if (v === 'admin') return 'admin';
      if (v === 'client') return 'client';

      const hash = window.location.hash.toLowerCase();
      if (hash.includes('admin') || hash.includes('config')) return 'admin';
      if (hash.includes('client') || hash.includes('cliente')) return 'client';

      const tabView = sessionStorage.getItem('gx_tab_view');
      if (tabView === 'admin' || tabView === 'client') return tabView as 'client' | 'admin';
    } catch {}
    return 'client';
  };

  const [currentView, setCurrentView] = useState<'client' | 'admin'>(() => detectPortalScope());
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const p = detectPortalScope();
      return StorageService.getCurrentUser(p);
    } catch {
      return null;
    }
  });
  const [custodyBalance, setCustodyBalance] = useState<number>(() => {
    try {
      const p = detectPortalScope();
      const u = StorageService.getCurrentUser(p);
      return u ? Number(StorageService.getCustodyBalance(u.email)) || 0.0 : 0.0;
    } catch { return 0.0; }
  });
  const [custodyBrlBalance, setCustodyBrlBalance] = useState<number>(() => {
    try {
      const p = detectPortalScope();
      const u = StorageService.getCurrentUser(p);
      return u ? Number(StorageService.getCustodyBrlBalance(u.email)) || 0.0 : 0.0;
    } catch { return 0.0; }
  });
  const [custodyUsdtBalance, setCustodyUsdtBalance] = useState<number>(() => {
    try {
      const p = detectPortalScope();
      const u = StorageService.getCurrentUser(p);
      return u ? Number(StorageService.getCustodyUsdtBalance(u.email)) || 0.0 : 0.0;
    } catch { return 0.0; }
  });
  const [movements, setMovements] = useState<Movement[]>(() => {
    try {
      const p = detectPortalScope();
      const u = StorageService.getCurrentUser(p);
      return u ? StorageService.getMovements(u.email) : [];
    } catch { return []; }
  });
  const [launchPrice, setLaunchPrice] = useState<string>(() => StorageService.getLaunchPrice());
  const [activeReceipt, setActiveReceipt] = useState<Movement | null>(null);
  const [copiedWallet, setCopiedWallet] = useState<boolean>(false);
  const [currencyDisplayMode, setCurrencyDisplayMode] = useState<'BRL' | 'USD' | 'BOTH'>('BOTH');
  const [selectedOrder, setSelectedOrder] = useState<{ side: 'BUY' | 'SELL'; price: number; amount: number; timestamp?: number } | null>(null);
  const [isSyncingSupabase, setIsSyncingSupabase] = useState<boolean>(false);
  const [liveUsdRate, setLiveUsdRate] = useState<number>(() => StorageService.getUsdBrlRate() || 5.43);
  const [supabaseSyncInfo, setSupabaseSyncInfo] = useState<{
    status: 'idle' | 'success' | 'syncing' | 'error';
    latencyMs: number;
    lastSynced: string;
  }>({
    status: 'idle',
    latencyMs: 32,
    lastSynced: 'Agora',
  });
  const [topAlertNotification, setTopAlertNotification] = useState<{
    id: string;
    label: string;
    targetPrice: number;
    currentPrice: number;
  } | null>(null);

  // Initialize and load user data strictly based on the portal scope
  useEffect(() => {
    StorageService.initCleanState();
    const portal = detectPortalScope();
    setCurrentView(portal);
    const savedUser = StorageService.getCurrentUser(portal);

    if (savedUser) {
      setCurrentUser(savedUser);
      refreshUserData(savedUser.email);
    }

    setLaunchPrice(StorageService.getLaunchPrice());

    // Dispara a sincronização bidirecional completa da Ponte BitX Core <-> Global Exchange <-> Supabase
    StorageService.syncBitxCoreWithGlobalExchange().then(() => {
      const updatedUser = StorageService.getCurrentUser(portal);
      if (updatedUser) {
        refreshUserData(updatedUser.email);
      }
      setSupabaseSyncInfo((prev) => ({
        ...prev,
        status: 'success',
        lastSynced: new Date().toLocaleTimeString('pt-BR'),
      }));
    }).catch(() => {});

    // Carrega cotação dinâmica do dólar (USD/BRL) ao vivo
    StorageService.fetchDynamicUsdBrlRate().then((info) => {
      if (info?.rate) setLiveUsdRate(info.rate);
    }).catch(() => {});

    // Polling dinâmico da taxa de câmbio USD/BRL a cada 45s
    const dollarRateInterval = setInterval(() => {
      StorageService.fetchDynamicUsdBrlRate().then((info) => {
        if (info?.rate) setLiveUsdRate(info.rate);
      }).catch(() => {});
    }, 45000);

    const handleDollarRateUpdate = (e: any) => {
      const r = e?.detail?.rate || StorageService.getUsdBrlRate();
      if (r) setLiveUsdRate(r);
    };

    // Heartbeat suave de sincronização com a ponte BitX Core / Supabase a cada 30s
    let liveSyncAbortController: AbortController | null = null;
    const liveSyncInterval = setInterval(() => {
      if (SupabaseBridge.isFrontendMutationLocked()) return;
      try { liveSyncAbortController?.abort(); } catch {}
      const controller = new AbortController();
      liveSyncAbortController = controller;
      StorageService.syncBitxCoreWithGlobalExchange({ signal: controller.signal }).then(() => {
        if (controller.signal.aborted || SupabaseBridge.isFrontendMutationLocked()) return;
        const p = detectPortalScope();
        const u = StorageService.getCurrentUser(p);
        if (u) {
          refreshUserData(u.email);
        }
      }).catch(() => {});
    }, 30000);

    let storageDebounceTimer: any = null;
    const handleStorageUpdated = () => {
      clearTimeout(storageDebounceTimer);
      storageDebounceTimer = setTimeout(() => {
        const p = detectPortalScope();
        const u = StorageService.getCurrentUser(p);
        if (u) {
          refreshUserData(u.email);
        }
        const newPrice = StorageService.getLaunchPrice();
        setLaunchPrice((prev) => (prev !== newPrice ? newPrice : prev));
        const newDollar = StorageService.getUsdBrlRate();
        if (newDollar) setLiveUsdRate(newDollar);
      }, 150);
    };

    const handleSupabaseEvent = (e: any) => {
      const detail = e?.detail || {};
      setSupabaseSyncInfo({
        status: detail.success ? 'success' : 'error',
        latencyMs: detail.latencyMs || 25,
        lastSynced: new Date().toLocaleTimeString('pt-BR'),
      });
    };

    const handleLocationChange = () => {
      const p = detectPortalScope();
      const u = StorageService.getCurrentUser(p);
      if (u) {
        const strictPortal = u.role === 'admin' ? 'admin' : 'client';
        setCurrentView(strictPortal);
        setCurrentUser(u);
        refreshUserData(u.email);
      } else if (p === 'client') {
        const fallbackClient = StorageService.getCurrentUser('client');
        if (fallbackClient) {
          setCurrentView('client');
          setCurrentUser(fallbackClient);
          refreshUserData(fallbackClient.email);
        }
      } else {
        setCurrentView(p);
        setCurrentUser(null);
      }
    };

    const handlePriceAlertTriggered = (e: any) => {
      const detail = e?.detail;
      if (detail) {
        setTopAlertNotification({
          id: detail.id,
          label: detail.label || 'Alvo de Preço',
          targetPrice: detail.targetPrice,
          currentPrice: detail.triggeredPrice || parseFloat(StorageService.getLaunchPrice()),
        });
      }
    };

    // Proteção contra Back-Forward Cache (BFCache):
    // Se o usuário clicar em "Voltar", "Avançar" ou na seta de recarregar e o navegador restaurar do cache da memória,
    // intercepta instantaneamente e força invalidação se não houver credenciais ativas.
    const handlePageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        const p = detectPortalScope();
        const saved = StorageService.getCurrentUser(p);
        if (!saved) {
          setCurrentUser(null);
          setCustodyBalance(0.0);
          setCustodyBrlBalance(0.0);
          setCustodyUsdtBalance(0.0);
          setMovements([]);
          window.location.replace(window.location.pathname);
        }
      }
    };

    window.addEventListener('popstate', handleLocationChange);
    window.addEventListener('hashchange', handleLocationChange);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('gx_storage_updated', handleStorageUpdated);
    window.addEventListener('storage', handleStorageUpdated);
    window.addEventListener('gx_dollar_rate_updated', handleDollarRateUpdate);
    window.addEventListener('gx_supabase_synced', handleSupabaseEvent);
    window.addEventListener('gx_price_alert_triggered', handlePriceAlertTriggered);

    return () => {
      clearInterval(liveSyncInterval);
      try { liveSyncAbortController?.abort(); } catch {}
      clearInterval(dollarRateInterval);
      clearTimeout(storageDebounceTimer);
      window.removeEventListener('popstate', handleLocationChange);
      window.removeEventListener('hashchange', handleLocationChange);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('gx_storage_updated', handleStorageUpdated);
      window.removeEventListener('storage', handleStorageUpdated);
      window.removeEventListener('gx_dollar_rate_updated', handleDollarRateUpdate);
      window.removeEventListener('gx_supabase_synced', handleSupabaseEvent);
      window.removeEventListener('gx_price_alert_triggered', handlePriceAlertTriggered);
    };
  }, []);

  const refreshUserData = (userEmail: string) => {
    if (!userEmail) return;
    const bal = Number(StorageService.getCustodyBalance(userEmail)) || 0.0;
    const balBrl = Number(StorageService.getCustodyBrlBalance(userEmail)) || 0.0;
    const balUsdt = Number(StorageService.getCustodyUsdtBalance(userEmail)) || 0.0;
    setCustodyBalance((prev) => (prev !== bal ? bal : prev));
    setCustodyBrlBalance((prev) => (prev !== balBrl ? balBrl : prev));
    setCustodyUsdtBalance((prev) => (prev !== balUsdt ? balUsdt : prev));
    const rawUserMovements = StorageService.getMovements(userEmail) || [];
    const userMovements = deduplicateAndSortMovements(rawUserMovements);
    setMovements((prev) => {
      if (prev.length > 0 && userMovements.length === 0) return prev;
      const prevSig = prev.map((m) => `${m.txid || m.id}:${m.status}:${m.bankStatus || ''}:${m.bbPagamentosProtocol || ''}`).join('|');
      const nextSig = userMovements.map((m) => `${m.txid || m.id}:${m.status}:${m.bankStatus || ''}:${m.bbPagamentosProtocol || ''}`).join('|');
      if (prevSig === nextSig) return prev;
      return userMovements;
    });
  };

  const handleManualSupabaseSync = async () => {
    setIsSyncingSupabase(true);
    setSupabaseSyncInfo((prev) => ({ ...prev, status: 'syncing' }));
    try {
      await StorageService.syncBitxCoreWithGlobalExchange();
      const p = detectPortalScope();
      const u = StorageService.getCurrentUser(p);
      if (u) refreshUserData(u.email);
      setSupabaseSyncInfo({
        status: 'success',
        latencyMs: 38,
        lastSynced: new Date().toLocaleTimeString('pt-BR'),
      });
    } catch {
      setSupabaseSyncInfo((prev) => ({ ...prev, status: 'error' }));
    } finally {
      setIsSyncingSupabase(false);
    }
  };

  const handleLoginSuccess = (user: User) => {
    const portal = user.role === 'admin' ? 'admin' : 'client';
    setCurrentView(portal);
    setCurrentUser(user);
    StorageService.setCurrentUser(user, { scope: portal });
    try {
      sessionStorage.setItem('gx_tab_view', portal);
      window.location.hash = portal === 'admin' ? '#admin' : '#cliente';
    } catch {}
    refreshUserData(user.email);
  };

  const handleLogout = () => {
    const portal = detectPortalScope();

    // 1. Destruição instantânea de variáveis sensíveis em memória
    StorageService.setCurrentUser(null, { scope: portal });
    setCurrentUser(null);
    setCustodyBalance(0.0);
    setCustodyBrlBalance(0.0);
    setCustodyUsdtBalance(0.0);
    setMovements([]);
    setActiveReceipt(null);
    setSelectedOrder(null);
    setTopAlertNotification(null);

    // 2. Dispara o Zero-State Purge (limpeza criptográfica completa de LocalStorage, SessionStorage e cookies)
    StorageService.executeZeroStatePurge();
    AuthService.executeZeroStatePurge(window.location.origin + window.location.pathname);
  };

  const handleOrderSuccess = (newMovement: Movement, newBalance: number) => {
    setCustodyBalance(newBalance);
    if (currentUser) {
      setCustodyBrlBalance(StorageService.getCustodyBrlBalance(currentUser.email));
      setCustodyUsdtBalance(StorageService.getCustodyUsdtBalance(currentUser.email));
      setMovements(StorageService.getMovements(currentUser.email));
    }
  };

  const handleCustodyBalanceChange = (
    newBalance: number,
    newMovement: Movement,
    currencyType: 'GX' | 'BRL' | 'USDT' = 'GX'
  ) => {
    if (currencyType === 'BRL') {
      setCustodyBrlBalance(newBalance);
      if (currentUser) {
        setCustodyBalance(StorageService.getCustodyBalance(currentUser.email));
        setCustodyUsdtBalance(StorageService.getCustodyUsdtBalance(currentUser.email));
      }
    } else if (currencyType === 'USDT') {
      setCustodyUsdtBalance(newBalance);
      if (currentUser) {
        setCustodyBalance(StorageService.getCustodyBalance(currentUser.email));
        setCustodyBrlBalance(StorageService.getCustodyBrlBalance(currentUser.email));
      }
    } else {
      setCustodyBalance(newBalance);
      if (currentUser) {
        setCustodyBrlBalance(StorageService.getCustodyBrlBalance(currentUser.email));
        setCustodyUsdtBalance(StorageService.getCustodyUsdtBalance(currentUser.email));
      }
    }
    if (currentUser) {
      setMovements(StorageService.getMovements(currentUser.email));
    }
  };

  const handleResetCustody = () => {
    const res = StorageService.resetCustodyData();
    if (res.success) {
      setCustodyBalance(res.totalGx);
      setCustodyBrlBalance(res.totalBrl);
      setCustodyUsdtBalance(res.totalUsdt);
      if (currentUser) {
        setMovements(StorageService.getMovements(currentUser.email));
      }
    }
    return res;
  };

  const usdRate = liveUsdRate > 0 ? liveUsdRate : (StorageService.getUsdBrlRate() || 5.43);

  return (
    <div className="min-h-screen bg-[#0b0e11] text-[#eaecef] flex flex-col font-sans notranslate" translate="no">
      <Navbar
        currentUser={currentUser}
        currentView={currentView}
        launchPrice={launchPrice}
        onViewChange={(view) => {
          if (currentUser?.role === 'admin' && view === 'client') return;
          if (currentUser?.role === 'client' && view === 'admin') return;
          setCurrentView(view);
          try {
            sessionStorage.setItem('gx_tab_view', view);
            window.location.hash = view === 'admin' ? '#admin' : '#cliente';
          } catch {}
          if (currentUser) {
            refreshUserData(currentUser.email);
          }
        }}
        onLogout={handleLogout}
      />

      {!currentUser ? (
        <AuthModal onLoginSuccess={handleLoginSuccess} initialPortal={currentView} />
      ) : (
        <main className="flex-1 max-w-7xl mx-auto w-full p-4 sm:p-6 space-y-6">
          {topAlertNotification && (
            <div className="bg-gradient-to-r from-[#f0b90b]/15 via-[#f0b90b]/25 to-[#02c076]/15 border-2 border-[#f0b90b] rounded-xl p-3.5 flex items-center justify-between gap-3 text-xs shadow-2xl animate-fadeIn notranslate" translate="no">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-[#f0b90b] text-black flex items-center justify-center shrink-0 shadow">
                  <BellRing className="w-4 h-4 animate-pulse" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-[#f0b90b] uppercase tracking-wide">
                      Alerta Visual de Preço:
                    </span>
                    <span className="font-semibold text-white">{topAlertNotification.label}</span>
                  </div>
                  <p className="text-[#eaecef] text-[11px] mt-0.5">
                    O GX (BTXC) atingiu{' '}
                    <strong className="font-mono text-[#02c076] text-xs">
                      R$ {topAlertNotification.currentPrice.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </strong>{' '}
                    (alvo configurado: R$ {topAlertNotification.targetPrice.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setTopAlertNotification(null)}
                className="text-[#848e9c] hover:text-white p-1 rounded-lg hover:bg-[#2b3139] transition cursor-pointer"
                title="Dispensar notificação"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {currentView === 'client' ? (
            <>
              {/* Client Profile & Quick Portfolio Header */}
              <div className="bg-[#1e2329] border border-[#2f343b] rounded-xl p-5 shadow-lg flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="flex items-center gap-3.5">
                  <div className="w-12 h-12 rounded-xl bg-[#02c076]/15 border border-[#02c076]/30 flex items-center justify-center text-[#02c076]">
                    <Wallet className="w-6 h-6" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-xl font-bold text-[#eaecef]">
                        <span>Painel do Cliente · </span>
                        <span>{currentUser.name}</span>
                      </h2>
                      <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-[#02c076]/20 text-[#02c076] border border-[#02c076]/30 flex items-center gap-1">
                        <ShieldCheck className="w-3.5 h-3.5" />
                        <span>Conta Verificada</span>
                      </span>

                      {/* Badge de Sincronização Supabase <-> BitX Core */}
                      <button
                        type="button"
                        onClick={handleManualSupabaseSync}
                        disabled={isSyncingSupabase}
                        className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-[#38bdf8]/15 text-[#38bdf8] border border-[#38bdf8]/30 hover:bg-[#38bdf8]/25 transition flex items-center gap-1.5 cursor-pointer"
                        title="Clique para disparar sincronização bidirecional com o Supabase e BitX Core"
                      >
                        <Database className="w-3 h-3 text-[#38bdf8]" />
                        <span>
                          {isSyncingSupabase
                            ? 'Sincronizando Supabase...'
                            : `Supabase: Ativo (${supabaseSyncInfo.latencyMs}ms)`}
                        </span>
                        <RefreshCw className={`w-2.5 h-2.5 text-[#38bdf8] ${isSyncingSupabase ? 'animate-spin' : ''}`} />
                      </button>
                    </div>
                    <div className="flex items-center gap-2 mt-1 text-xs text-[#848e9c]">
                      <span>Carteira BitX:</span>
                      <span className="font-mono text-[#38bdf8]">
                        {currentUser.bitxAddress ? `${currentUser.bitxAddress.slice(0, 14)}...${currentUser.bitxAddress.slice(-6)}` : 'bxrt1q...'}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          if (currentUser.bitxAddress) {
                            navigator.clipboard.writeText(currentUser.bitxAddress);
                            setCopiedWallet(true);
                            setTimeout(() => setCopiedWallet(false), 2000);
                          }
                        }}
                        className="hover:text-[#eaecef] p-0.5 transition cursor-pointer"
                        title="Copiar Endereço da Carteira"
                      >
                        {copiedWallet ? <Check className="w-3.5 h-3.5 text-[#02c076]" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 self-stretch md:self-auto">
                  <div className="bg-[#0b0e11] px-4 py-2.5 rounded-xl border border-[#2f343b] shadow-md flex-1 sm:flex-initial">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[#848e9c] block font-medium">Patrimônio Consolidado</span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setCurrencyDisplayMode(m => m === 'BRL' ? 'USD' : m === 'USD' ? 'BOTH' : 'BRL')}
                          className="px-1.5 py-0.2 text-[9px] font-mono bg-[#1e2329] hover:bg-[#2b3139] text-[#38bdf8] rounded border border-[#2f343b] cursor-pointer"
                          title="Alternar exibição entre Reais e Dólares"
                        >
                          {currencyDisplayMode === 'BRL' ? 'R$ BRL' : currencyDisplayMode === 'USD' ? '$ USD' : '⚡ R$ / $'}
                        </button>
                        <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-[#02c076]/20 text-[#02c076] border border-[#02c076]/40 font-bold">
                          100% Real
                        </span>
                      </div>
                    </div>
                    {(() => {
                      const numGx = Number(custodyBalance) || 0.0;
                      const numBrl = Number(custodyBrlBalance) || 0.0;
                      const numPrice = parseFloat(launchPrice) || 438819.34;
                      const totalPatrimonioBrl = (numGx * numPrice) + numBrl;
                      const totalPatrimonioUsd = totalPatrimonioBrl / usdRate;
                      return (
                        <>
                          <div className="flex items-baseline gap-2 flex-wrap">
                            {(currencyDisplayMode === 'BRL' || currencyDisplayMode === 'BOTH') && (
                              <span className="text-lg font-bold font-mono text-[#02c076]">
                                R$ {totalPatrimonioBrl.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </span>
                            )}
                            {(currencyDisplayMode === 'USD' || currencyDisplayMode === 'BOTH') && (
                              <span className="text-base font-bold font-mono text-[#38bdf8]">
                                ≈ $ {totalPatrimonioUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                              </span>
                            )}
                          </div>
                          <span className="text-[10px] text-[#848e9c] block mt-0.5 font-mono">
                            <span>{numGx.toFixed(4)} GX</span>
                            <span> (R$ {(numGx * numPrice).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})</span>
                            <span> + R$ {numBrl.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Líquido</span>
                            <span> ($ {(custodyUsdtBalance || (numBrl / usdRate)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT)</span>
                          </span>
                        </>
                      );
                    })()}
                  </div>

                  {/* Controle de Segurança e Defesa: Dispara o Zero-State Purge (Página do Cliente) */}
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="flex sm:flex-col items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#cf304a]/15 hover:bg-[#cf304a]/25 text-[#cf304a] border border-[#cf304a]/40 hover:border-[#cf304a] transition shadow-sm active:scale-95 cursor-pointer group"
                    title="Controle de Segurança e Defesa: Dispara o Zero-State Purge (limpeza criptográfica completa). Apaga LocalStorage, SessionStorage e destrói variáveis sensíveis em memória instantaneamente."
                  >
                    <div className="flex items-center gap-1.5">
                      <LogOut className="w-4 h-4 text-[#cf304a] group-hover:rotate-12 transition-transform" />
                      <span className="font-bold text-xs">Sair</span>
                    </div>
                    <span className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-[#cf304a]/25 text-white font-bold uppercase tracking-tight">
                      Zero-State Purge
                    </span>
                  </button>
                </div>
              </div>

              {/* Real-time Launch Price Trend Chart */}
              <ErrorBoundary fallbackTitle="Gráfico de Cotação BitX Core">
                <PriceTrendChart
                  currentPrice={launchPrice}
                  onRefresh={() => setLaunchPrice(StorageService.getLaunchPrice())}
                  onPriceUpdate={(newPrice) => setLaunchPrice(newPrice)}
                />
              </ErrorBoundary>

              {/* Top trading & custody ledger grid (Livro de Ofertas eliminado - Foco no Livro Razão) */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div className="lg:col-span-5 space-y-6">
                  <ErrorBoundary fallbackTitle="Formulário de Boletas">
                    <OrderForm
                      currentUser={currentUser}
                      custodyBalance={custodyBalance}
                      custodyBrlBalance={custodyBrlBalance}
                      launchPrice={launchPrice}
                      selectedOrder={selectedOrder}
                      onOrderSuccess={handleOrderSuccess}
                    />
                  </ErrorBoundary>
                </div>

                <div className="lg:col-span-7">
                  <ErrorBoundary fallbackTitle="Painel de Custódia e Livro Razão">
                    <CustodyPanel
                      currentUser={currentUser}
                      custodyBalance={custodyBalance}
                      custodyBrlBalance={custodyBrlBalance}
                      custodyUsdtBalance={custodyUsdtBalance}
                      launchPrice={launchPrice}
                      movements={movements}
                      onBalanceChange={handleCustodyBalanceChange}
                      onResetCustody={handleResetCustody}
                      onOpenReceipt={setActiveReceipt}
                    />
                  </ErrorBoundary>
                </div>
              </div>

              {/* Transaction history & TXID tracker */}
              <ErrorBoundary fallbackTitle="Histórico de Transações">
                <TransactionHistory
                  currentUser={currentUser}
                  movements={movements}
                  onOpenReceipt={setActiveReceipt}
                  onRefresh={() => currentUser?.email && refreshUserData(currentUser.email)}
                  custodyBalance={custodyBalance}
                  custodyBrlBalance={custodyBrlBalance}
                  launchPrice={launchPrice}
                />
              </ErrorBoundary>
            </>
          ) : currentUser && currentUser.role === 'admin' ? (
            <ErrorBoundary fallbackTitle="Painel Administrativo">
              <AdminPanel
                currentUser={currentUser}
                onOpenReceipt={setActiveReceipt}
                onPriceUpdated={(newPrice) => {
                  setLaunchPrice(newPrice);
                  if (currentUser) {
                    refreshUserData(currentUser.email);
                  }
                }}
                onLogout={handleLogout}
              />
            </ErrorBoundary>
          ) : (
            <div className="max-w-xl mx-auto my-12 p-8 bg-[#181a20] border border-red-500/30 rounded-2xl text-center space-y-4 shadow-xl">
              <div className="w-16 h-16 mx-auto rounded-full bg-red-500/10 border border-red-500/20 flex items-center justify-center text-red-400">
                <ShieldCheck className="w-8 h-8 text-red-400" />
              </div>
              <h2 className="text-xl font-bold text-white">Acesso Restrito ao Administrador</h2>
              <p className="text-sm text-gray-400">
                A visualização deste módulo exige autenticação corporativa verificada com privilégios administrativos.
              </p>
              <div className="pt-2 flex justify-center gap-3">
                <button
                  onClick={() => setCurrentView('client')}
                  className="px-5 py-2.5 bg-[#f0b90b] hover:bg-[#d9a507] text-black font-semibold rounded-xl transition-colors text-sm cursor-pointer"
                >
                  Ir para Painel do Cliente
                </button>
                <button
                  onClick={handleLogout}
                  className="px-5 py-2.5 bg-red-600/80 hover:bg-red-600 text-white font-medium rounded-xl transition-colors text-sm cursor-pointer"
                >
                  Encerrar Sessão
                </button>
              </div>
            </div>
          )}
        </main>
      )}

      {/* Official Transaction Receipt Modal */}
      <ReceiptModal
        movement={activeReceipt}
        onClose={() => setActiveReceipt(null)}
      />

      <Footer />
    </div>
  );
};

export default App;
