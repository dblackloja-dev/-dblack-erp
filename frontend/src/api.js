// ═══════════════════════════════════════════════════
// ═══  D'Black ERP — API Client com Fila Offline  ═══
// ═══════════════════════════════════════════════════
const BASE = '/api';

// ─── Token JWT ───
const getToken = () => localStorage.getItem('dblack_token');
const setToken = (t) => {
  try {
    localStorage.setItem('dblack_token', t);
  } catch (e) {
    // Se localStorage estourou, limpa dados antigos e tenta de novo
    console.warn('[STORAGE] Quota excedida ao salvar token — limpando dados antigos...');
    ['dblack_sales','dblack_exchanges','dblack_payrolls','dblack_investments','dblack_withdrawals','dblack_advances'].forEach(k => {
      try { localStorage.removeItem(k); } catch {}
    });
    try { localStorage.setItem('dblack_token', t); } catch {}
  }
};
const clearToken = () => localStorage.removeItem('dblack_token');

// ═══════════════════════════════════════════════════
// ═══  FILA OFFLINE — guarda ações para sincronizar
// ═══════════════════════════════════════════════════
const QUEUE_KEY = 'dblack_offline_queue';

function getQueue() {
  try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); }
  catch { return []; }
}

function saveQueue(queue) {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch (e) {
    // Se estourou o localStorage, limpa dados antigos e tenta de novo
    console.warn('[QUEUE] Quota excedida — limpando dados antigos...');
    ['dblack_sales','dblack_exchanges','dblack_payrolls','dblack_investments','dblack_catalog'].forEach(k => {
      try { localStorage.removeItem(k); } catch {}
    });
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(queue)); } catch {}
  }
  // Dispara evento para o App.jsx atualizar o contador
  window.dispatchEvent(new CustomEvent('offlineQueueChange', { detail: { count: queue.length } }));
}

function addToQueue(path, options) {
  const queue = getQueue();
  queue.push({
    id: Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    path,
    method: options.method || 'GET',
    body: options.body || null,
    createdAt: new Date().toISOString(),
  });
  saveQueue(queue);
  console.log('[OFFLINE] Ação enfileirada:', options.method, path, '| Fila:', queue.length);
}

function removeFromQueue(id) {
  const queue = getQueue().filter(q => q.id !== id);
  saveQueue(queue);
}

