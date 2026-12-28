import React, { useState, useEffect, useRef, lazy, Suspense, useCallback, useMemo } from 'react';
import Sidebar from './components/Sidebar';
import { channelLogoForView } from './components/ChannelLogos';
import { LayoutDashboard, Package, ShoppingCart, Users, Settings as SettingsIcon, MapPin, LogIn, Lock, AlertCircle, Loader2, Menu, Ship, ShoppingBag, Zap, LogOut, BookOpen, FileText, DollarSign, Percent, Megaphone, Wallet, ChevronRight, MessageCircle, Star, RefreshCw, PackagePlus, Route, Tag, ScanLine, ScanBarcode, Lightbulb, Truck } from 'lucide-react';
import { isCompanyFinanceUser, COMPANY_FINANCE_VIEW } from './utils/companyFinanceAccess';
import { formatDateAr, formatDateTimeAr } from './utils/formatDate';
import {
  MARKETING_HUB_VIEW,
  MARKETING_TOP_PRODUCTS_VIEW,
  MARKETING_LEADS_VIEW,
  META_ADS_VIEW,
  GOOGLE_ADS_VIEW,
  isMarketingView,
  canAccessMarketingView,
} from './utils/marketingAccess';
import {
  MOCK_VISITS,
  MOCK_CUSTOMERS,
  MOCK_ATTRIBUTES,
  DAMIAN_TASKS_BANNER_EMAIL,
  DAMIAN_TASKS_BANNER_FROM_MS,
  DAMIAN_TASKS_BANNER_UNTIL_MS,
  ARIEL_TASKS_OWNER_EMAIL,
  FACUNDO_ML_PRICES_BANNER_EMAIL,
  FACUNDO_ML_PRICES_BANNER_FROM_MS,
  FACUNDO_ML_PRICES_BANNER_UNTIL_MS,
  FACUNDO_ML_PRICES_BANNER_DISMISS_KEY,
  ORDER_ASSEMBLER_ENABLED,
} from './constants';
import { Role, OrderStatus, User, Order, Product, Attribute, Customer, OrderItem, PriceList, Transporte, UserTask } from './types';
import { api } from './services/api';
import { setAuthToken } from './services/httpClient';
import { useNotification } from './context/NotificationContext';
import { getStoredOrdersListFilters } from './utils/ordersListFilters';

/** Si falla la carga del chunk (ej. 404 tras un nuevo deploy), recarga la página para cargar la versión nueva. */
function lazyWithReload<T extends React.ComponentType<any>>(
  factory: () => Promise<{ default: T }>
): React.LazyExoticComponent<T> {
  return lazy(() =>
    factory().catch((err: Error & { name?: string }) => {
      const isChunkError =
        err?.message?.includes('Failed to fetch dynamically imported module') ||
        err?.message?.includes('Importing a module script failed') ||
        err?.name === 'ChunkLoadError';
      if (isChunkError) {
        window.location.reload();
        return new Promise<{ default: T }>(() => {});
      }
      throw err;
    })
  );
}

const Dashboard = lazyWithReload(() => import('./components/Dashboard'));
const Inventory = lazyWithReload(() => import('./components/Inventory'));
const BulkLinkGroupPage = lazyWithReload(() => import('./components/BulkLinkGroupPage'));
const Catalogs = lazyWithReload(() => import('./components/Catalogs'));
const Orders = lazyWithReload(() => import('./components/Orders'));
const Visits = lazyWithReload(() => import('./components/Visits'));
const Settings = lazyWithReload(() => import('./components/Settings'));
const Billing = lazyWithReload(() => import('./components/Billing'));
const CreateOrderTemplate = lazyWithReload(() => import('./components/CreateOrderTemplate'));
const Customers = lazyWithReload(() => import('./components/Customers'));
const OrderAssembler = lazyWithReload(() => import('./components/OrderAssembler'));
const OrderPicking = lazyWithReload(() => import('./components/OrderPicking'));
const TiendaNubeOrders = lazyWithReload(() => import('./components/TiendaNubeOrders'));
const MercadoLibreOrders = lazyWithReload(() => import('./components/MercadoLibreOrders'));
const SameDayShipments = lazyWithReload(() => import('./components/SameDayShipments'));
const MercadoLibreLabelScan = lazyWithReload(() => import('./components/MercadoLibreLabelScan'));
const MercadoLibreProductAds = lazyWithReload(() => import('./components/MercadoLibreProductAds'));
const BulkInvoicing = lazyWithReload(() => import('./components/BulkInvoicing'));
const StockSync = lazyWithReload(() => import('./components/StockSync'));
const BrazilOrder = lazyWithReload(() => import('./components/BrazilOrder'));
const Despachos = lazyWithReload(() => import('./components/Despachos'));
const Repartos = lazyWithReload(() => import('./components/Repartos'));
const SellersCommissions = lazyWithReload(() => import('./components/SellersCommissions'));
const ChannelMargins = lazyWithReload(() => import('./components/ChannelMargins'));
const CompanyFinance = lazyWithReload(() => import('./components/CompanyFinance'));
const UserTaskManager = lazyWithReload(() => import('./components/UserTaskManager'));
const ArielIdeas = lazyWithReload(() => import('./components/ArielIdeas'));
const MarketingHub = lazyWithReload(() => import('./components/MarketingHub'));
const MarketingTopProducts = lazyWithReload(() => import('./components/MarketingTopProducts'));
const MetaAdsCampaigns = lazyWithReload(() => import('./components/MetaAdsCampaigns'));
const GoogleAdsCampaigns = lazyWithReload(() => import('./components/GoogleAdsCampaigns'));
const MarketingLeads = lazyWithReload(() => import('./components/MarketingLeads'));
const ShowroomPriceList = lazyWithReload(() => import('./components/ShowroomPriceList'));

const ViewFallback = () => (
  <div className="flex items-center justify-center py-24">
    <Loader2 size={32} className="text-blue-500 animate-spin" />
  </div>
);