// Sincroniza a fila quando volta a internet
let syncing = false;
let syncStartedAt = 0;
async function syncQueue() {
  // Se já está sincronizando, verifica se travou (mais de 2 min = reset)
  if (syncing) {
    if (Date.now() - syncStartedAt > 120000) {
      console.warn('[SYNC] Flag de sincronização travada — resetando');
      syncing = false;
    } else {
      return;
    }
  }
  let queue = getQueue();
  if (queue.length === 0) return;

  // Auto-limpeza: descarta itens presos há mais de 14 dias (velhos demais para reprocessar
  // com segurança — vendas recentes têm reenvio próprio pelo loadAllData)
  const ageCutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
  const stale = queue.filter(q => q.createdAt && new Date(q.createdAt).getTime() < ageCutoff);
  if (stale.length > 0) {
    stale.forEach(q => console.warn('[SYNC] Item com mais de 14 dias descartado:', q.method, q.path, 'criado em', q.createdAt, '| body:', JSON.stringify(q.body || {}).slice(0, 300)));
    queue = queue.filter(q => !stale.includes(q));
    saveQueue(queue);
    if (queue.length === 0) return;
  }

  syncing = true;
  syncStartedAt = Date.now();
  console.log('[SYNC] Iniciando sincronização de', queue.length, 'ações offline...');
  queue.forEach(q => console.log('[SYNC] Pendente:', q.method, q.path, '| criado:', q.createdAt, '| tentativas:', q._retries || 0));

  let successCount = 0;
  let authFailed = false;
  for (const item of queue) {
    try {
      const token = getToken();
      if (!token) {
        console.warn('[SYNC] Sem token — aguardando login para sincronizar');
        authFailed = true;
        break;
      }

      const syncController = new AbortController();
      const syncTimeout = setTimeout(() => syncController.abort(), 20000);
      const res = await fetch(`${BASE}${item.path}`, {
        method: item.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: item.body ? JSON.stringify(item.body) : undefined,
        signal: syncController.signal,
      });
      clearTimeout(syncTimeout);

      if (res.ok || res.status === 409) {
        // 409 = conflito (já existe), considera como sucesso
        removeFromQueue(item.id);
        successCount++;
      } else if (res.status === 401) {
        // Token expirado — não para tudo, tenta renovar na próxima rodada
        console.warn('[SYNC] Token expirado — tentando novamente em 30s');
        authFailed = true;
        break;
      } else if (res.status >= 400 && res.status < 500) {
        // Erro do cliente (400, 403, 404, 422...) — erro permanente, remove da fila
        const errBody = await res.json().catch(() => ({}));
        console.warn('[SYNC] Erro permanente', res.status, 'em', item.path, ':', errBody.error || 'erro desconhecido', '— removendo da fila');
        removeFromQueue(item.id);
        successCount++;
      } else {
        // Erro do servidor (500+) — pode ser chave duplicada ou erro temporário
        const errBody = await res.json().catch(() => ({}));
        const errMsg = (errBody.error || '').toLowerCase();
        // Se for erro de duplicata, remove da fila (a venda já existe no banco)
        if (errMsg.includes('duplicate') || errMsg.includes('unique') || errMsg.includes('already') || errMsg.includes('violates')) {
          console.warn('[SYNC] Item duplicado em', item.path, '— removendo da fila');
          removeFromQueue(item.id);
          successCount++;
        } else {
          // Incrementa tentativas — após 5 falhas, remove
          item._retries = (item._retries || 0) + 1;
          if (item._retries >= 5) {
            console.warn('[SYNC] Item falhou 5 vezes em', item.path, '— removendo da fila:', errMsg);
            removeFromQueue(item.id);
          } else {
            console.warn('[SYNC] Erro', res.status, 'em', item.path, '(tentativa', item._retries + '/5) — mantendo na fila');
            // Atualiza o contador de retries no localStorage
            const q = getQueue();
            const idx = q.findIndex(qi => qi.id === item.id);
            if (idx >= 0) { q[idx]._retries = item._retries; localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); }
          }
        }
      }
    } catch (e) {
      // Timeout com internet ligada: conta a tentativa e PULA para o próximo item.
      // Antes o timeout quebrava o loop — um item permanentemente lento no início
      // da fila travava a sincronização inteira para sempre.
      if (e.name === 'AbortError' && navigator.onLine) {
        item._retries = (item._retries || 0) + 1;
        if (item._retries >= 5) {
          console.warn('[SYNC] Item estourou timeout 5 vezes em', item.path, '— removendo da fila');
          removeFromQueue(item.id);
        } else {
          console.warn('[SYNC] Timeout em', item.path, '(tentativa', item._retries + '/5) — pulando para o próximo');
          const q = getQueue();
          const idx = q.findIndex(qi => qi.id === item.id);
          if (idx >= 0) { q[idx]._retries = item._retries; localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); }
        }
        continue;
      }
      // Sem internet de verdade — para de tentar
      console.log('[SYNC] Erro de rede, tentando depois:', e.name);
      break;
    }
  }

  syncing = false;
  const remaining = getQueue().length;
  console.log(`[SYNC] Concluído: ${successCount} enviados, ${remaining} pendentes`);

  // Dispara evento de sync completo
  window.dispatchEvent(new CustomEvent('offlineSyncDone', { detail: { sent: successCount, remaining } }));

  // Se falhou por auth e ainda tem itens, tenta de novo em 30s (o usuário pode re-logar)
  if (authFailed && remaining > 0) {
    setTimeout(syncQueue, 30000);
  }
}

// Tenta sincronizar quando volta a internet
// Também roda retry periódico enquanto houver itens na fila
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    console.log('[ONLINE] Internet voltou! Sincronizando...');
    setTimeout(syncQueue, 1000);
  });

  // Sincroniza fila pendente imediatamente ao carregar a página
  if (navigator.onLine && getQueue().length > 0) {
    console.log('[SYNC] Sincronizando fila pendente ao carregar...');
    setTimeout(syncQueue, 500);
  }

  // Retry periódico: a cada 2 min verifica se tem itens na fila e tenta sincronizar
  setInterval(() => {
    if (navigator.onLine && getQueue().length > 0) {
      console.log('[SYNC] Retry periódico — tentando sincronizar fila pendente...');
      syncQueue();
    }
  }, 120000);
}

// ═══════════════════════════════════════════════════
// ═══  REQUEST — com fallback offline automático   ═══
// ═══════════════════════════════════════════════════
async function request(path, options = {}) {
  const token = getToken();
  const isWrite = options.method && options.method !== 'GET';

  // Timeout para evitar travamento: 15s para leituras, 30s para escritas
  const timeout = options.timeout || (isWrite ? 30000 : 15000);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetch(`${BASE}${path}`, {
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options.headers,
      },
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (res.status === 401) {
      // Não recarrega a página inteira — apenas limpa o token
      // O app vai detectar e mostrar a tela de login sem perder a aba atual
      clearToken();
      // Dispara evento para o app reagir sem reload
      window.dispatchEvent(new CustomEvent('authExpired'));
      return null;
    }
    if (!res.ok) {
      // Erro 500+ em escrita: enfileira para retry (erro do servidor, pode ser temporário)
      if (isWrite && res.status >= 500) {
        console.warn('[REQUEST] Erro', res.status, 'em', path, '— enfileirando para retry');
        addToQueue(path, options);
        return { _offline: true, _queued: true };
      }
      // Erros 4xx são erros reais (estoque insuficiente, dados inválidos) — NÃO enfileira
      const err = await res.json().catch(() => ({ error: 'Erro de rede' }));
      throw new Error(err.error || 'Erro na requisição');
    }
    return res.json();
  } catch (e) {
    clearTimeout(timeoutId);
    // Sem internet ou timeout: enfileira escritas para não perder dados
    if (isWrite && (!navigator.onLine || e.name === 'AbortError')) {
      addToQueue(path, options);
      return { _offline: true, _queued: true };
    }

    // Para leituras offline ou timeout, retorna null silenciosamente
    if (!navigator.onLine || e.name === 'AbortError') {
      console.log('[OFFLINE] Leitura ignorada:', path, e.name === 'AbortError' ? '(timeout)' : '(sem internet)');
      return null;
    }

    throw e;
  }
}