const App: React.FC = () => {
  const { showToast } = useNotification();
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  
  // Login State
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState('');

  const [currentView, setCurrentView] = useState(() => {
    const hv = window.location.hash ? window.location.hash.slice(1) : '';
    const lv = localStorage.getItem('lupo_current_view');
    return hv || lv || 'dashboard';
  });

  const baseView = currentView.split('?')[0];

  useEffect(() => {
    const onHashChange = () => {
      const v = window.location.hash ? window.location.hash.slice(1) : '';
      if (v) setCurrentView(v);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  
  // Data State - Initialized empty for Products/Orders to fetch from DB
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  
  // Users from API when admin is logged in; empty otherwise
  const [users, setUsers] = useState<User[]>([]);
  const [attributes, setAttributes] = useState<Attribute[]>(MOCK_ATTRIBUTES);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [myCustomer, setMyCustomer] = useState<Customer | null>(null);
  
  const [priceLists, setPriceLists] = useState<PriceList[]>([]);
  const [transportes, setTransportes] = useState<Transporte[]>([]);
  const [editingOrder, setEditingOrder] = useState<Order | null>(null);
  const [duplicateSourceOrder, setDuplicateSourceOrder] = useState<Order | null>(null);
  const [activePickingOrder, setActivePickingOrder] = useState<Order | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem('lupo_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  /** Modal de aviso post-guardado: artículos cuyas unidades quedaron sin número de despacho. */
  const [despachoWarningsToShow, setDespachoWarningsToShow] = useState<string[] | null>(null);
  /** Filtro de archivados en pedidos: 'no' = ocultar archivados, 'yes' = ver todos, 'only' = solo archivados */
  const [orderArchivedFilter, setOrderArchivedFilter] = useState<'no' | 'yes' | 'only'>(
    () => getStoredOrdersListFilters().orderArchivedFilter
  );
  /** Lista de precios elegida al crear/editar pedido (null = precio base). Solo aplica para ADMIN/WAREHOUSE. */
  const [createOrderPriceListId, setCreateOrderPriceListId] = useState<string | null>(null);
  const [myUserTasks, setMyUserTasks] = useState<UserTask[]>([]);
  const [ideaCount, setIdeaCount] = useState<number | null>(null);
  const [facundoBannerNowMs, setFacundoBannerNowMs] = useState(() => Date.now());
  const [facundoBannerDismissed, setFacundoBannerDismissed] = useState(() => {
    try {
      return sessionStorage.getItem(FACUNDO_ML_PRICES_BANNER_DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    const email = currentUser?.email?.trim().toLowerCase();
    if (email !== FACUNDO_ML_PRICES_BANNER_EMAIL) return;
    setFacundoBannerNowMs(Date.now());
    if (Date.now() >= FACUNDO_ML_PRICES_BANNER_UNTIL_MS) return;
    const timers: number[] = [];
    const arm = (at: number) => {
      const delay = at - Date.now();
      if (delay <= 0 || delay > 2_147_483_647) return;
      timers.push(window.setTimeout(() => setFacundoBannerNowMs(Date.now()), delay));
    };
    arm(FACUNDO_ML_PRICES_BANNER_FROM_MS);
    arm(FACUNDO_ML_PRICES_BANNER_UNTIL_MS);
    return () => timers.forEach((id) => window.clearTimeout(id));
  }, [currentUser?.email]);
  useEffect(() => {
    try {
      localStorage.setItem('lupo_sidebar_collapsed', sidebarCollapsed ? '1' : '0');
    } catch {
      /* ignore */
    }
  }, [sidebarCollapsed]);

  const prevCreateOrderViewRef = useRef(false);
  const savingOrderRef = useRef(false);
  const saveOrderInFlightRef = useRef<Promise<void> | null>(null);
  const editingOrderIdRef = useRef<string | null>(null);
  const allowedByRole: Record<string, Role[]> = {
    dashboard: [Role.ADMIN, Role.SELLER, Role.CUSTOMER],
    inventory: [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO],
    stock_sync: [Role.ADMIN],
    brazil_order: [Role.ADMIN],
    link_group: [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO],
    orders: [Role.ADMIN, Role.SELLER, Role.WAREHOUSE, Role.CUSTOMER, Role.DEPOSITO],
    create_order: [Role.ADMIN, Role.SELLER, Role.CUSTOMER],
    bulk_invoicing: [Role.ADMIN],
    channel_margins: [Role.ADMIN],
    tiendanube_orders: [Role.ADMIN],
    mercadolibre_orders: [Role.ADMIN],
    // Con el Armador activo, el depósito escanea etiquetas ML desde su pestaña; si no, desde esta vista.
    mercadolibre_label_scan: ORDER_ASSEMBLER_ENABLED ? [Role.ADMIN] : [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO],
    mercadolibre_questions: [Role.ADMIN],
    mercadolibre_reviews: [Role.ADMIN],
    mercadolibre_product_ads: [Role.ADMIN, Role.MARKETING],
    marketing: [Role.ADMIN, Role.MARKETING],
    marketing_top_products: [Role.ADMIN, Role.MARKETING],
    meta_ads: [Role.ADMIN, Role.MARKETING],
    google_ads: [Role.ADMIN, Role.MARKETING],
    despachos: [Role.ADMIN],
    repartos: [Role.ADMIN],
    customers: [Role.ADMIN, Role.SELLER],
    sellers: [Role.ADMIN, Role.SELLER],
    visits: [Role.ADMIN, Role.SELLER],
    catalogs: [Role.ADMIN, Role.SELLER, Role.CUSTOMER],
    showroom_prices: [Role.ADMIN, Role.SELLER],
    showroom_orders: [Role.ADMIN, Role.SELLER],
    settings: [Role.ADMIN],
    facturacion: [Role.ADMIN],
    order_assembler: ORDER_ASSEMBLER_ENABLED ? [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO] : [],
    same_day_shipments: [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO],
    order_picking: [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO],
  };
  const defaultViewForRole = useCallback((role: Role): string => {
    if (role === Role.DEPOSITO || role === Role.WAREHOUSE) return 'inventory';
    if (role === Role.CUSTOMER) return 'orders';
    if (role === Role.MARKETING) return MARKETING_HUB_VIEW;
    return 'dashboard';
  }, []);
  const isViewAllowedForRole = useCallback((view: string, role: Role): boolean => {
    const base = String(view || '').split('?')[0];
    if (isMarketingView(base)) return canAccessMarketingView(base, role);
    return !!allowedByRole[base]?.includes(role);
  }, []);

  /** Finanzas empresa: por email; el resto de vistas por rol. */
  const isViewAccessible = useCallback(
    (view: string, user: User | null): boolean => {
      if (!user) return false;
      const base = String(view || '').split('?')[0];
      if (user.role === Role.WAREHOUSE || user.role === Role.DEPOSITO) {
        if (base === 'order_assembler') return ORDER_ASSEMBLER_ENABLED;
        if (base === 'mercadolibre_label_scan') return !ORDER_ASSEMBLER_ENABLED;
        return ['inventory', 'link_group', 'orders', 'order_picking', 'same_day_shipments'].includes(base);
      }
      if (base === COMPANY_FINANCE_VIEW) return isCompanyFinanceUser(user.email);
      if (base === 'ideas') {
        return !!user.email && user.email.trim().toLowerCase() === ARIEL_TASKS_OWNER_EMAIL;
      }
      return isViewAllowedForRole(base, user.role);
    },
    [isViewAllowedForRole]
  );

  const handleChangeView = useCallback((nextView: string) => {
    const nextBase = String(nextView || '').split('?')[0];
    if (nextBase === 'stock_history') {
      setCurrentView('stock_sync');
      return;
    }
    if (currentUser && !isViewAccessible(nextView, currentUser)) {
      setCurrentView(defaultViewForRole(currentUser.role));
      return;
    }
    if (nextBase === 'create_order' || nextBase === 'create_order_template') {
      // "Nuevo pedido" siempre inicia limpio; editar usa handleEditOrder; duplicar usa handleDuplicateOrder.
      setEditingOrder(null);
      setDuplicateSourceOrder(null);
      editingOrderIdRef.current = null;
      setCreateOrderPriceListId(null);
    }
    setCurrentView(nextView);
  }, [currentUser, defaultViewForRole, isViewAccessible]);

  // Comprobar sesión al cargar (evita flash de login al actualizar)
  useEffect(() => {
    const savedUser = localStorage.getItem('lupo_current_user');
    const savedToken = localStorage.getItem('lupo_api_token');
    if (savedToken) setAuthToken(savedToken);

    if (!savedToken) {
      setAuthChecked(true);
      return;
    }

    api.refreshUser()
      .then((res) => {
        if (res.user) {
          setCurrentUser(res.user);
          try {
            localStorage.setItem('lupo_current_user', JSON.stringify(res.user));
            if (res.token) localStorage.setItem('lupo_api_token', res.token);
            if (res.token) setAuthToken(res.token);
          } catch {}
        } else if (savedUser) {
          try {
            setCurrentUser(JSON.parse(savedUser) as User);
          } catch {}
        }
        setAuthChecked(true);
      })
      .catch(() => {
        try {
          if (savedUser) setCurrentUser(JSON.parse(savedUser) as User);
        } catch {}
        setAuthChecked(true);
      });
  }, []);

  // Restore view and load data when currentUser is set
  useEffect(() => {
    if (!currentUser) return;
    const savedViewRaw = localStorage.getItem('lupo_current_view');
    const savedBase = savedViewRaw?.split('?')[0];
    const savedView =
      savedBase === 'stock_history'
        ? 'stock_sync'
        : savedBase === 'order_picking'
          ? (ORDER_ASSEMBLER_ENABLED ? 'order_assembler' : 'orders')
          : savedBase === 'order_assembler' && !ORDER_ASSEMBLER_ENABLED
            ? 'orders'
            : savedViewRaw;
    if (savedView && currentUser) {
      const isSpecial = savedView === 'create_order';
      if (isSpecial || isViewAccessible(savedView, currentUser)) {
        setCurrentView(savedView);
      }
    }
    loadData();
  }, [currentUser, isViewAccessible]);

  useEffect(() => {
    if (!currentUser) return;
    if (baseView === 'stock_history') {
      setCurrentView('stock_sync');
      return;
    }
    if (!isViewAccessible(baseView, currentUser)) {
      setCurrentView(defaultViewForRole(currentUser.role));
    }
  }, [baseView, currentUser, defaultViewForRole, isViewAccessible]);

  useEffect(() => {
    if (!currentUser) {
      setMyUserTasks([]);
      return;
    }
    const loadTasks = () => {
      api.getMyUserTasks().then((rows) => setMyUserTasks(Array.isArray(rows) ? rows : [])).catch(() => setMyUserTasks([]));
    };
    loadTasks();
    const timer = setInterval(loadTasks, 60000);
    return () => clearInterval(timer);
  }, [currentUser?.id]);

  useEffect(() => {
    const email = currentUser?.email?.trim().toLowerCase();
    if (email !== ARIEL_TASKS_OWNER_EMAIL) {
      setIdeaCount(null);
      return;
    }
    let cancelled = false;
    api
      .getArielIdeas()
      .then((rows) => {
        if (!cancelled) setIdeaCount(Array.isArray(rows) ? rows.length : 0);
      })
      .catch(() => {
        if (!cancelled) setIdeaCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentUser?.email, baseView]);

  // Persist current view on changes
  useEffect(() => {
    try {
      localStorage.setItem('lupo_current_view', currentView);
      if (window.location.hash.slice(1) !== currentView) {
        window.location.hash = currentView;
      }
    } catch {}
  }, [currentView]);

  useEffect(() => {
    if (baseView === 'mercadolibre_marketing') setCurrentView(MARKETING_HUB_VIEW);
  }, [baseView]);

  useEffect(() => {
    if (baseView === 'create_order_template') setCurrentView('create_order');
  }, [baseView]);

  const loadData = async () => {
    setIsLoading(true);
    const orderParams = { includeArchived: orderArchivedFilter === 'yes', archivedOnly: orderArchivedFilter === 'only' };
    let customerPriceListId: string | null | undefined;

    const loadHeavyCatalog = () => {
      void (async () => {
        try {
          if (currentUser?.role === Role.CUSTOMER) {
            const [fetchedOrders, fetchedProducts] = await Promise.all([
              api.getOrders(orderParams),
              api.getProductsAll({ priceListId: customerPriceListId ?? undefined }),
            ]);
            setOrders(fetchedOrders);
            setProducts(fetchedProducts);
          } else if (currentUser) {
            const [fetchedProducts, fetchedOrders] = await Promise.all([
              api.getProductsAll({}),
              api.getOrders(orderParams),
            ]);
            setProducts(fetchedProducts);
            setOrders(fetchedOrders);
          }
        } catch (e) {
          console.error('Error cargando catálogo o pedidos', e);
          showToast('error', 'No se pudieron cargar todos los productos o pedidos. Probá recargar la página.');
        }
      })();
    };

    try {
      if (currentUser?.role === Role.CUSTOMER) {
        const myC = await api.getMyCustomer();
        customerPriceListId = myC?.priceListId;
        setMyCustomer(myC || null);
        setCustomers(myC ? [myC] : []);
        setAttributes([]);
        setTransportes([]);
      } else if (currentUser?.role === Role.MARKETING) {
        setCustomers([]);
        setTransportes([]);
        setAttributes([]);
        setUsers([]);
        setPriceLists([]);
        setOrders([]);
        setProducts([]);
      } else {
        const [fetchedColors, fetchedSizes, fetchedCustomers, fetchedTransportes] = await Promise.all([
          api.getColors(),
          api.getSizes(),
          api.getCustomers(),
          api.getTransportes(),
        ]);
        setCustomers(Array.isArray(fetchedCustomers) ? fetchedCustomers : []);
        setTransportes(Array.isArray(fetchedTransportes) ? fetchedTransportes : []);
        const colorAttrs = fetchedColors.map((c: { id: string; code?: string; name?: string; hex?: string | null }) => ({
          id: c.id,
          type: 'color',
          name: c.name ?? c.code ?? '',
          value: c.hex ?? undefined,
          code: c.code ?? '',
        })) as any;
        const sizeAttrs = fetchedSizes.map((s: { id: string; code: string; name: string }) => ({
          id: s.id,
          type: 'size',
          name: s.name || s.code || 'Sin nombre',
          code: s.code,
        })) as any;
        setAttributes([...sizeAttrs, ...colorAttrs]);
        if (currentUser?.role === Role.ADMIN) {
          try {
            const [fetchedUsers, fetchedPriceLists] = await Promise.all([api.getUsers(), api.getPriceLists()]);
            setUsers(fetchedUsers);
            setPriceLists(fetchedPriceLists);
          } catch {
            setUsers([]);
            setPriceLists([]);
          }
        } else if (currentUser?.role === Role.WAREHOUSE) {
          try {
            const fetchedPriceLists = await api.getPriceLists();
            setPriceLists(fetchedPriceLists);
          } catch {
            setPriceLists([]);
          }
          setUsers([]);
        } else if (currentUser?.role === Role.SELLER) {
          try {
            const fetchedPriceLists = await api.getPriceLists();
            setPriceLists(fetchedPriceLists);
          } catch {
            setPriceLists([]);
          }
          setUsers([]);
        } else {
          setUsers([]);
        }
      }
    } catch (error) {
      console.error('Error loading data form API', error);
      showToast('error', 'Error conectando con el servidor. Verifica que el backend esté corriendo.');
    } finally {
      setIsLoading(false);
    }

    if (currentUser) {
      const runHeavy = () => {
        if (currentUser.role === Role.MARKETING) return;
        loadHeavyCatalog();
      };
      if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
        (window as unknown as { requestIdleCallback: (cb: () => void, opts?: { timeout?: number }) => number }).requestIdleCallback(
          runHeavy,
          { timeout: 3000 }
        );
      } else {
        setTimeout(runHeavy, 200);
      }
    }
  };

  /** Al entrar a crear/editar pedido, cargar productos con la lista de precios elegida; al salir, restaurar productos del contexto normal. */
  const inCreateOrderView = baseView === 'create_order' || !!editingOrder;
  const isOrderFormView = baseView === 'create_order' || baseView === 'create_order_template';
  const isLinkGroupView = baseView === 'link_group';
  const isFullHeightSubview = isOrderFormView;
  const linkGroupKey = useMemo(() => {
    if (!isLinkGroupView) return '';
    const q = currentView.indexOf('?');
    if (q < 0) return '';
    return new URLSearchParams(currentView.slice(q + 1)).get('groupKey')?.trim() || '';
  }, [isLinkGroupView, currentView]);
  const assemblerOrderId = useMemo(() => {
    if (baseView !== 'order_assembler') return '';
    const q = currentView.indexOf('?');
    if (q < 0) return '';
    return new URLSearchParams(currentView.slice(q + 1)).get('order')?.trim() || '';
  }, [baseView, currentView]);
  const assemblerTab = useMemo<'wholesale' | 'ml'>(() => {
    if (baseView !== 'order_assembler') return 'wholesale';
    const q = currentView.indexOf('?');
    if (q < 0) return 'wholesale';
    return new URLSearchParams(currentView.slice(q + 1)).get('tab') === 'ml' ? 'ml' : 'wholesale';
  }, [baseView, currentView]);
  useEffect(() => {
    if (!currentUser) return;
    if (inCreateOrderView) {
      const priceListId = (currentUser.role === Role.ADMIN || currentUser.role === Role.WAREHOUSE) ? createOrderPriceListId : undefined;
      if (currentUser.role === Role.CUSTOMER) {
        api.getProductsAll({ priceListId: myCustomer?.priceListId ?? undefined }).then(setProducts);
      } else if (currentUser.role === Role.SELLER) {
        api.getProductsAll({}).then(setProducts);
      } else {
        api.getProductsAll({ priceListId: priceListId ?? undefined }).then(setProducts);
      }
    } else if (prevCreateOrderViewRef.current) {
      if (currentUser.role === Role.CUSTOMER) {
        api.getProductsAll({ priceListId: myCustomer?.priceListId ?? undefined }).then(setProducts);
      } else if (currentUser.role === Role.SELLER) {
        api.getProductsAll({}).then(setProducts);
      } else {
        api.getProductsAll({}).then(setProducts);
      }
    }
    prevCreateOrderViewRef.current = inCreateOrderView;
  }, [inCreateOrderView, createOrderPriceListId, currentUser?.role, myCustomer?.priceListId]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    try {
      const res = await api.login(loginEmail, loginPassword);
      setCurrentUser(res.user);
      localStorage.setItem('lupo_current_user', JSON.stringify(res.user));
      if (res.token) {
        localStorage.setItem('lupo_api_token', res.token);
        setAuthToken(res.token);
      }
      setCurrentView(defaultViewForRole(res.user.role));
      setLoginEmail('');
      setLoginPassword('');
    } catch (err: any) {
      setLoginError(err?.message || 'Error de autenticación');
    }
  };

  const handleLogout = useCallback(() => {
    setCurrentUser(null);
    setLoginError('');
    setProducts([]);
    setOrders([]);
    localStorage.removeItem('lupo_current_user');
    localStorage.removeItem('lupo_api_token');
    setAuthToken(null);
  }, []);

  const handleUpdateStock = async (productId: string, newStock: number) => {
    const previousProducts = [...products];
    setProducts(prev => prev.map(p => p.id === productId ? { ...p, stock: newStock } : p));
    try {
      const synced = await api.updateVariantStock(productId, newStock);
      if (synced && synced.syncOk === false && synced.syncMessage) {
        showToast('warning', synced.syncMessage);
      }
    } catch (error) {
      setProducts(previousProducts);
      showToast('error', 'Error al actualizar stock. Revisá que tengas permiso (Admin o Depósito).');
      throw error;
    }
  };

  // Refrescar pedidos cuando cambia el filtro de archivados (evitar doble fetch inicial con ref)
  const orderArchivedFilterRef = useRef(orderArchivedFilter);
  useEffect(() => {
    if (!currentUser) return;
    if (orderArchivedFilterRef.current === orderArchivedFilter) return;
    orderArchivedFilterRef.current = orderArchivedFilter;
    const p = { includeArchived: orderArchivedFilter === 'yes', archivedOnly: orderArchivedFilter === 'only' };
    api.getOrders(p).then(setOrders).catch(() => {});
  }, [orderArchivedFilter, currentUser]);

  // Los pedidos del showroom van en su propia pantalla.
  useEffect(() => {
    if (baseView !== 'showroom_orders' || !currentUser) return;
    api
      .getOrders({ includeArchived: orderArchivedFilter === 'yes', archivedOnly: orderArchivedFilter === 'only' })
      .then(setOrders)
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseView]);

  const wholesaleOrders = useMemo(() => orders.filter((o) => !o.isShowroom), [orders]);
  const showroomOrders = useMemo(() => orders.filter((o) => o.isShowroom), [orders]);

  const getVisibleCustomers = useMemo(() => {
    if (!currentUser) return [];
    if (currentUser.role === Role.CUSTOMER) return myCustomer ? [myCustomer] : [];
    if (currentUser.role === Role.ADMIN || currentUser.role === Role.WAREHOUSE || currentUser.role === Role.DEPOSITO) return customers;
    // Vendedores solo ven los clientes asignados a ellos
    if (currentUser.role === Role.SELLER) return customers.filter(c => c.sellerId === currentUser.id);
    return customers;
  }, [currentUser, myCustomer, customers]);

  const handleUpdateOrderStatus = async (orderId: string, status: OrderStatus, pickedBy?: string) => {
     const previousOrders = [...orders];
     const previous = previousOrders.find((o) => o.id === orderId);
     setOrders(prev => prev.map(o => o.id === orderId ? { ...o, status, ...(pickedBy ? { pickedBy } : {}), ...(status === OrderStatus.DISPATCHED ? { dispatchedAt: new Date().toISOString() } : {}) } : o));
     try {
       const saved = await api.updateOrderStatusStrict(orderId, status, pickedBy);
       if (typeof saved?.total === 'number') {
         setOrders(prev => prev.map(o => o.id === orderId ? { ...o, total: saved.total as number } : o));
       }
       if (
         status === OrderStatus.CONFIRMED &&
         (previous?.status === OrderStatus.PENDING_ADMIN_CONFIRMATION ||
           previous?.status === OrderStatus.DRAFT)
       ) {
         showToast(
           'success',
           ORDER_ASSEMBLER_ENABLED
             ? 'Pedido confirmado. Para facturar AFIP: pasalo al armador o usá «Showroom» / «Emitir AFIP» en la tarjeta.'
             : 'Pedido confirmado. Para facturar AFIP: hacé picking o usá «Showroom» / «Emitir AFIP» en la tarjeta.'
         );
       }
     } catch (error: any) {
       setOrders(previousOrders);
       showToast('error', error?.message || 'Error actualizando estado del pedido');
     }
  };

  const handleCreateOrder = async (newOrder: Order) => {
    if (saveOrderInFlightRef.current) return saveOrderInFlightRef.current;

    const run = async () => {
      if (savingOrderRef.current) return;
      savingOrderRef.current = true;
      const wasEditing = !!(editingOrder?.id || editingOrderIdRef.current);
      try {
        const effectiveEditId = editingOrder?.id || editingOrderIdRef.current;
        const isEditing = !!effectiveEditId;
        const orderToSave = { ...newOrder };
        if (isEditing && effectiveEditId) orderToSave.id = effectiveEditId;
        if (currentUser?.role === Role.CUSTOMER) orderToSave.sellerId = null;
        const savedOrder = isEditing ? await api.updateOrder(orderToSave) : await api.createOrder(orderToSave);
        setOrders((prev) => {
          if (isEditing) {
            const exists = prev.some((o) => o.id === savedOrder.id);
            if (exists) return prev.map((o) => (o.id === savedOrder.id ? savedOrder : o));
            return [savedOrder, ...prev];
          }
          if (prev.some((o) => o.id === savedOrder.id)) return prev;
          return [savedOrder, ...prev];
        });
        setEditingOrder(null);
        setDuplicateSourceOrder(null);
        editingOrderIdRef.current = null;
        setCurrentView('orders');
        if (Array.isArray((savedOrder as any)?.despachoWarnings) && (savedOrder as any).despachoWarnings.length > 0) {
          const warnings = (savedOrder as any).despachoWarnings as string[];
          setDespachoWarningsToShow(warnings);
        }
      } catch (error) {
        console.error(error);
        showToast('error', wasEditing ? 'Error actualizando el pedido' : 'Error creando el pedido');
        throw error;
      } finally {
        savingOrderRef.current = false;
      }
    };

    const p = run().finally(() => {
      if (saveOrderInFlightRef.current === p) saveOrderInFlightRef.current = null;
    });
    saveOrderInFlightRef.current = p;
    return p;
  };

  const handleMatrixImportDone = useCallback(async () => {
    try {
      const list = await api.getOrders();
      setOrders(list);
    } catch {
      showToast('error', 'No se pudo actualizar la lista de pedidos');
    }
    setEditingOrder(null);
    editingOrderIdRef.current = null;
    setCurrentView('orders');
  }, [showToast]);

  const resolveCustomerPriceListId = (customerId: string): string | null => {
    const c = customers.find((x) => x.id === customerId);
    return c?.priceListId ?? null;
  };

  const priceListIdForExistingOrder = (order: Order): string | null => {
    if (Object.prototype.hasOwnProperty.call(order, 'priceListId')) return order.priceListId || null;
    return resolveCustomerPriceListId(order.customerId);
  };

  const handleEditOrder = (order: Order) => {
    setDuplicateSourceOrder(null);
    editingOrderIdRef.current = order.id;
    setCreateOrderPriceListId(priceListIdForExistingOrder(order));
    setEditingOrder(order);
    setCurrentView('create_order');
  };

  const handleDuplicateOrder = (order: Order) => {
    setEditingOrder(null);
    editingOrderIdRef.current = null;
    setCreateOrderPriceListId(priceListIdForExistingOrder(order));
    setDuplicateSourceOrder(order);
    setCurrentView('create_order');
  };
  
  const handleDeleteOrder = async (orderId: string) => {
    const previous = [...orders];
    setOrders(prev => prev.filter(o => o.id !== orderId));
    try {
      await api.deleteOrder(orderId);
    } catch (error: any) {
      setOrders(previous);
      const msg = error?.response?.data?.message || error?.message || 'Error eliminando pedido';
      showToast('error', msg);
    }
  };

  // --- USER MANAGEMENT (Local State for now) ---
  const handleCreateUser = async (newUser: User) => {
    try {
      await api.createUser({
        name: newUser.name,
        email: newUser.email,
        password: newUser.password || '',
        role: newUser.role,
        commissionPercentage: newUser.commissionPercentage
      });
      const fetchedUsers = await api.getUsers();
      setUsers(fetchedUsers);
      const roleLabel =
        newUser.role === Role.SELLER
          ? 'Vendedor'
          : newUser.role === Role.WAREHOUSE
            ? 'Depósito'
            : newUser.role === Role.CUSTOMER
              ? 'Cliente'
              : 'Administrador';
      showToast(
        'success',
        `${roleLabel} creado: puede ingresar con el email y la contraseña que definiste.`
      );
    } catch (err: any) {
      const msg = err?.response?.data?.message || err?.message || 'Error al crear usuario';
      showToast('error', msg);
    }
  };

  const handleDeleteUser = async (userId: string) => {
    if (userId === currentUser?.id) return;
    try {
      await api.deleteUser(userId);
      setUsers(prev => prev.filter(u => u.id !== userId));
    } catch (err: any) {
      showToast('error', err?.message || 'Error al eliminar usuario');
    }
  };

  const handleUpdateUser = async (updatedUser: User) => {
    const previous = [...users];
    setUsers(prev => prev.map(u => u.id === updatedUser.id ? updatedUser : u));
    try {
      const saved = await api.updateUser(updatedUser.id, {
        priceListId: updatedUser.priceListId ?? null,
        commissionPercentage: updatedUser.commissionPercentage ?? 0,
        email: updatedUser.email,
        password: updatedUser.password
      });
      setUsers(prev => prev.map(u => u.id === saved.id ? saved : u));
    } catch (err: any) {
      setUsers(previous);
      showToast('error', err?.message || 'No se pudo guardar la comisión del vendedor');
    }
  };

  /** SKU base para agrupar variantes (ej. "4050001-130-111" -> "4050001"). */
  const getBaseSku = (p: Product): string => {
    const s = (p.base_sku || p.sku || '').trim();
    const parts = s.split('-');
    return parts.length >= 3 ? parts.slice(0, -2).join('-') : s;
  };

  const handleCreateProducts = async (newProducts: Product[]) => {
    if (!newProducts.length) return;
    try {
      setIsLoading(true);
      // Agrupar por SKU base y crear variantes en secuencia dentro de cada grupo para evitar duplicate entry del producto padre
      const byBase = new Map<string, Product[]>();
      for (const p of newProducts) {
        const base = getBaseSku(p);
        if (!byBase.has(base)) byBase.set(base, []);
        byBase.get(base)!.push(p);
      }
      const created: Product[] = [];
      let duplicates = 0;
      const creationErrors: string[] = [];
      const runGroup = async (group: Product[]) => {
        const groupCreated: Product[] = [];
        let groupDupes = 0;
        for (const p of group) {
          try {
            const raw = await api.createProductStrict(p);
            const parts = (raw?.sku || '').toString().split('-');
            const sizeCode = parts.length >= 2 ? parts[parts.length - 2] : '';
            const colorCode = parts.length >= 1 ? parts[parts.length - 1] : '';
            groupCreated.push({
              id: raw.id,
              sku: raw.sku,
              name: raw.name,
              category: raw.category ?? 'General',
              price: Number(raw.base_price ?? raw.price ?? 0),
              description: raw.description ?? '',
              size: sizeCode,
              color: colorCode,
              stock: Number((raw as any).stock_total ?? (raw as any).stock ?? 0),
              stock_total: Number((raw as any).stock_total ?? (raw as any).stock ?? 0),
              integrations: { local: true, mercadoLibre: false, tiendaNube: false },
              externalIds: raw.externalIds,
            } as Product);
          } catch (err: any) {
            const msg = (err?.message || '').toLowerCase();
            if (msg.includes('duplicate') || msg.includes('sku ya existe') || msg.includes('409') || msg.includes('ya exist')) {
              groupDupes++;
            } else {
              const detail = err?.message || 'Error desconocido';
              creationErrors.push(`${p?.sku}: ${detail}`);
              console.error('Error creando producto:', p?.sku, err);
            }
          }
        }
        return { groupCreated, groupDupes };
      };
      const results = await Promise.all([...byBase.values()].map(runGroup));
      for (const { groupCreated, groupDupes } of results) {
        created.push(...groupCreated);
        duplicates += groupDupes;
      }
      if (created.length > 0) {
        setProducts(prev => [...prev, ...created]);
      }
      if (duplicates > 0 && created.length === 0) {
        showToast('info', `${duplicates} variante(s) ya existían con ese SKU. No se creó ninguna nueva.\n\nRefrescando la lista para que veas las variantes que ya están en tu inventario.`);
      } else if (duplicates > 0) {
        showToast('success', `${created.length} variante(s) creadas. ${duplicates} ya existían y se omitieron.`);
      } else if (created.length > 0) {
        showToast('success', `${created.length} variante(s) creadas exitosamente.`);
      } else if (creationErrors.length > 0) {
        const preview = creationErrors.slice(0, 2).join('\n');
        const extra = creationErrors.length > 2 ? `\n...y ${creationErrors.length - 2} más` : '';
        showToast('error', `No se pudo crear ninguna variante:\n${preview}${extra}`);
      } else {
        showToast('error', 'No se pudo crear ninguna variante. Revisá la consola o la conexión.');
      }
      // Refrescar desde el servidor para que se vean variantes nuevas (sin usar fallback para no pisar con mock)
      try {
        const refreshed = await api.getProductsStrict();
        setProducts(refreshed);
      } catch (_) {
        // Si falla el refresh, mantener lista actual (incl. las que acabamos de agregar)
      }
    } catch (error) {
      console.error(error);
      showToast('error', 'Error guardando productos en base de datos');
    } finally {
      setIsLoading(false);
    }
  };

  const handleCreateAttribute = (newAttr: Attribute) => {
    setAttributes(prev => [...prev, newAttr]);
  };

  const handleDeleteAttribute = async (id: string) => {
    const attr = attributes.find(a => a.id === id);
    if (!attr) return;
    if (attr.type === 'size') {
      try {
        await api.deleteSize(id);
        setAttributes(prev => prev.filter(a => a.id !== id));
        showToast('success', 'Talle eliminado');
      } catch (e: any) {
        const msg = e?.response?.data?.message ?? e?.message ?? 'No se pudo eliminar el talle';
        showToast('error', msg);
      }
      return;
    }
    setAttributes(prev => prev.filter(a => a.id !== id));
  };

  const handleCreateCustomer = async (newCustomer: Customer) => {
    try {
      const created = await api.createCustomer(newCustomer);
      setCustomers(prev => [...prev, created]);
    } catch (error) {
      console.error(error);
      showToast('error', 'Error al crear el cliente. Revisá que el email esté completo y que la conexión con el servidor esté activa.');
    }
  };

  const handleUpdateCustomer = async (customerId: string, data: Partial<Customer>) => {
    try {
      const updated = await api.updateCustomer(customerId, data);
      setCustomers(prev => prev.map(c => c.id === customerId ? { ...c, ...updated } : c));
      if (myCustomer?.id === customerId) setMyCustomer(prev => prev ? { ...prev, ...updated } : null);
    } catch (error) {
      console.error(error);
      showToast('error', 'Error al actualizar el cliente.');
    }
  };

  const handleDeleteCustomer = async (customerId: string) => {
    try {
      await api.deleteCustomer(customerId);
      setCustomers(prev => prev.filter(c => c.id !== customerId));
      if (myCustomer?.id === customerId) setMyCustomer(null);
      showToast('success', 'Cliente eliminado.');
    } catch (error: any) {
      console.error(error);
      const msg = error?.message || (typeof error === 'string' ? error : '');
      showToast('error', msg.includes('pedidos') ? 'No se puede eliminar: el cliente tiene pedidos asociados.' : 'Error al eliminar el cliente.');
    }
  };

  const handleStartPicking = async (order: Order) => {
    const canPrepare =
      currentUser?.role === Role.ADMIN || currentUser?.role === Role.WAREHOUSE || currentUser?.role === Role.DEPOSITO;
    // Al abrir el picking de un pedido confirmado pasa a «Preparando» (queda registrado quién lo prepara).
    if (order.status === OrderStatus.CONFIRMED && canPrepare) {
      try {
        await api.updateOrderStatusStrict(order.id, OrderStatus.PREPARING, currentUser?.id);
        setOrders(prev => prev.map(o => o.id === order.id ? { ...o, status: OrderStatus.PREPARING, pickedBy: currentUser?.id } : o));
        setActivePickingOrder({ ...order, status: OrderStatus.PREPARING, pickedBy: currentUser?.id });
      } catch {
        showToast('error', 'Error al registrar preparación del pedido');
        return;
      }
    } else {
      setActivePickingOrder(order);
    }
    setCurrentView('order_picking');
  };

  const handleFinishPicking = async (orderId: string, updatedItems: OrderItem[]) => {
    const newStatus = OrderStatus.PENDING_CONTROL;
    const base =
      orders.find((o) => o.id === orderId) ??
      (activePickingOrder?.id === orderId ? activePickingOrder : null);
    if (!base) {
      showToast('error', 'No se encontró el pedido.');
      return;
    }
    const safeItems = updatedItems.map((i) => {
      const maxQ = Math.max(0, Math.floor(Number(i.quantity) || 0));
      const p = Math.min(maxQ, Math.max(0, Math.floor(Number(i.picked) || 0)));
      return { ...i, picked: p };
    });
    const pickingTotal =
      Math.round(
        safeItems.reduce((s, i) => s + (Number(i.picked) || 0) * (Number(i.priceAtMoment) || 0), 0) * 100
      ) / 100;

    const orderToSave: Order = {
      ...base,
      items: safeItems,
      status: base.status,
      total: pickingTotal,
    };

    try {
      const saved = await api.updateOrder(orderToSave);
      await api.updateOrderStatusStrict(orderId, newStatus, currentUser?.id);
      setOrders((prev) =>
        prev.map((o) =>
          o.id === orderId ? { ...saved, status: newStatus, pickedBy: currentUser?.id } : o
        )
      );
      showToast('success', 'Picking guardado. El pedido pasó a control; la factura AFIP usará solo lo pickeado.');
    } catch (e: any) {
      const msg = e?.response?.data?.message || e?.message || 'Error al guardar picking';
      showToast('error', msg);
      return;
    }

    setActivePickingOrder(null);
    setCurrentView('orders');
  };

  if (!authChecked) {
    return (
      <div className="min-h-[100dvh] min-h-screen bg-slate-950 flex items-center justify-center p-4">
        <div className="flex flex-col items-center gap-4">
          <Loader2 size={40} className="text-blue-500 animate-spin" />
          <p className="text-slate-400 text-sm">Cargando sesión...</p>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <div className="min-h-[100dvh] min-h-screen bg-slate-950 flex items-center justify-center p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[env(safe-area-inset-bottom)]">
        <div className="bg-slate-900 rounded-3xl shadow-2xl p-8 max-w-md w-full border border-slate-800 animate-fade-in-up">
          <div className="mb-8 flex flex-col items-center">
             <div className="w-20 h-20 bg-gradient-to-br from-blue-600 to-indigo-700 rounded-2xl flex items-center justify-center shadow-lg transform rotate-3 mb-4">
                <span className="text-white font-black text-3xl">LH</span>
             </div>
             <h1 className="text-2xl font-bold text-white tracking-tight">LUPO Hub Argentina</h1>
             <p className="text-slate-400 text-sm mt-1">Acceso seguro al sistema</p>
          </div>

          <form onSubmit={handleLogin} className="space-y-4">
             <div className="space-y-1">
               <label className="text-xs font-bold text-slate-500 uppercase ml-1">Email Corporativo</label>
               <div className="relative">
                 <Users className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500" size={18} />
                 <input 
                  type="email" 
                  autoComplete="email"
                  autoFocus
                  required
                  placeholder="usuario@lupo.ar"
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl py-4 pl-12 pr-4 text-white outline-none focus:ring-2 focus:ring-blue-500 transition-all placeholder-slate-600"
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                 />
               </div>
             </div>
             
             <div className="space-y-1">
               <label className="text-xs font-bold text-slate-500 uppercase ml-1">Contraseña</label>
               <div className="relative">
                 <Lock className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500" size={18} />
                 <input 
                  type="password" 
                  autoComplete="current-password"
                  required
                  placeholder="••••••••"
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl py-4 pl-12 pr-4 text-white outline-none focus:ring-2 focus:ring-blue-500 transition-all placeholder-slate-600"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                 />
               </div>
             </div>

             {loginError && (
               <div className="bg-red-900/20 border border-red-900/50 p-3 rounded-xl flex items-center gap-2 text-red-400 text-sm font-medium">
                 <AlertCircle size={16} />
                 {loginError}
               </div>
             )}

             <button 
              type="submit"
              className="w-full bg-blue-600 hover:bg-blue-500 text-white font-bold py-4 rounded-xl shadow-lg shadow-blue-900/40 active:scale-[0.98] transition-all flex items-center justify-center gap-2"
             >
               <LogIn size={20} />
               Iniciar Sesión
             </button>

             <div className="text-center pt-4 border-t border-slate-800">
                <p className="text-xs text-slate-500">
                  ¿Olvidaste tu contraseña? <span className="text-blue-400 cursor-pointer hover:underline">Contactar Admin</span>
                </p>
                <div className="mt-4 text-[10px] text-slate-600 bg-slate-800/50 p-2 rounded border border-slate-800 inline-block">
                   Demo: admin@lupo.ar / 123
                </div>
             </div>
          </form>
        </div>
      </div>
    );
  }

  const mobileNavItems =
    currentUser.role === Role.MARKETING
      ? [
          { id: MARKETING_HUB_VIEW, icon: Megaphone, label: 'Marketing', roles: [Role.MARKETING] },
          { id: MARKETING_TOP_PRODUCTS_VIEW, icon: LayoutDashboard, label: 'Top ventas', roles: [Role.MARKETING] },
          { id: 'mercadolibre_product_ads', icon: Zap, label: 'ML Ads', roles: [Role.MARKETING] },
        ]
      : currentUser.role === Role.SELLER
      ? [
          { id: 'dashboard', icon: LayoutDashboard, label: 'Inicio', roles: [Role.SELLER] },
          { id: 'customers', icon: Users, label: 'Clientes', roles: [Role.SELLER] },
          { id: 'sellers', icon: Percent, label: 'Comisiones', roles: [Role.SELLER] },
          { id: 'orders', icon: ShoppingCart, label: 'Pedidos', roles: [Role.SELLER] },
        ]
      : currentUser.role === Role.WAREHOUSE || currentUser.role === Role.DEPOSITO
      ? [
          { id: 'inventory', icon: Package, label: 'Stock', roles: [Role.WAREHOUSE, Role.DEPOSITO] },
          { id: 'orders', icon: ShoppingCart, label: 'Pedidos', roles: [Role.WAREHOUSE, Role.DEPOSITO] },
          { id: 'same_day_shipments', icon: Truck, label: 'Envíos', roles: [Role.WAREHOUSE, Role.DEPOSITO] },
          ...(ORDER_ASSEMBLER_ENABLED
            ? [{ id: 'order_assembler', icon: ScanBarcode, label: 'Armador', roles: [Role.WAREHOUSE, Role.DEPOSITO] }]
            : [{ id: 'mercadolibre_label_scan', icon: ScanLine, label: 'ML Etiqueta', roles: [Role.WAREHOUSE, Role.DEPOSITO] }]),
        ]
      : [
          { id: 'dashboard', icon: LayoutDashboard, label: 'Inicio', roles: [Role.ADMIN, Role.SELLER, Role.WAREHOUSE, Role.CUSTOMER] },
          { id: 'inventory', icon: Package, label: 'Stock', roles: [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO] },
          { id: 'orders', icon: ShoppingCart, label: 'Pedidos', roles: [Role.ADMIN, Role.SELLER, Role.WAREHOUSE, Role.CUSTOMER, Role.DEPOSITO] },
          { id: 'customers', icon: Users, label: 'Clientes', roles: [Role.ADMIN, Role.SELLER] },
          { id: 'showroom_prices', icon: Tag, label: 'Precios showroom', roles: [Role.ADMIN, Role.SELLER] },
        ];

  const allMobileNavSections = [
    { title: 'Principal', items: [
      { id: 'dashboard', label: 'Inicio', icon: LayoutDashboard, roles: [Role.ADMIN, Role.SELLER, Role.WAREHOUSE, Role.CUSTOMER] },
      { id: 'inventory', label: 'Inventario', icon: Package, roles: [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO] },
      { id: 'stock_sync', label: 'Stock y ventas', icon: RefreshCw, roles: [Role.ADMIN] },
      { id: 'brazil_order', label: 'Pedido Brasil', icon: PackagePlus, roles: [Role.ADMIN] },
      { id: 'despachos', label: 'Despachos', icon: Ship, roles: [Role.ADMIN] },
    ]},
    { title: 'Pedidos y canales', items: [
      { id: 'orders', label: 'Mayoristas', icon: ShoppingCart, roles: [Role.ADMIN, Role.SELLER, Role.WAREHOUSE, Role.CUSTOMER, Role.DEPOSITO] },
      ...(ORDER_ASSEMBLER_ENABLED
        ? [{ id: 'order_assembler', label: 'Armador', icon: ScanBarcode, roles: [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO] }]
        : []),
      { id: 'same_day_shipments', label: 'Envíos del día', icon: Truck, roles: [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO] },
      { id: 'repartos', label: 'Repartos', icon: Route, roles: [Role.ADMIN] },
      { id: 'create_order', label: 'Nuevo pedido', icon: ShoppingCart, roles: [Role.ADMIN, Role.SELLER, Role.WAREHOUSE, Role.CUSTOMER] },
      { id: 'bulk_invoicing', label: 'Facturación masiva', icon: FileText, roles: [Role.ADMIN] },
      { id: 'channel_margins', label: 'Márgenes', icon: DollarSign, roles: [Role.ADMIN] },
      { id: 'tiendanube_orders', label: 'Tienda Nube', icon: ShoppingBag, roles: [Role.ADMIN] },
      { id: 'mercadolibre_orders', label: 'Mercado Libre', icon: Zap, roles: [Role.ADMIN] },
      { id: 'mercadolibre_label_scan', label: 'ML — Etiqueta', icon: ScanLine, roles: ORDER_ASSEMBLER_ENABLED ? [Role.ADMIN] : [Role.ADMIN, Role.WAREHOUSE, Role.DEPOSITO] },
      { id: 'mercadolibre_questions', label: 'ML — Preguntas', icon: MessageCircle, roles: [Role.ADMIN] },
      { id: 'mercadolibre_reviews', label: 'ML — Opiniones', icon: Star, roles: [Role.ADMIN] },
    ]},
    { title: 'Marketing', items: [
      { id: MARKETING_HUB_VIEW, label: 'Centro de Marketing', icon: Megaphone, roles: [Role.ADMIN, Role.MARKETING] },
      { id: MARKETING_TOP_PRODUCTS_VIEW, label: 'Más vendidos', icon: LayoutDashboard, roles: [Role.ADMIN, Role.MARKETING] },
      { id: MARKETING_LEADS_VIEW, label: 'Leads y embudo', icon: Users, roles: [Role.ADMIN, Role.MARKETING] },
      { id: 'mercadolibre_product_ads', label: 'ML — Product Ads', icon: Megaphone, roles: [Role.ADMIN, Role.MARKETING] },
      { id: META_ADS_VIEW, label: 'Meta Ads', icon: Megaphone, roles: [Role.ADMIN, Role.MARKETING] },
      { id: GOOGLE_ADS_VIEW, label: 'Google Ads', icon: Megaphone, roles: [Role.ADMIN, Role.MARKETING] },
    ]},
    { title: 'CRM y sistema', items: [
      { id: 'customers', label: 'Clientes', icon: Users, roles: [Role.ADMIN, Role.SELLER] },
      { id: 'sellers', label: 'Vendedores', icon: Percent, roles: [Role.ADMIN, Role.SELLER] },
      { id: 'visits', label: 'Visitas', icon: MapPin, roles: [Role.ADMIN, Role.SELLER] },
      { id: 'catalogs', label: 'Catálogos', icon: BookOpen, roles: [Role.ADMIN, Role.SELLER, Role.CUSTOMER] },
      { id: 'showroom_prices', label: 'Precios showroom', icon: Tag, roles: [Role.ADMIN, Role.SELLER] },
      { id: 'showroom_orders', label: 'Pedidos showroom', icon: ShoppingBag, roles: [Role.ADMIN, Role.SELLER] },
      { id: 'facturacion', label: 'Facturación', icon: DollarSign, roles: [Role.ADMIN] },
      { id: 'settings', label: 'Configuración', icon: SettingsIcon, roles: [Role.ADMIN] },
    ]},
    ...(isCompanyFinanceUser(currentUser.email)
      ? [{ title: 'Finanzas', items: [
          { id: COMPANY_FINANCE_VIEW, label: 'Resultados empresa', icon: Wallet, roles: [Role.ADMIN, Role.SELLER, Role.CUSTOMER] },
        ]}]
      : []),
  ];

  const nowMs = Date.now();
  const showDamianTasksBanner =
    !!currentUser.email &&
    currentUser.email.trim().toLowerCase() === DAMIAN_TASKS_BANNER_EMAIL &&
    nowMs >= DAMIAN_TASKS_BANNER_FROM_MS &&
    nowMs < DAMIAN_TASKS_BANNER_UNTIL_MS;
  const showFacundoMlPricesBanner =
    !!currentUser.email &&
    currentUser.email.trim().toLowerCase() === FACUNDO_ML_PRICES_BANNER_EMAIL &&
    facundoBannerNowMs >= FACUNDO_ML_PRICES_BANNER_FROM_MS &&
    facundoBannerNowMs < FACUNDO_ML_PRICES_BANNER_UNTIL_MS &&
    !facundoBannerDismissed;
  const canManageAssignedTasks =
    !!currentUser.email && currentUser.email.trim().toLowerCase() === ARIEL_TASKS_OWNER_EMAIL;

  return (
    <div className="flex w-full bg-slate-950 text-slate-200 flex-col md:flex-row min-h-[100dvh] h-[100dvh] md:h-screen overflow-hidden">
      {showFacundoMlPricesBanner && (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="facundo-ml-prices-title"
          className="fixed inset-0 z-[10000] flex flex-col items-center justify-center overflow-y-auto px-4 py-5 sm:px-10 sm:py-10 text-center"
          style={{ backgroundColor: '#ff0000' }}
        >
          <p className="font-black uppercase tracking-widest text-black text-lg sm:text-3xl md:text-5xl mb-3 sm:mb-6">
            Urgente
          </p>
          <h2
            id="facundo-ml-prices-title"
            className="font-black uppercase text-black leading-[0.95] max-w-6xl"
            style={{ fontSize: 'clamp(1.9rem, 7.2vw, 7.5rem)' }}
          >
            Bajar los precios urgente de Mercado Libre
          </h2>
          <p
            className="mt-4 sm:mt-8 font-black uppercase text-black leading-tight max-w-5xl"
            style={{ fontSize: 'clamp(1.25rem, 4.2vw, 4rem)' }}
          >
            No puede ser que una vedetina esté 51 mil pesos o boxers a 60 mil pesos
          </p>
          <p
            className="mt-4 sm:mt-8 font-black uppercase text-black leading-tight max-w-5xl"
            style={{ fontSize: 'clamp(1.15rem, 3.8vw, 3.4rem)' }}
          >
            Hace 2 semanas te dije que bajes el precio. Tiene que estar un 10% más caro que Tienda Nube
          </p>
          <button
            type="button"
            onClick={() => {
              try {
                sessionStorage.setItem(FACUNDO_ML_PRICES_BANNER_DISMISS_KEY, '1');
              } catch {
                /* ignore */
              }
              setFacundoBannerDismissed(true);
            }}
            className="mt-6 sm:mt-12 bg-black text-white font-black uppercase tracking-wide px-8 py-4 sm:py-5 rounded-2xl text-lg sm:text-2xl hover:bg-neutral-900"
          >
            Entendido, voy a bajar los precios
          </button>
        </div>
      )}
      {!sidebarCollapsed && (
        <Sidebar
          currentView={baseView}
          onChangeView={handleChangeView}
          userRole={currentUser.role}
          userEmail={currentUser.email}
          onLogout={handleLogout}
          onToggleCollapse={() => setSidebarCollapsed(true)}
        />
      )}

      {sidebarCollapsed && (
        <button
          type="button"
          onClick={() => setSidebarCollapsed(false)}
          className="hidden md:flex fixed left-0 top-[4.25rem] z-30 w-9 h-10 items-center justify-center rounded-r-lg bg-slate-800/95 border border-slate-700/80 border-l-0 text-slate-300 hover:text-white hover:bg-slate-700 shadow-lg transition touch-manipulation"
          title="Mostrar menú"
          aria-label="Mostrar menú lateral"
        >
          <ChevronRight size={18} />
        </button>
      )}

      <main
        className={`flex-1 min-h-0 relative scroll-area-ios mobile-main-scroll transition-[margin] duration-200 ${
          sidebarCollapsed ? 'md:ml-0' : 'md:ml-64'
        } ${
          isFullHeightSubview
            ? 'flex flex-col h-full min-h-0 overflow-hidden overflow-x-hidden p-2 md:p-3 pt-[max(0.5rem,env(safe-area-inset-top))]'
            : 'overflow-x-hidden overflow-y-auto pl-3 pr-3 pb-4 pt-[max(0.75rem,env(safe-area-inset-top))] md:p-8'
        }`}
      >
        {isLoading && (
          <div className="fixed inset-0 bg-slate-950/80 z-[200] flex flex-col items-center justify-center backdrop-blur-sm pt-[env(safe-area-inset-top)] pointer-events-auto">
             <Loader2 size={48} className="text-blue-500 animate-spin mb-4" />
             <p className="text-white font-bold">Sincronizando datos...</p>
          </div>
        )}

        <div
          className={`mx-auto w-full ${
            isFullHeightSubview
              ? 'flex flex-col flex-1 min-h-0 h-full max-w-none overflow-hidden'
              : `max-w-6xl pb-24 md:pb-8 px-1 sm:px-0 ${inCreateOrderView ? 'overflow-x-clip' : 'overflow-x-hidden'}`
          }`}
        >
          {showDamianTasksBanner && !isFullHeightSubview && (
            <div
              role="status"
              aria-live="polite"
              className="mb-6 rounded-2xl border-2 border-amber-400/90 bg-gradient-to-br from-amber-950 via-amber-900/95 to-orange-950 p-5 sm:p-8 shadow-xl shadow-amber-900/40 ring-1 ring-amber-500/30"
            >
              <div className="flex flex-col sm:flex-row sm:items-start gap-4">
                <div className="flex shrink-0 justify-center sm:justify-start">
                  <div className="rounded-2xl bg-amber-500/20 p-4 border border-amber-400/40">
                    <Megaphone className="text-amber-300 w-12 h-12 sm:w-16 sm:h-16" strokeWidth={2} aria-hidden />
                  </div>
                </div>
                <div className="min-w-0 flex-1 text-center sm:text-left">
                  <p className="text-amber-200/90 text-xs sm:text-sm font-bold uppercase tracking-widest mb-2">
                    Recordatorio — proceso de facturación (Argentina)
                  </p>
                  <h2 className="text-xl sm:text-2xl md:text-3xl lg:text-4xl font-black text-white leading-tight mb-4">
                    Cómo facturar pedidos mayoristas en LupoHub
                  </h2>
                  <ol className="list-decimal list-inside space-y-3 text-base sm:text-lg md:text-xl text-amber-50 font-semibold leading-relaxed max-w-4xl mx-auto sm:mx-0">
                    <li>
                      {ORDER_ASSEMBLER_ENABLED ? (
                        <>
                          <strong className="text-white">Armador primero:</strong> en Pedidos, usá «Pasar al armador» y en el
                          Armador escaneá cada artículo con la pistola (podés dejarlo parcial). Al terminar el pedido pasa a
                          «Falta controlar» y el total y el stock quedan según lo escaneado.
                        </>
                      ) : (
                        <>
                          <strong className="text-white">Picking primero:</strong> en Pedidos, usá «Picking» en el pedido y
                          marcá lo que se preparó (podés dejarlo parcial). Al terminar el pedido pasa a «Falta controlar» y
                          el total queda según lo pickeado.
                        </>
                      )}
                    </li>
                    <li>
                      <strong className="text-white">Factura AFIP después:</strong> solo se puede emitir con el pedido en
                      «Falta controlar», «Controlado» o «Despachado». El importe neto en AFIP coincide con lo escaneado; no hay
                      atajo para facturar sin {ORDER_ASSEMBLER_ENABLED ? 'armar' : 'picking'}.
                    </li>
                    <li>
                      <strong className="text-white">Control / despacho:</strong> seguí el flujo habitual del depósito hasta
                      «Despachado» si corresponde, y revisá transporte/datos del cliente antes de emitir si hace falta.
                    </li>
                  </ol>
                  <p className="text-sm text-amber-200/85 mt-4 font-medium">
                    Este aviso solo aparece entre las 9:00 y las 11:00 hs (Argentina) en la fecha configurada en el sistema.
                  </p>
                </div>
              </div>
            </div>
          )}
          {myUserTasks.length > 0 && !isFullHeightSubview && (
            <div className="mb-5 space-y-2">
              {myUserTasks.map((t) => (
                <div
                  key={t.id}
                  className="rounded-xl border border-amber-600/60 bg-amber-900/25 px-4 py-3 text-amber-100"
                >
                  <p className="font-semibold">{t.message}</p>
                  <p className="text-xs text-amber-200/80 mt-1">
                    Vigente hasta {formatDateTimeAr(t.expiresAt)}
                  </p>
                </div>
              ))}
            </div>
          )}
          {!isFullHeightSubview && (
          <header className="mb-4 md:mb-6 flex flex-col sm:flex-row sm:justify-between sm:items-start gap-2">
             <div className="min-w-0">
               <h1 className="text-xl sm:text-2xl md:text-3xl font-bold text-white truncate">
                 {baseView === 'dashboard' && (currentUser.role === Role.MARKETING ? 'Marketing — ' + currentUser.name.split(' ')[0] : 'Hola, ' + currentUser.name.split(' ')[0])}
                 {baseView === 'inventory' && 'Inventario'}
                 {baseView === 'orders' && (currentUser.role === Role.CUSTOMER ? 'Mis pedidos' : 'Pedidos Mayoristas')}
                 {baseView === 'bulk_invoicing' && 'Facturación masiva'}
                 {baseView === 'channel_margins' && 'Márgenes y precios'}
                 {baseView === COMPANY_FINANCE_VIEW && 'Resultados empresa'}
                 {baseView === 'same_day_shipments' && 'Envíos del día'}
                 {baseView === 'tiendanube_orders' && 'Tienda Nube'}
                 {baseView === 'mercadolibre_orders' && 'Mercado Libre — Ventas'}
                {baseView === 'mercadolibre_label_scan' && 'Mercado Libre — Escanear etiqueta'}
                 {baseView === 'mercadolibre_questions' && 'Mercado Libre — Preguntas'}
                 {baseView === 'mercadolibre_reviews' && 'Mercado Libre — Opiniones'}
                 {baseView === 'mercadolibre_product_ads' && 'Product Ads — campañas y publicaciones'}
                 {baseView === 'mercadolibre_stock' && 'Stock Mercado Libre'}
                 {baseView === MARKETING_HUB_VIEW && 'Centro de Marketing'}
                 {baseView === MARKETING_TOP_PRODUCTS_VIEW && 'Ventas e inventario'}
                 {baseView === MARKETING_LEADS_VIEW && 'Leads y embudo de ventas'}
                 {baseView === META_ADS_VIEW && 'Meta Ads — campañas'}
                 {baseView === GOOGLE_ADS_VIEW && 'Google Ads — campañas'}
                 {baseView === 'stock_sync' && 'Stock y ventas'}
                 {baseView === 'brazil_order' && 'Qué pedir a Brasil'}
                 {baseView === 'despachos' && 'Despachos'}
                 {baseView === 'repartos' && 'Repartos'}
                 {baseView === 'customers' && 'Clientes'}
                 {baseView === 'sellers' && (currentUser.role === Role.SELLER ? 'Mis comisiones' : 'Vendedores y comisiones')}
                 {baseView === 'catalogs' && 'Catálogos'}
                 {baseView === 'showroom_prices' && 'Precios showroom'}
                 {baseView === 'showroom_orders' && 'Pedidos showroom'}
                 {baseView === 'visits' && 'Visitas'}
                 {baseView === 'settings' && 'Configuración'}
                 {baseView === 'ideas' && 'Ideas'}
                 {baseView === 'facturacion' && 'Facturación'}
                 {baseView === 'create_order' && (editingOrder ? 'Editar Pedido (Plantilla)' : duplicateSourceOrder ? 'Duplicar Pedido' : 'Nuevo Pedido (Plantilla)')}
                 {baseView === 'create_order_template' && 'Nuevo Pedido (Plantilla)'}
                 {baseView === 'order_assembler' && 'Armador de pedidos'}
                 {baseView === 'order_picking' && 'Preparando Pedido'}
               </h1>
               <p className="text-xs md:text-sm text-slate-400 mt-0.5">
                 {formatDateAr(new Date(), { weekday: 'long', day: 'numeric', month: 'long' })}
               </p>
             </div>
            {currentUser.role === Role.ADMIN && baseView !== 'settings' && (
               <button onClick={() => setCurrentView('settings')} className="md:hidden p-2 text-slate-400">
                  <SettingsIcon size={20} />
               </button>
             )}
          </header>
          )}

          {baseView === 'dashboard' && (
            <Suspense fallback={<ViewFallback />}>
              <Dashboard
                products={products}
                orders={orders}
                role={currentUser.role}
                onNavigate={handleChangeView}
                currentUserId={currentUser.id}
                customers={getVisibleCustomers}
              />
            </Suspense>
          )}
          {baseView === 'inventory' && (
            <Suspense fallback={<ViewFallback />}>
              <Inventory 
                products={products} 
                attributes={attributes} 
                role={currentUser.role}
                userEmail={currentUser.email}
                onCreateProducts={handleCreateProducts}
                onUpdateStock={handleUpdateStock}
                onImportComplete={loadData}
                onNavigate={handleChangeView}
              />
            </Suspense>
          )}
          {isLinkGroupView && linkGroupKey && (
            <Suspense fallback={<ViewFallback />}>
              <BulkLinkGroupPage
                groupKey={linkGroupKey}
                onNavigate={handleChangeView}
                onImportComplete={loadData}
                showToast={showToast}
              />
            </Suspense>
          )}
          {isLinkGroupView && !linkGroupKey && (
            <div className="flex flex-col items-center justify-center py-16 text-slate-400 gap-3">
              <p>Falta el código del artículo (groupKey).</p>
              <button
                type="button"
                onClick={() => handleChangeView('inventory')}
                className="px-4 py-2 rounded-xl bg-slate-700 text-white text-sm font-medium"
              >
                Volver al inventario
              </button>
            </div>
          )}
          {baseView === 'orders' && (
            <Suspense fallback={<ViewFallback />}>
              <Orders
                orders={wholesaleOrders} products={products} customers={getVisibleCustomers}
                transportes={transportes}
                users={users} role={currentUser.role} currentUserId={currentUser.id}
                orderArchivedFilter={orderArchivedFilter}
                setOrderArchivedFilter={setOrderArchivedFilter}
                refreshOrders={() => api.getOrders({ includeArchived: orderArchivedFilter === 'yes', archivedOnly: orderArchivedFilter === 'only' }).then(setOrders)}
                onUpdateStatus={handleUpdateOrderStatus} onCreateOrder={handleCreateOrder}
                onNavigate={handleChangeView}
                onStartPicking={handleStartPicking}
                onEditOrder={handleEditOrder}
                onDuplicateOrder={handleDuplicateOrder}
                onDeleteOrder={handleDeleteOrder}
                onFacturaEmitida={(orderId, invoice) => setOrders(prev => prev.map(o => o.id === orderId ? { ...o, invoice } : o))}
                onCreditNoteEmitida={(orderId) => setOrders(prev => prev.map(o => o.id === orderId ? { ...o, creditNotesCount: (o.creditNotesCount ?? 0) + 1 } : o))}
                onDebitNoteEmitida={(orderId) => setOrders(prev => prev.map(o => o.id === orderId ? { ...o, debitNotesCount: (o.debitNotesCount ?? 0) + 1 } : o))}
              />
            </Suspense>
          )}
          {baseView === 'showroom_orders' && (
            <Suspense fallback={<ViewFallback />}>
              <Orders
                orders={showroomOrders} products={products} customers={getVisibleCustomers}
                transportes={transportes}
                users={users} role={currentUser.role} currentUserId={currentUser.id}
                orderArchivedFilter={orderArchivedFilter}
                setOrderArchivedFilter={setOrderArchivedFilter}
                refreshOrders={() => api.getOrders({ includeArchived: orderArchivedFilter === 'yes', archivedOnly: orderArchivedFilter === 'only' }).then(setOrders)}
                onUpdateStatus={handleUpdateOrderStatus} onCreateOrder={handleCreateOrder}
                onNavigate={handleChangeView}
                onStartPicking={handleStartPicking}
                onEditOrder={handleEditOrder}
                onDuplicateOrder={handleDuplicateOrder}
                onDeleteOrder={handleDeleteOrder}
                onFacturaEmitida={(orderId, invoice) => setOrders(prev => prev.map(o => o.id === orderId ? { ...o, invoice } : o))}
                onCreditNoteEmitida={(orderId) => setOrders(prev => prev.map(o => o.id === orderId ? { ...o, creditNotesCount: (o.creditNotesCount ?? 0) + 1 } : o))}
                onDebitNoteEmitida={(orderId) => setOrders(prev => prev.map(o => o.id === orderId ? { ...o, debitNotesCount: (o.debitNotesCount ?? 0) + 1 } : o))}
              />
            </Suspense>
          )}
          
          {baseView === 'customers' && (
            <Suspense fallback={<ViewFallback />}>
              <Customers 
                customers={getVisibleCustomers} 
                role={currentUser.role} 
                sellerId={currentUser.id} 
                onCreateCustomer={handleCreateCustomer}
                onUpdateCustomer={handleUpdateCustomer}
                onDeleteCustomer={handleDeleteCustomer}
                onRefreshData={loadData}
                priceLists={priceLists}
                transportes={transportes}
                orders={orders}
                products={products}
                users={users}
              />
            </Suspense>
          )}
          {baseView === 'sellers' && (
            <Suspense fallback={<ViewFallback />}>
              <SellersCommissions
                orders={orders}
                users={users}
                customers={getVisibleCustomers}
                role={currentUser.role}
                currentUser={currentUser}
                onUpdateUser={currentUser.role === Role.ADMIN ? handleUpdateUser : undefined}
                onUpdateCustomer={currentUser.role === Role.ADMIN ? handleUpdateCustomer : undefined}
              />
            </Suspense>
          )}
          {baseView === 'visits' && (
            <Suspense fallback={<ViewFallback />}>
              <Visits visits={MOCK_VISITS} role={currentUser.role} />
            </Suspense>
          )}
          {baseView === 'facturacion' && (
            <Suspense fallback={<ViewFallback />}>
              <Billing
                role={currentUser.role}
                customers={customers}
                users={users}
                products={products}
                onNavigate={handleChangeView}
              />
            </Suspense>
          )}
          {baseView === 'ideas' && canManageAssignedTasks && (
            <Suspense fallback={<ViewFallback />}>
              <ArielIdeas />
            </Suspense>
          )}
          {baseView === 'settings' && (
            <Suspense fallback={<ViewFallback />}>
              <>
                {canManageAssignedTasks && (
                  <UserTaskManager users={users} />
                )}
                <Settings 
                  attributes={attributes} 
                  onCreateAttribute={handleCreateAttribute} 
                  onDeleteAttribute={handleDeleteAttribute} 
                  onRefreshData={loadData}
                  role={currentUser.role} 
                  users={users}
                  onUpdateUser={handleUpdateUser}
                  onCreateUser={handleCreateUser}
                  onDeleteUser={handleDeleteUser}
                  currentUser={currentUser}
                  transportes={transportes}
                  onCreateTransporte={async (name, address) => {
                    const t = await api.createTransporte(name, address);
                    setTransportes(prev => [...prev, t]);
                  }}
                  onUpdateTransporte={async (id, name, address) => {
                    const t = await api.updateTransporte(id, name, address);
                    setTransportes(prev => prev.map(x => x.id === id ? t : x));
                  }}
                  onDeleteTransporte={async (id) => {
                    await api.deleteTransporte(id);
                    setTransportes(prev => prev.filter(x => x.id !== id));
                  }}
                />
              </>
            </Suspense>
          )}
          {isOrderFormView ? (
            <Suspense fallback={<ViewFallback />}>
              <div className="flex flex-col flex-1 min-h-0 h-full w-full max-w-none">
              <CreateOrderTemplate
                products={products}
                customers={getVisibleCustomers}
                onSave={handleCreateOrder}
                onCancel={() => {
                  setEditingOrder(null);
                  setDuplicateSourceOrder(null);
                  editingOrderIdRef.current = null;
                  setCreateOrderPriceListId(null);
                  setCurrentView('orders');
                }}
                sellerId={currentUser.role === Role.CUSTOMER ? undefined : currentUser.id}
                initialOrder={editingOrder}
                duplicateFromOrder={duplicateSourceOrder}
                role={currentUser.role}
                priceLists={priceLists}
                selectedPriceListId={createOrderPriceListId}
                onPriceListChange={setCreateOrderPriceListId}
                readOnly={!!editingOrder?.invoice}
                onMatrixImportDone={handleMatrixImportDone}
                onCustomerUpdated={(updated) => {
                  setCustomers((prev) => prev.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)));
                  if (myCustomer?.id === updated.id) {
                    setMyCustomer((prev) => (prev ? { ...prev, ...updated } : null));
                  }
                }}
                onCustomerCreated={(created) => {
                  setCustomers((prev) => (prev.some((c) => c.id === created.id) ? prev : [...prev, created]));
                }}
              />
              </div>
            </Suspense>
          ) : null}
          {baseView === 'order_picking' && activePickingOrder && (
            <Suspense fallback={<ViewFallback />}>
              <OrderPicking order={activePickingOrder} products={products} currentUserId={currentUser.id} users={users} onFinishPicking={handleFinishPicking} onCancel={() => setCurrentView('orders')} />
            </Suspense>
          )}
          {baseView === 'order_assembler' && !assemblerOrderId && (
            <div className="mb-4 grid grid-cols-2 gap-1 rounded-xl bg-slate-900 border border-slate-700 p-1" role="tablist" aria-label="Qué armar">
              {([
                { id: 'wholesale', label: 'Mayoristas', view: 'order_assembler' },
                { id: 'ml', label: 'Mercado Libre', view: 'order_assembler?tab=ml' },
              ] as const).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={assemblerTab === tab.id}
                  onClick={() => setCurrentView(tab.view)}
                  className={`h-11 rounded-lg text-sm font-bold transition ${
                    assemblerTab === tab.id
                      ? tab.id === 'ml'
                        ? 'bg-yellow-400 text-slate-900'
                        : 'bg-emerald-600 text-white'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}
          {baseView === 'order_assembler' && assemblerTab === 'ml' && !assemblerOrderId && (
            <Suspense fallback={<ViewFallback />}>
              <MercadoLibreLabelScan />
            </Suspense>
          )}
          {baseView === 'order_assembler' && (assemblerTab === 'wholesale' || !!assemblerOrderId) && (
            <Suspense fallback={<ViewFallback />}>
              <OrderAssembler
                orders={orders}
                customers={customers}
                products={products}
                initialOrderId={assemblerOrderId}
                onRefresh={() => {
                  // Si falla se deja la lista como está: nunca se reemplaza por pedidos de demo.
                  api
                    .getOrdersStrict({ includeArchived: orderArchivedFilter === 'yes' })
                    .then((list) => {
                      if (list.length > 0 || orders.length === 0) setOrders(list);
                    })
                    .catch(() => {});
                }}
                onOpenOrder={(orderId) =>
                  setCurrentView(orderId ? `order_assembler?order=${encodeURIComponent(orderId)}` : 'order_assembler')
                }
                onPicked={(orderId, lines) => {
                  setOrders((prev) =>
                    prev.map((order) => {
                      if (order.id !== orderId) return order;
                      const buckets = new Map<string, number[]>();
                      for (const line of lines) {
                        const key = String(line.variantId);
                        const list = buckets.get(key) || [];
                        list.push(line.picked);
                        buckets.set(key, list);
                      }
                      return {
                        ...order,
                        items: order.items.map((item) => {
                          const list = buckets.get(String(item.variantId || ''));
                          if (!list?.length) return item;
                          return { ...item, picked: list.shift() ?? item.picked };
                        }),
                      };
                    })
                  );
                }}
                onFinish={async (orderId) => {
                  try {
                    const saved = await api.updateOrderStatusStrict(orderId, OrderStatus.PENDING_CONTROL, currentUser.id);
                    setOrders((prev) =>
                      prev.map((order) =>
                        order.id === orderId
                          ? {
                              ...order,
                              status: OrderStatus.PENDING_CONTROL,
                              pickedBy: currentUser.id,
                              ...(typeof saved?.total === 'number' ? { total: saved.total } : {}),
                            }
                          : order
                      )
                    );
                    showToast('success', 'Armado listo. El pedido pasó a control y el stock se descuenta por lo escaneado.');
                    return true;
                  } catch (error: any) {
                    showToast('error', error?.message || 'No se pudo cerrar el armado.');
                    return false;
                  }
                }}
              />
            </Suspense>
          )}
          {baseView === 'tiendanube_orders' && (
            <Suspense fallback={<ViewFallback />}>
              <TiendaNubeOrders />
            </Suspense>
          )}
          {baseView === 'bulk_invoicing' && (
            <Suspense fallback={<ViewFallback />}>
              <BulkInvoicing />
            </Suspense>
          )}
          {baseView === 'channel_margins' && (
            <Suspense fallback={<ViewFallback />}>
              <ChannelMargins />
            </Suspense>
          )}
          {baseView === COMPANY_FINANCE_VIEW && isCompanyFinanceUser(currentUser.email) && (
            <Suspense fallback={<ViewFallback />}>
              <CompanyFinance />
            </Suspense>
          )}
          {baseView === 'same_day_shipments' && (
            <Suspense fallback={<ViewFallback />}>
              <SameDayShipments />
            </Suspense>
          )}
          {baseView === 'mercadolibre_label_scan' && (
            <Suspense fallback={<ViewFallback />}>
              <MercadoLibreLabelScan />
            </Suspense>
          )}
          {(baseView === 'mercadolibre_orders' || baseView === 'mercadolibre_questions' || baseView === 'mercadolibre_reviews') && (
            <Suspense fallback={<ViewFallback />}>
              <MercadoLibreOrders
                defaultSection={
                  baseView === 'mercadolibre_questions'
                    ? 'questions'
                    : baseView === 'mercadolibre_reviews'
                      ? 'reviews'
                      : 'orders'
                }
                onSectionChange={(section) => {
                  const target =
                    section === 'questions'
                      ? 'mercadolibre_questions'
                      : section === 'reviews'
                        ? 'mercadolibre_reviews'
                        : 'mercadolibre_orders';
                  if (baseView !== target) handleChangeView(target);
                }}
              />
            </Suspense>
          )}
          {baseView === 'mercadolibre_product_ads' && (
            <Suspense fallback={<ViewFallback />}>
              <MercadoLibreProductAds />
            </Suspense>
          )}
          {baseView === MARKETING_HUB_VIEW && (
            <Suspense fallback={<ViewFallback />}>
              <MarketingHub onNavigate={handleChangeView} />
            </Suspense>
          )}
          {baseView === MARKETING_TOP_PRODUCTS_VIEW && (
            <Suspense fallback={<ViewFallback />}>
              <MarketingTopProducts />
            </Suspense>
          )}
          {baseView === MARKETING_LEADS_VIEW && (
            <Suspense fallback={<ViewFallback />}>
              <MarketingLeads />
            </Suspense>
          )}
          {baseView === META_ADS_VIEW && (
            <Suspense fallback={<ViewFallback />}>
              <MetaAdsCampaigns />
            </Suspense>
          )}
          {baseView === GOOGLE_ADS_VIEW && (
            <Suspense fallback={<ViewFallback />}>
              <GoogleAdsCampaigns />
            </Suspense>
          )}
          {baseView === 'catalogs' && (
            <Suspense fallback={<ViewFallback />}>
              <Catalogs role={currentUser.role} priceLists={priceLists} userId={currentUser.id} />
            </Suspense>
          )}
          {baseView === 'showroom_prices' && (
            <Suspense fallback={<ViewFallback />}>
              <ShowroomPriceList />
            </Suspense>
          )}
          {baseView === 'stock_sync' && (
            <Suspense fallback={<ViewFallback />}>
              <StockSync />
            </Suspense>
          )}
          {baseView === 'brazil_order' && (
            <Suspense fallback={<ViewFallback />}>
              <BrazilOrder />
            </Suspense>
          )}
          {baseView === 'despachos' && (
            <Suspense fallback={<ViewFallback />}>
              <Despachos />
            </Suspense>
          )}
          {baseView === 'repartos' && (
            <Suspense fallback={<ViewFallback />}>
              <Repartos orders={orders} customers={getVisibleCustomers} transportes={transportes} />
            </Suspense>
          )}
        </div>
      </main>

      {canManageAssignedTasks && baseView !== 'ideas' && (
        <button
          type="button"
          onClick={() => handleChangeView('ideas')}
          className={`fixed z-[60] right-4 md:right-8 ${isLinkGroupView ? 'hidden md:flex' : 'flex'} items-center gap-2 rounded-full bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold shadow-lg shadow-amber-900/40 px-3 py-2.5 md:px-4 md:py-3 touch-manipulation ${
            baseView === 'inventory'
              ? 'bottom-[calc(10.5rem+env(safe-area-inset-bottom))] md:bottom-28'
              : isLinkGroupView
                ? 'bottom-[max(1.25rem,env(safe-area-inset-bottom))] md:bottom-16'
                : 'bottom-[calc(5.75rem+env(safe-area-inset-bottom))] md:bottom-16'
          }`}
          aria-label={ideaCount != null ? `Ir a Ideas, ${ideaCount}` : 'Ir a Ideas'}
          title="Ir a Ideas"
        >
          <Lightbulb size={20} />
          <span className="hidden md:inline">Ideas</span>
          {ideaCount != null && (
            <span className="min-w-[1.35rem] h-5 px-1.5 rounded-full bg-red-600 text-white text-xs font-black inline-flex items-center justify-center leading-none">
              {ideaCount > 99 ? '99+' : ideaCount}
            </span>
          )}
        </button>
      )}

      <nav className={`md:hidden fixed bottom-0 left-0 right-0 bg-slate-900/95 border-t border-slate-800 px-2 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] z-50 flex justify-around items-stretch backdrop-blur-md ${isLinkGroupView ? 'hidden' : ''}`}>
        {mobileNavItems.map(item => {
          if (!item.roles.includes(currentUser.role)) return null;
          const isActive = baseView === item.id;
          return (
            <button 
              key={item.id}
              onClick={() => handleChangeView(item.id)}
              className={`flex flex-col items-center justify-center gap-1 min-h-[56px] flex-1 py-2 transition-colors touch-manipulation ${isActive ? 'text-blue-500' : 'text-slate-500 active:bg-slate-800/50 rounded-xl'}`}
            >
              {channelLogoForView(item.id, 22) ?? <item.icon size={22} aria-hidden />}
              <span className="text-[10px] font-medium">{item.label}</span>
            </button>
          );
        })}
        {currentUser.role !== Role.WAREHOUSE && currentUser.role !== Role.DEPOSITO && (
        <button
          onClick={() => setMobileMenuOpen(true)}
          className={`flex flex-col items-center justify-center gap-1 min-h-[56px] flex-1 py-2 transition-colors touch-manipulation text-slate-500 active:bg-slate-800/50 rounded-xl ${baseView !== 'dashboard' && baseView !== 'ideas' && !mobileNavItems.some(i => i.id === baseView) ? 'text-blue-500' : ''}`}
          aria-label="Más opciones"
        >
          <Menu size={22} aria-hidden />
          <span className="text-[10px] font-medium">Más</span>
        </button>
        )}
      </nav>

      {/* Modal: avisos de artículos sin despacho al guardar un pedido */}
      {despachoWarningsToShow && despachoWarningsToShow.length > 0 && (() => {
        const canGoToDespachos = currentUser?.role === Role.ADMIN;
        const closeModal = () => setDespachoWarningsToShow(null);
        return (
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm z-[80] flex items-center justify-center p-4"
            onClick={closeModal}
          >
            <div
              className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-lg shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="px-6 pt-6 pb-4 border-b border-slate-800">
                <div className="flex items-start gap-3">
                  <div className="shrink-0 w-10 h-10 rounded-full bg-amber-500/15 text-amber-400 flex items-center justify-center">
                    <AlertCircle size={20} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <h3 className="text-white font-bold text-lg leading-tight">Artículos sin número de despacho</h3>
                    <p className="text-slate-400 text-sm mt-1">
                      El pedido se guardó correctamente, pero algunas unidades quedaron sin despacho asignado.
                      Asignales un número en la sección Despachos para que aparezcan completas en remito y factura.
                    </p>
                  </div>
                </div>
              </div>
              <div className="px-6 py-4 max-h-[50vh] overflow-y-auto">
                <ul className="space-y-2">
                  {despachoWarningsToShow.map((w, idx) => (
                    <li
                      key={idx}
                      className="text-sm text-slate-200 bg-slate-800/60 border border-slate-700 rounded-lg px-3 py-2 leading-relaxed"
                    >
                      {w}
                    </li>
                  ))}
                </ul>
              </div>
              <div className="px-6 pb-6 pt-2 flex flex-wrap gap-3 justify-end">
                <button
                  type="button"
                  onClick={closeModal}
                  className="px-4 py-2.5 rounded-xl font-semibold text-slate-300 hover:bg-slate-800 transition"
                >
                  Cerrar
                </button>
                {canGoToDespachos && (
                  <button
                    type="button"
                    onClick={() => {
                      closeModal();
                      handleChangeView('despachos');
                    }}
                    className="px-5 py-2.5 rounded-xl font-bold bg-amber-600 hover:bg-amber-500 text-white flex items-center gap-2 transition"
                  >
                    <Ship size={18} /> Ir a Despachos
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Mobile full menu drawer */}
      {mobileMenuOpen && (
        <>
          <div className="md:hidden fixed inset-0 bg-black/60 z-[60] backdrop-blur-sm" onClick={() => setMobileMenuOpen(false)} aria-hidden />
          <div className="md:hidden fixed inset-0 z-[70] flex flex-col bg-slate-900 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] overflow-hidden">
            <div className="flex items-center justify-between p-4 border-b border-slate-800 shrink-0">
              <h2 className="text-lg font-bold text-white">Menú</h2>
              <button onClick={() => setMobileMenuOpen(false)} className="p-3 -mr-2 text-slate-400 hover:text-white rounded-xl touch-manipulation" aria-label="Cerrar">
                <span className="text-2xl leading-none">×</span>
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-4 space-y-6 touch-scroll scroll-area-ios">
              {allMobileNavSections.map(section => {
                const items = section.items.filter(i => i.roles.includes(currentUser.role));
                if (items.length === 0) return null;
                return (
                  <div key={section.title}>
                    <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-2 px-1">{section.title}</p>
                    <div className="space-y-1">
                      {items.map(item => {
                        const isActive = baseView === item.id;
                        return (
                          <button
                            key={item.id}
                            onClick={() => { handleChangeView(item.id); setMobileMenuOpen(false); }}
                            className={`w-full flex items-center gap-3 px-4 py-3.5 rounded-xl text-left touch-manipulation min-h-[48px] ${isActive ? 'bg-blue-600 text-white' : 'bg-slate-800/50 text-slate-200 hover:bg-slate-700/50'}`}
                          >
                            {channelLogoForView(item.id, 20) ?? <item.icon size={20} />}
                            <span className="font-medium">{item.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="shrink-0 p-4 pt-0 border-t border-slate-800">
              <button
                onClick={() => { handleLogout(); setMobileMenuOpen(false); }}
                className="w-full flex items-center justify-center gap-2 py-3.5 rounded-xl text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition-colors touch-manipulation min-h-[48px] font-medium"
              >
                <LogOut size={20} />
                Cerrar sesión
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};

export default App;