// ═══════════════════════════════════════════════════
// ═══  API METHODS                                ═══
// ═══════════════════════════════════════════════════
const api = {
  // Stores
  getStores: () => request('/stores'),

  // Auth
  login: async (login, password) => {
    const data = await request('/auth/login', { method: 'POST', body: { login, password } });
    if (data?.token) {
      setToken(data.token);
      // Salva dados do usuário para login offline
      localStorage.setItem('dblack_user', JSON.stringify(data.user || data));
    }
    return data;
  },
  me: async () => {
    const token = getToken();
    if (!token) return null;
    try {
      const res = await fetch(`${BASE}/auth/me`, {
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
      });
      if (!res.ok) {
        // Se offline, retorna dados salvos do último login
        if (!navigator.onLine) {
          const saved = localStorage.getItem('dblack_user');
          if (saved) {
            console.log('[OFFLINE] Usando sessão salva');
            return JSON.parse(saved);
          }
        }
        clearToken();
        return null;
      }
      const user = await res.json();
      // Atualiza dados salvos
      localStorage.setItem('dblack_user', JSON.stringify(user));
      return user;
    } catch (e) {
      // Sem internet: retorna sessão salva
      if (!navigator.onLine || e.name === 'TypeError') {
        const saved = localStorage.getItem('dblack_user');
        if (saved) {
          console.log('[OFFLINE] Usando sessão salva');
          return JSON.parse(saved);
        }
      }
      clearToken();
      return null;
    }
  },
  logout: () => { clearToken(); localStorage.removeItem('dblack_user'); },

  // Settings (configurações gerais — ex.: limite de desconto)
  getSettings: () => request('/settings'),
  saveSetting: (key, value) => request(`/settings/${key}`, { method: 'PUT', body: { value } }),
  // Verifica senha de gerente/gestor/admin (liberação de desconto, cancelamento etc.)
  // Fetch direto (sem fila offline — não faz sentido enfileirar uma verificação de senha)
  verifyManager: async (password) => {
    const res = await fetch(`${BASE}/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (!res.ok) throw new Error('Erro ao verificar senha');
    return res.json();
  },

  // Liberação remota de desconto (caixa pede, admin aprova de outro computador).
  // Fetch direto sem fila offline — pedido/decisão atrasados não fazem sentido.
  _directFetch: async (path, options = {}) => {
    const res = await fetch(`${BASE}${path}`, {
      method: options.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Erro na requisição');
    return data;
  },
  requestDiscountAuth(data) { return this._directFetch('/discount-auth', { method: 'POST', body: data }); },
  getDiscountAuth(id) { return this._directFetch(`/discount-auth/${id}`); },
  getPendingDiscountAuths() { return this._directFetch('/discount-auth/pending'); },
  decideDiscountAuth(id, approved) { return this._directFetch(`/discount-auth/${id}/decide`, { method: 'POST', body: { approved } }); },
  cancelDiscountAuth(id) { return this._directFetch(`/discount-auth/${id}/cancel`, { method: 'POST' }); },

  // 🎙️ Escuta do Caixa — fetch direto, sem fila offline (áudio só serve fresco)
  sendEscutaChunk(data) { return this._directFetch('/escuta/chunks', { method: 'POST', body: data }); },
  getEscutaFlags() { return this._directFetch('/escuta/flags'); },
  getEscutaStatus() { return this._directFetch('/escuta/status'); },
  reviewEscutaFlag(id) { return this._directFetch(`/escuta/chunks/${encodeURIComponent(id)}/review`, { method: 'POST' }); },
  async fetchEscutaAudio(id) {
    const res = await fetch(`${BASE}/escuta/chunks/${encodeURIComponent(id)}/audio`,
      { headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {} });
    if (!res.ok) throw new Error('Áudio não disponível (apagado ou ainda processando)');
    return URL.createObjectURL(await res.blob());
  },

  // 🎁 Vale Presente — fetch direto, sem fila offline (código e saldo vêm do servidor)
  sellGiftCard(data) { return this._directFetch('/gift-cards', { method: 'POST', body: data }); },
  checkGiftCard(code) { return this._directFetch(`/gift-cards/${encodeURIComponent(code)}`); },
  listGiftCards() { return this._directFetch('/gift-cards'); },

  // Peças no site (checkout): pendências de conferência física por loja (foto obrigatória)
  getSiteLinks() { return this._directFetch('/site-links'); },
  confirmSiteConf(data) { return this._directFetch('/site-confs', { method: 'POST', body: data }); },

  // Sorteio Número da Sorte — reserva/consulta são fetch direto (o cupom imprime na hora,
  // não dá pra esperar a fila offline)
  raffleReserve(data) { return this._directFetch('/raffle/reserve', { method: 'POST', body: data }); },
  raffleBySale(saleId) { return this._directFetch(`/raffle/by-sale/${saleId}`); },
  raffleEntries() { return this._directFetch('/raffle/entries'); },
  raffleDraw() { return this._directFetch('/raffle/draw', { method: 'POST', body: {} }); },

  // Users
  getUsers: () => request('/users'),
  createUser: (data) => request('/users', { method: 'POST', body: data }),
  updateUser: (id, data) => request(`/users/${id}`, { method: 'PUT', body: data }),
  deleteUser: (id) => request(`/users/${id}`, { method: 'DELETE' }),

  // Products
  getProducts: () => request('/products'),
  getProductPhotos: (ids) => ids?.length ? request(`/products/photos?ids=${ids.join(',')}`): Promise.resolve({}),
  getProductPhoto: (id) => request(`/products/${id}/photo`),
  createProduct: (data) => request('/products', { method: 'POST', body: data }),
  updateProduct: (id, data) => request(`/products/${id}`, { method: 'PUT', body: data }),
  renameProductCategory: (from, to) => request('/products/rename-category', { method: 'POST', body: { from, to } }),
  deleteProduct: (id) => request(`/products/${id}`, { method: 'DELETE' }),
  uploadPhoto: async (id, file) => {
    if (!navigator.onLine) {
      console.warn('[OFFLINE] Upload de foto não disponível offline');
      return { error: 'Upload não disponível offline' };
    }
    const form = new FormData();
    form.append('photo', file);
    const token = getToken();
    const res = await fetch(`${BASE}/products/${id}/photo`, {
      method: 'POST',
      body: form,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return res.json();
  },

  // Categories
  getCategories: () => request('/categories'),
  createCategory: (name) => request('/categories', { method: 'POST', body: { name } }),
  deleteCategory: (name) => request(`/categories/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  // Stock
  getStock: () => request('/stock'),
  getStoreStock: (stockId) => request(`/stock/${stockId}`),
  adjustStock: (stockId, productId, data) => request(`/stock/${stockId}/${productId}`, { method: 'PUT', body: data }),
  transferStock: (data) => request('/stock/transfer', { method: 'POST', body: data }),
  getMovements: (stockId) => request(`/stock/movements/${stockId}`),
  // Cupom de transferência (2ª via): salva/busca o payload completo do cupom no servidor
  saveTransfer: (data) => request('/transfers', { method: 'POST', body: data }),
  getTransfers: (stockId) => request(`/transfers?stockId=${stockId}`),

  // Sales
  getSales: (storeId, days) => {
    const params = [];
    if (storeId) params.push(`store_id=${storeId}`);
    if (days) params.push(`days=${days}`);
    return request(`/sales${params.length ? '?' + params.join('&') : ''}`);
  },
  getSalesStats: () => request('/sales/stats'),
  createSale: (data) => request('/sales', { method: 'POST', body: data }),
  updateSale: (id, data) => request(`/sales/${id}`, { method: 'PUT', body: data }),
  getEmployeePurchases: (month) => request(`/sales/employee-purchases?month=${month}`),
  getEmployeePurchaseDetails: (empId, month) => request(`/sales/employee-purchases/${empId}?month=${month}`),

  // Customers
  getCustomers: () => request('/customers'),
  createCustomer: (data) => request('/customers', { method: 'POST', body: data }),
  updateCustomer: (id, data) => request(`/customers/${id}`, { method: 'PUT', body: data }),

  // Cliente Black (fidelidade níveis + cashback)
  quoteSale: (data) => request('/sales/quote', { method: 'POST', body: data }),
  loyaltyEnroll: (data) => request('/loyalty/enroll', { method: 'POST', body: data }),
  loyaltyLookup: (q) => request(`/loyalty/lookup?q=${encodeURIComponent(q)}`),
  loyaltyCustomer: (id) => request(`/loyalty/customers/${id}`),
  loyaltyConfig: () => request('/loyalty/config'),
  loyaltyConfigSave: (data) => request('/loyalty/config', { method: 'PUT', body: data }),
  loyaltyDashboard: () => request('/loyalty/dashboard'),
  loyaltyRecalc: () => request('/loyalty/recalc', { method: 'POST' }),

  // Expenses
  getExpenses: (storeId) => request(`/expenses${storeId ? `?store_id=${storeId}` : ''}`),
  createExpense: (data) => request('/expenses', { method: 'POST', body: data }),
  updateExpense: (id, data) => request(`/expenses/${id}`, { method: 'PUT', body: data }),
  deleteExpense: (id) => request(`/expenses/${id}`, { method: 'DELETE' }),

  // Expense Categories
  getExpenseCategories: () => request('/expense-categories'),
  createExpenseCategory: (name) => request('/expense-categories', { method: 'POST', body: { name } }),
  deleteExpenseCategory: (name) => request(`/expense-categories/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  // Cash
  getCash: (storeId, userId) => request(`/cash/${storeId}${userId ? `?user_id=${userId}` : ''}`),
  cashAction: (storeId, data) => {
    // Gera ID único no cliente para movimentos — evita duplicatas quando timeout + retry
    if (data.action === 'movement' && !data.mov_id) {
      data.mov_id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }
    return request(`/cash/${storeId}`, { method: 'POST', body: data });
  },
  // Resumo do fechamento calculado no servidor (fonte da verdade)
  getCashSummary: (storeId, userId, sessionId) => {
    const params = [];
    if (userId) params.push(`user_id=${userId}`);
    if (sessionId) params.push(`session_id=${sessionId}`);
    return request(`/cash/${storeId}/summary${params.length ? '?' + params.join('&') : ''}`);
  },

  // ─── Gestão de sessões de caixa (admin) ───
  getCashSessions: (storeId, date) => {
    const params = [];
    if (storeId) params.push(`store_id=${storeId}`);
    if (date) params.push(`date=${date}`);
    return request(`/cash-sessions${params.length ? '?' + params.join('&') : ''}`);
  },
  getCashSession: (id) => request(`/cash-sessions/${id}`),
  reopenCashSession: (id) => request(`/cash-sessions/${id}/reopen`, { method: 'POST', body: {} }),
  updateCashSession: (id, data) => request(`/cash-sessions/${id}`, { method: 'PUT', body: data }),
  addCashSessionMovement: (id, data) => request(`/cash-sessions/${id}/movements`, { method: 'POST', body: data }),
  deleteCashMovement: (id) => request(`/cash-movements/${id}`, { method: 'DELETE' }),

  // Employees
  getEmployees: () => request('/employees'),
  createEmployee: (data) => request('/employees', { method: 'POST', body: data }),
  updateEmployee: (id, data) => request(`/employees/${id}`, { method: 'PUT', body: data }),
  deleteEmployee: (id) => request(`/employees/${id}`, { method: 'DELETE' }),

  // Payrolls
  getPayrolls: () => request('/payrolls'),
  createPayroll: (data) => request('/payrolls', { method: 'POST', body: data }),
  updatePayroll: (id, data) => request(`/payrolls/${id}`, { method: 'PUT', body: data }),
  deletePayroll: (id) => request(`/payrolls/${id}`, { method: 'DELETE' }),

  // Cash Withdrawals (Retiradas)
  getWithdrawals: (storeId) => request(`/withdrawals${storeId ? `?store_id=${storeId}` : ''}`),
  createWithdrawal: (data) => {
    if (!data.id) data.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    if (!data.mov_id) data.mov_id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    return request('/withdrawals', { method: 'POST', body: data });
  },
  deleteWithdrawal: (id) => request(`/withdrawals/${id}`, { method: 'DELETE' }),

  // Cash Advances (Vales)
  getAdvances: (storeId) => request(`/advances${storeId ? `?store_id=${storeId}` : ''}`),
  createAdvance: (data) => {
    if (!data.id) data.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    if (!data.mov_id) data.mov_id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    return request('/advances', { method: 'POST', body: data });
  },
  deleteAdvance: (id) => request(`/advances/${id}`, { method: 'DELETE' }),
  getAdvancesSummary: (month) => request(`/advances/summary?month=${month}`),

  // Sellers
  getSellers: () => request('/sellers'),
  updateSeller: (id, data) => request(`/sellers/${id}`, { method: 'PUT', body: data }),

  // Exchanges
  getExchanges: (storeId) => request(`/exchanges${storeId ? `?store_id=${storeId}` : ''}`),
  createExchange: (data) => request('/exchanges', { method: 'POST', body: data }),
  cancelExchange: (id, data) => request(`/exchanges/${id}/cancel`, { method: 'PUT', body: data }),

  // Promos
  getPromos: () => request('/promos'),
  createPromo: (data) => request('/promos', { method: 'POST', body: data }),
  updatePromo: (id, data) => request(`/promos/${id}`, { method: 'PUT', body: data }),

  // Investments
  getInvestments: () => request('/investments'),
  createInvestment: (data) => request('/investments', { method: 'POST', body: data }),

  // ─── BLACK IA — Agente de Suporte ───
  agentChat: (data) => request('/agent/chat', { method: 'POST', body: data }),
  agentConversations: () => request('/agent/conversations'),
  agentLogs: (convId) => request(`/agent/conversations/${convId}/logs`),
  agentAlerts: () => request('/agent/alerts'),

  // ─── UTILITÁRIOS OFFLINE ───
  getQueueCount: () => getQueue().length,
  getQueue: () => getQueue(),
  syncNow: () => syncQueue(),
  clearQueue: () => saveQueue([]),
  isOnline: () => navigator.onLine,
};

export default api;
