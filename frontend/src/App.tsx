import React, { useState, useEffect, useRef, Suspense, lazy } from 'react';
import { Routes, Route, Navigate, useNavigate, useLocation, Link } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { useAuth } from './auth/AuthContext.js';
import { Navbar } from './components/Navbar.js';
import { Modal } from './components/Modal.js';
import { formatPeso } from './utils/currency.js';
import { CustomerNavbar } from './components/CustomerNavbar.js';
import { Sidebar } from './components/Sidebar.js';
import { LoginPage } from './pages/LoginPage.js';
import { VerifyEmailPromptPage } from './pages/VerifyEmailPromptPage.js';
import { VerifyEmailCompletePage } from './pages/VerifyEmailCompletePage.js';
import { ForgotPasswordPage } from './pages/ForgotPasswordPage.js';
import { ResetPasswordCompletePage } from './pages/ResetPasswordCompletePage.js';
import { ProductsPage } from './pages/ProductsPage.js';
import { OrdersPage } from './pages/OrdersPage.js';
import { RequireAuth, RequireRole, PageLoadingSpinner } from './components/RouteGuards.js';
import { useCreateOrder } from './api/client.js';
import { resolver } from './api/multiServerResolver.js';
import { TermsPrivacyModal } from './components/TermsPrivacyModal.js';
import { getFriendlyErrorMessage } from './utils/orderLabels.js';
import { isCapacitorApp } from './utils/platform.js';
import { ShoppingCart, X, Plus, Minus, Droplet, AlertTriangle, Sparkles, RefreshCw, MapPin, CheckCircle2 } from 'lucide-react';
import {
  initAppUpdater,
  restartApp,
  useUpdaterState,
  dismissUpdaterMessage,
  dismissTransientUpdaterState,
  dismissUpdatedToast
} from './services/updater.js';
import type { PinnedDeliveryLocation } from './components/DeliveryLocationModal.js';

// Code-split modals and admin pages with React.lazy
const DeliveryLocationModal = lazy(() => import('./components/DeliveryLocationModal.js').then((m) => ({ default: m.DeliveryLocationModal })));

// Code-split admin pages with React.lazy
const DashboardPage = lazy(() => import('./pages/DashboardPage.js').then((m) => ({ default: m.DashboardPage })));
const SalesPage = lazy(() => import('./pages/SalesPage.js').then((m) => ({ default: m.SalesPage })));
const InventoryPage = lazy(() => import('./pages/InventoryPage.js').then((m) => ({ default: m.InventoryPage })));
const AdminProductsPage = lazy(() => import('./pages/AdminProductsPage.js').then((m) => ({ default: m.AdminProductsPage })));
const ReportsPage = lazy(() => import('./pages/ReportsPage.js').then((m) => ({ default: m.ReportsPage })));
const UsersPage = lazy(() => import('./pages/UsersPage.js').then((m) => ({ default: m.UsersPage })));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage.js').then((m) => ({ default: m.NotFoundPage })));

// Helper component preserving query strings and hash parameters on legacy alias redirections
const PreserveQueryRedirect: React.FC<{ to: string }> = ({ to }) => {
  const location = useLocation();
  return <Navigate to={{ pathname: to, search: location.search, hash: location.hash }} replace />;
};

interface CartItem {
  id: number;
  name: string;
  sku: string;
  price: number;
  qty: number;
}

export const App: React.FC = () => {
  const { user, role, isLoading } = useAuth();
  const isAdmin = role === 'Administrator';
  const navigate = useNavigate();
  const location = useLocation();
  const createOrderMutation = useCreateOrder();

  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [fulfillment, setFulfillment] = useState<'PICKUP' | 'DELIVERY'>('PICKUP');
  const [address, setAddress] = useState('');
  const [deliveryLocation, setDeliveryLocation] = useState<PinnedDeliveryLocation | null>(null);
  const [isMapModalOpen, setIsMapModalOpen] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'E_WALLET'>('E_WALLET');
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [showSplash, setShowSplash] = useState(true);
  const [isConsentModalOpen, setIsConsentModalOpen] = useState(false);
  const [isSubmittingConsent, setIsSubmittingConsent] = useState(false);
  const [updateReady, setUpdateReady] = useState<{ version: string; releaseNotes?: string; mandatory: boolean } | null>(null);
  const [nativeUpgradeRequired, setNativeUpgradeRequired] = useState<{ minNativeVersion: number; downloadUrl: string } | null>(null);
  const updater = useUpdaterState();
  const prevPathRef = useRef(location.pathname);

  useEffect(() => {
    if (prevPathRef.current !== location.pathname) {
      prevPathRef.current = location.pathname;
      dismissTransientUpdaterState();
    }
  }, [location.pathname]);

  useEffect(() => {
    initAppUpdater();

    const onUpdateReady = (e: any) => {
      setUpdateReady(e.detail);
    };
    const onNativeUpgradeReq = (e: any) => {
      setNativeUpgradeRequired(e.detail);
    };

    window.addEventListener('aqualicious:update-ready', onUpdateReady);
    window.addEventListener('aqualicious:native-upgrade-required', onNativeUpgradeReq);

    return () => {
      window.removeEventListener('aqualicious:update-ready', onUpdateReady);
      window.removeEventListener('aqualicious:native-upgrade-required', onNativeUpgradeReq);
    };
  }, []);

  useEffect(() => {
    const onConsentReq = () => setIsConsentModalOpen(true);
    const onOpenMap = () => setIsMapModalOpen(true);
    window.addEventListener('aqualicious:consent-required', onConsentReq);
    window.addEventListener('aqualicious:open-delivery-map', onOpenMap);
    return () => {
      window.removeEventListener('aqualicious:consent-required', onConsentReq);
      window.removeEventListener('aqualicious:open-delivery-map', onOpenMap);
    };
  }, []);

  // Detach splash screen after initial mount
  useEffect(() => {
    const timer = setTimeout(() => {
      setShowSplash(false);
    }, 400);
    return () => clearTimeout(timer);
  }, []);

  // Lock body scroll when cart drawer is open to prevent background scrolling & layout shifts
  useEffect(() => {
    if (!isCartOpen) return;
    const originalOverflow = document.body.style.overflow;
    const originalPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }
    return () => {
      document.body.style.overflow = originalOverflow;
      document.body.style.paddingRight = originalPaddingRight;
    };
  }, [isCartOpen]);

  // Capacitor and Android hardware back button handling
  useEffect(() => {
    const isAuthRoute = (path: string) => {
      const p = path.toLowerCase();
      return p === '/login' || p === '/register' || p === '/forgot-password' || p === '/reset-password';
    };

    const handleBackButton = (e: Event) => {
      if (isCartOpen) {
        e.preventDefault();
        setIsCartOpen(false);
      } else if (isSidebarOpen) {
        e.preventDefault();
        setIsSidebarOpen(false);
      } else if (isAuthRoute(location.pathname)) {
        e.preventDefault();
        navigate('/');
      }
    };

    document.addEventListener('backbutton', handleBackButton);

    const capApp = (window as any).Capacitor?.Plugins?.App;
    let capHandle: any = null;
    if (capApp?.addListener) {
      capApp.addListener('backButton', ({ canGoBack }: { canGoBack?: boolean }) => {
        if (isCartOpen) {
          setIsCartOpen(false);
        } else if (isSidebarOpen) {
          setIsSidebarOpen(false);
        } else if (isAuthRoute(location.pathname)) {
          navigate('/');
        } else if (canGoBack && location.pathname !== '/') {
          window.history.back();
        } else {
          capApp.exitApp?.();
        }
      }).then((h: any) => {
        capHandle = h;
      }).catch(() => {});
    }

    return () => {
      document.removeEventListener('backbutton', handleBackButton);
      if (capHandle?.remove) {
        capHandle.remove();
      }
    };
  }, [isCartOpen, isSidebarOpen, location.pathname, navigate]);

  const addToCart = (product: any, quantity: number = 1) => {
    const qtyToAdd = Math.max(1, quantity || 1);
    setCart((prev) => {
      const existing = prev.find((i) => i.id === product.id);
      if (existing) {
        return prev.map((i) => (i.id === product.id ? { ...i, qty: i.qty + qtyToAdd } : i));
      }
      return [
        ...prev,
        {
          id: product.id,
          name: product.name,
          sku: product.sku,
          price: Number(product.selling_price),
          qty: qtyToAdd
        }
      ];
    });
    setIsCartOpen(true);
  };

  const updateCartQty = (id: number, delta: number) => {
    setCart((prev) =>
      prev
        .map((i) => (i.id === id ? { ...i, qty: Math.max(0, i.qty + delta) } : i))
        .filter((i) => i.qty > 0)
    );
  };

  const cartTotal = cart.reduce((sum, item) => sum + item.price * item.qty, 0);

  const handleFulfillmentChange = (nextFulfillment: 'PICKUP' | 'DELIVERY') => {
    setFulfillment(nextFulfillment);
    setCheckoutError(null);
    if (nextFulfillment === 'PICKUP') {
      setPaymentMethod('E_WALLET');
    }
  };

  const handleConfirmLocation = (loc: PinnedDeliveryLocation) => {
    setDeliveryLocation(loc);
    const formatted = `${loc.street}, ${loc.barangay}, Angeles City, Pampanga (Landmark: ${loc.landmark})${loc.contact ? ` [Contact: ${loc.contact}]` : ''}`;
    setAddress(formatted);
    setIsMapModalOpen(false);
    setCheckoutError(null);
  };

  const handleMobileCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    setCheckoutError(null);
    if (!user) {
      setIsCartOpen(false);
      navigate('/login', { state: { from: location } });
      return;
    }

    if (cart.length === 0) return;

    if (fulfillment === 'DELIVERY' && !deliveryLocation) {
      setCheckoutError('Please pin your delivery location on the map (Angeles City only) before placing your order.');
      setIsMapModalOpen(true);
      return;
    }

    const effectiveMethod: 'CASH' | 'E_WALLET' = fulfillment === 'PICKUP' ? 'E_WALLET' : paymentMethod;

    try {
      await createOrderMutation.mutateAsync({
        items: cart.map((i) => ({ product_id: i.id, qty: i.qty })),
        fulfillment,
        address: fulfillment === 'DELIVERY' ? address : undefined,
        delivery_lat: fulfillment === 'DELIVERY' && deliveryLocation ? deliveryLocation.lat : undefined,
        delivery_lng: fulfillment === 'DELIVERY' && deliveryLocation ? deliveryLocation.lng : undefined,
        delivery_street: fulfillment === 'DELIVERY' && deliveryLocation ? deliveryLocation.street : undefined,
        delivery_barangay: fulfillment === 'DELIVERY' && deliveryLocation ? deliveryLocation.barangay : undefined,
        delivery_landmark: fulfillment === 'DELIVERY' && deliveryLocation ? deliveryLocation.landmark : undefined,
        delivery_contact: fulfillment === 'DELIVERY' && deliveryLocation ? deliveryLocation.contact : undefined,
        coords: fulfillment === 'DELIVERY' && deliveryLocation ? { lat: deliveryLocation.lat, lng: deliveryLocation.lng } : undefined,
        method: effectiveMethod,
        expected_total: cartTotal.toFixed(2),
        request_key: crypto.randomUUID()
      });

      setCart([]);
      setDeliveryLocation(null);
      setAddress('');
      setIsCartOpen(false);
      navigate('/orders');
    } catch (err: any) {
      if (err.code === 'CONSENT_REQUIRED' || (err.status === 403 && err.message?.includes('Consent'))) {
        setIsConsentModalOpen(true);
        return;
      }
      setCheckoutError(getFriendlyErrorMessage(err));
    }
  };

  const path = location.pathname.toLowerCase();
  const isAuthPage =
    path === '/login' ||
    path === '/register' ||
    path.startsWith('/verify-email') ||
    path.startsWith('/forgot-password') ||
    path.startsWith('/reset-password-complete');
  const isCapacitor = isCapacitorApp();
  const isHomePage = path === '/' || path === '/index.html' || path === '/products' || path === '/products.html';
  const showAdminLayout = !isCapacitor && !isAuthPage && !isHomePage && isAdmin;

  return (
    <div className="min-h-screen font-sans">
      {/* Mobile Splash Screen matching legacy selector */}
      {showSplash && (
        <div id="splash" className="fixed inset-0 z-[1000] bg-[#162e43] text-white flex flex-col items-center justify-center gap-4">
          <svg className="w-16 h-20" viewBox="0 0 24 30">
            <path fill="#2ca9da" d="M12 0C8 6 2 11 2 18a10 10 0 0020 0C22 11 16 6 12 0z" />
          </svg>
          <h1 className="text-xl font-black tracking-widest">AQUALICIOUS</h1>
        </div>
      )}

      {/* Top Mobile Bar for Admin when in Admin Layout (cart button removed for Admin) */}
      {showAdminLayout && (
        <div className="mobile-top lg:hidden flex items-center justify-between px-4 py-2.5 bg-white border-b border-gray-200 sticky top-0 z-30 shadow-xs">
          <button
            onClick={() => setIsSidebarOpen(true)}
            className="p-1 rounded-md text-gray-700 hover:bg-gray-100"
            aria-label="Toggle navigation menu"
          >
            <Droplet className="w-6 h-6 text-[#1565c0] fill-[#1565c0]" />
          </button>
          <span className="font-serif font-bold text-[#0b3d91] text-base tracking-tight">AquaLicious</span>
          <div className="w-6" />
        </div>
      )}

      {/* Unified Storefront Header (CustomerNavbar) - Rendered on Home Page and Customer Pages */}
      {!isAuthPage && !showAdminLayout && (
        <CustomerNavbar
          cartCount={cart.reduce((s, i) => s + i.qty, 0)}
          onOpenCart={() => setIsCartOpen(true)}
        />
      )}

      <div className={showAdminLayout ? 'layout' : 'min-h-screen'}>
        {showAdminLayout && (
          <Sidebar isOpen={isSidebarOpen} onClose={() => setIsSidebarOpen(false)} />
        )}
        <div className={showAdminLayout ? 'main' : (!isAuthPage ? 'pt-[calc(4rem+var(--sat))]' : 'min-h-screen')}>
          {showAdminLayout && (
            <Navbar
              onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
            />
          )}
          <Suspense fallback={<PageLoadingSpinner />}>
            <Routes>
              {/* CANONICAL CLEAN ROUTES */}

              {/* 1. Home / Products Catalog: Signed-in Admin immediately redirected to /dashboard on Web */}
              <Route
                path="/"
                element={
                  isLoading ? (
                    <PageLoadingSpinner />
                  ) : (!isCapacitor && isAdmin) ? (
                    <Navigate to="/dashboard" replace />
                  ) : (
                    <ProductsPage onAddToCart={addToCart} />
                  )
                }
              />

              {/* 2. Authentication Flow (Unified Auth Card for Login & Register) */}
              <Route path="/login" element={<LoginPage />} />
              <Route path="/register" element={<LoginPage />} />
              <Route path="/verify-email" element={<VerifyEmailPromptPage />} />
              <Route path="/verify-email-complete" element={<VerifyEmailCompletePage />} />
              <Route path="/forgot-password" element={<ForgotPasswordPage />} />
              <Route path="/reset-password-complete" element={<ResetPasswordCompletePage />} />

              {/* 3. Orders: Accessible to all authenticated users (Customer, Admin) */}
              <Route path="/orders" element={<RequireAuth><OrdersPage /></RequireAuth>} />

              {/* 4. Administrative Routes (Admin Only on Web, Redirected to / on Mobile App) */}
              <Route
                path="/dashboard"
                element={
                  isCapacitor ? (
                    <Navigate to="/" replace />
                  ) : (
                    <RequireRole allowedRoles={['Administrator']}><DashboardPage /></RequireRole>
                  )
                }
              />
              <Route
                path="/sales"
                element={
                  isCapacitor ? (
                    <Navigate to="/" replace />
                  ) : (
                    <RequireRole allowedRoles={['Administrator']}><SalesPage /></RequireRole>
                  )
                }
              />
              <Route
                path="/inventory"
                element={
                  isCapacitor ? (
                    <Navigate to="/" replace />
                  ) : (
                    <RequireRole allowedRoles={['Administrator']}><InventoryPage /></RequireRole>
                  )
                }
              />
              <Route
                path="/admin/products"
                element={
                  isCapacitor ? (
                    <Navigate to="/" replace />
                  ) : (
                    <RequireRole allowedRoles={['Administrator']}><AdminProductsPage /></RequireRole>
                  )
                }
              />
              <Route
                path="/reports"
                element={
                  isCapacitor ? (
                    <Navigate to="/" replace />
                  ) : (
                    <RequireRole allowedRoles={['Administrator']}><ReportsPage /></RequireRole>
                  )
                }
              />
              <Route
                path="/users"
                element={
                  isCapacitor ? (
                    <Navigate to="/" replace />
                  ) : (
                    <RequireRole allowedRoles={['Administrator']} fallbackPath="/"><UsersPage /></RequireRole>
                  )
                }
              />

              {/* CLIENT-SIDE FALLBACK ALIAS REDIRECTS (FOR HASHROUTER & LEGACY BOOKMARKS) */}
              <Route path="/index.html" element={<PreserveQueryRedirect to="/" />} />
              <Route path="/products" element={<PreserveQueryRedirect to="/" />} />
              <Route path="/products.html" element={<PreserveQueryRedirect to="/" />} />
              <Route path="/frontend/pages/products.html" element={<PreserveQueryRedirect to="/" />} />

              <Route path="/admin/products.html" element={<PreserveQueryRedirect to="/admin/products" />} />
              <Route path="/frontend/pages/admin/products.html" element={<PreserveQueryRedirect to="/admin/products" />} />

              <Route path="/login.html" element={<PreserveQueryRedirect to="/login" />} />
              <Route path="/frontend/pages/login.html" element={<PreserveQueryRedirect to="/login" />} />

              <Route path="/register.html" element={<PreserveQueryRedirect to="/register" />} />
              <Route path="/frontend/pages/register.html" element={<PreserveQueryRedirect to="/register" />} />

              <Route path="/verify-email.html" element={<PreserveQueryRedirect to="/verify-email" />} />
              <Route path="/frontend/pages/verify-email.html" element={<PreserveQueryRedirect to="/verify-email" />} />

              <Route path="/verify-email-complete.html" element={<PreserveQueryRedirect to="/verify-email-complete" />} />
              <Route path="/frontend/pages/verify-email-complete.html" element={<PreserveQueryRedirect to="/verify-email-complete" />} />

              <Route path="/forgot-password.html" element={<PreserveQueryRedirect to="/forgot-password" />} />
              <Route path="/frontend/pages/forgot-password.html" element={<PreserveQueryRedirect to="/forgot-password" />} />

              <Route path="/reset-password-complete.html" element={<PreserveQueryRedirect to="/reset-password-complete" />} />
              <Route path="/frontend/pages/reset-password-complete.html" element={<PreserveQueryRedirect to="/reset-password-complete" />} />

              <Route path="/dashboard.html" element={<PreserveQueryRedirect to="/dashboard" />} />
              <Route path="/frontend/pages/dashboard.html" element={<PreserveQueryRedirect to="/dashboard" />} />

              <Route path="/sales.html" element={<PreserveQueryRedirect to="/sales" />} />
              <Route path="/frontend/pages/sales.html" element={<PreserveQueryRedirect to="/sales" />} />

              <Route path="/inventory.html" element={<PreserveQueryRedirect to="/inventory" />} />
              <Route path="/frontend/pages/inventory.html" element={<PreserveQueryRedirect to="/inventory" />} />

              <Route path="/orders.html" element={<PreserveQueryRedirect to="/orders" />} />
              <Route path="/frontend/pages/orders.html" element={<PreserveQueryRedirect to="/orders" />} />

              <Route path="/reports.html" element={<PreserveQueryRedirect to="/reports" />} />
              <Route path="/frontend/pages/reports.html" element={<PreserveQueryRedirect to="/reports" />} />

              <Route path="/users.html" element={<PreserveQueryRedirect to="/users" />} />
              <Route path="/frontend/pages/users.html" element={<PreserveQueryRedirect to="/users" />} />

              {/* Catch-all 404 / Unknown route handler (renders branded 404 for all users) */}
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </Suspense>
        </div>
      </div>

      {/* Cart Drawer for Mobile and Web Customers */}
      {user && isCartOpen && typeof document !== 'undefined' && createPortal(
        <div className="fixed inset-0 z-[1000] overflow-hidden flex justify-end">
          <div
            className="fixed inset-0 aq-drawer-backdrop"
            onClick={() => setIsCartOpen(false)}
          />
          <div
            className="relative w-full max-w-md bg-white shadow-2xl flex flex-col h-full z-[1001] animate-in slide-in-from-right duration-200"
            style={{
              paddingTop: 'var(--safe-top)',
              paddingBottom: 'var(--safe-bottom)'
            }}
          >
            <div className="p-4 bg-[#0b3d91] text-white flex justify-between items-center shadow-md">
              <div className="flex items-center gap-2">
                <ShoppingCart className="w-5 h-5 text-[#90caf9]" />
                <h3 className="font-bold text-base">Your Water Cart</h3>
              </div>
              <button
                onClick={() => setIsCartOpen(false)}
                className="text-white/80 hover:text-white p-1 rounded-md"
                aria-label="Close cart"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 divide-y divide-gray-100">
              {cart.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center p-6 text-gray-400">
                  <ShoppingCart className="w-12 h-12 mb-3 stroke-1 text-gray-300" />
                  <p className="font-semibold text-sm text-gray-600">Your cart is empty</p>
                  <p className="text-xs mt-1">Browse our products and add mineral water to get started.</p>
                </div>
              ) : (
                cart.map((item) => (
                  <div key={item.id} className="py-3 flex justify-between items-center">
                    <div>
                      <h4 className="font-semibold text-sm text-gray-800">{item.name}</h4>
                      <p className="text-xs text-[#1565c0] font-bold mt-0.5">{formatPeso(item.price)}</p>
                    </div>
                    <div className="flex items-center gap-2 border border-gray-200 rounded-lg p-1 bg-gray-50">
                      <button
                        onClick={() => updateCartQty(item.id, -1)}
                        className="w-6 h-6 rounded flex items-center justify-center text-gray-600 hover:bg-white transition-colors"
                        aria-label="Decrease quantity"
                      >
                        <Minus className="w-3 h-3" />
                      </button>
                      <span className="text-xs font-bold w-6 text-center">{item.qty}</span>
                      <button
                        onClick={() => updateCartQty(item.id, 1)}
                        className="w-6 h-6 rounded flex items-center justify-center text-gray-600 hover:bg-white transition-colors"
                        aria-label="Increase quantity"
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {cart.length > 0 && (
              <form onSubmit={handleMobileCheckout} className="p-4 bg-gray-50 border-t border-gray-200 space-y-3">
                <div className="flex justify-between items-center text-sm font-bold text-gray-900 border-b border-gray-200 pb-2">
                  <span>Total Amount:</span>
                  <span className="text-[#1565c0] text-base">{formatPeso(cartTotal)}</span>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-gray-600 uppercase tracking-wider">Fulfillment Method</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => handleFulfillmentChange('PICKUP')}
                      className={`py-2 min-h-[42px] text-xs font-bold rounded-lg border transition-all ${
                        fulfillment === 'PICKUP'
                          ? 'bg-[#1565c0] text-white border-[#1565c0] shadow-sm'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      Pickup at Station
                    </button>
                    <button
                      type="button"
                      onClick={() => handleFulfillmentChange('DELIVERY')}
                      className={`py-2 min-h-[42px] text-xs font-bold rounded-lg border transition-all ${
                        fulfillment === 'DELIVERY'
                          ? 'bg-[#1565c0] text-white border-[#1565c0] shadow-sm'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      Station Delivery
                    </button>
                  </div>
                </div>

                {fulfillment === 'DELIVERY' && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-[11px] font-bold text-gray-600 uppercase tracking-wider">
                        Delivery Pin & Address *
                      </label>
                      <button
                        type="button"
                        onClick={() => setIsMapModalOpen(true)}
                        className="text-[11px] font-bold text-[#1565c0] hover:underline flex items-center gap-1"
                      >
                        <MapPin className="w-3.5 h-3.5" />
                        {deliveryLocation ? 'Change Pin' : 'Pin on Map'}
                      </button>
                    </div>

                    {deliveryLocation ? (
                      <div className="p-2.5 bg-blue-50/70 border border-blue-200 rounded-xl space-y-1 text-xs">
                        <div className="flex items-start gap-2">
                          <MapPin className="w-4 h-4 text-[#1565c0] shrink-0 mt-0.5" />
                          <div className="flex-1">
                            <div className="font-bold text-[#0b3d91]">
                              {deliveryLocation.street}, {deliveryLocation.barangay}
                            </div>
                            <div className="text-[11px] text-slate-600">
                              Angeles City, Pampanga · Landmark: {deliveryLocation.landmark}
                            </div>
                            {deliveryLocation.contact && (
                              <div className="text-[10px] text-slate-500 font-medium mt-0.5">
                                Contact: {deliveryLocation.contact}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setIsMapModalOpen(true)}
                        className="w-full py-3 px-4 border-2 border-dashed border-[#90caf9] bg-[#f0f7ff] hover:bg-[#e3f2fd] rounded-xl text-xs font-bold text-[#1565c0] flex items-center justify-center gap-2 transition-all cursor-pointer"
                      >
                        <MapPin className="w-4 h-4 text-[#1565c0]" />
                        <span>Pin Delivery Location (Angeles City Only)</span>
                      </button>
                    )}
                  </div>
                )}

                <div className="space-y-1.5">
                  <span id="cart-payment-method-label" className="block text-[11px] font-bold text-gray-600 uppercase tracking-wider">
                    Payment Method
                  </span>
                  <div
                    role="radiogroup"
                    aria-labelledby="cart-payment-method-label"
                    aria-describedby={fulfillment === 'PICKUP' ? 'pickup-ewallet-note' : undefined}
                    className="grid grid-cols-2 gap-2"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={paymentMethod === 'E_WALLET'}
                      onClick={() => {
                        setPaymentMethod('E_WALLET');
                        setCheckoutError(null);
                      }}
                      className={`min-h-[44px] px-3 py-2 text-left rounded-lg border transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1565c0] ${
                        paymentMethod === 'E_WALLET'
                          ? 'bg-[#1565c0] text-white border-[#1565c0] shadow-sm'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      <div className="text-xs font-bold">E-Wallet</div>
                      <div className={`text-[10px] ${paymentMethod === 'E_WALLET' ? 'text-blue-100' : 'text-gray-500'}`}>
                        GCash / Maya QR
                      </div>
                    </button>

                    <button
                      type="button"
                      role="radio"
                      aria-checked={paymentMethod === 'CASH'}
                      aria-disabled={fulfillment === 'PICKUP'}
                      disabled={fulfillment === 'PICKUP'}
                      onClick={() => {
                        if (fulfillment === 'PICKUP') return;
                        setPaymentMethod('CASH');
                        setCheckoutError(null);
                      }}
                      className={`min-h-[44px] px-3 py-2 text-left rounded-lg border transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1565c0] ${
                        fulfillment === 'PICKUP'
                          ? 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed opacity-70'
                          : paymentMethod === 'CASH'
                          ? 'bg-[#1565c0] text-white border-[#1565c0] shadow-sm cursor-pointer'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50 cursor-pointer'
                      }`}
                    >
                      <div className="text-xs font-bold">Cash</div>
                      <div
                        className={`text-[10px] ${
                          fulfillment === 'PICKUP'
                            ? 'text-gray-400'
                            : paymentMethod === 'CASH'
                            ? 'text-blue-100'
                            : 'text-gray-500'
                        }`}
                      >
                        {fulfillment === 'PICKUP' ? 'Delivery only' : 'Pay on delivery'}
                      </div>
                    </button>
                  </div>

                  {fulfillment === 'PICKUP' && (
                    <p id="pickup-ewallet-note" className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 font-medium">
                      Station pickup orders require E-Wallet payment (GCash / Maya). Cash is available for Delivery only.
                    </p>
                  )}
                </div>

                {checkoutError && (
                  <div
                    role="alert"
                    className="p-2.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg font-medium flex items-start gap-2"
                  >
                    <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 mt-0.5" />
                    <span>{checkoutError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={createOrderMutation.isPending}
                  className="btn btn-primary w-full py-2.5 min-h-[44px] font-bold shadow-md flex items-center justify-center gap-2 text-sm"
                >
                  {createOrderMutation.isPending ? 'Placing Order...' : `Place Order (${formatPeso(cartTotal)})`}
                </button>
              </form>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* Mandatory Terms & Data Privacy Act Consent Modal */}
      <TermsPrivacyModal
        isOpen={isConsentModalOpen}
        onClose={() => setIsConsentModalOpen(false)}
        submitLabel="I Agree & Continue"
        onAccept={async () => {
          setIsSubmittingConsent(true);
          try {
            await resolver.request('/api/auth/consent', {
              method: 'POST',
              data: { consent: true, termsVersion: '2026-v1.0' }
            });
            setIsConsentModalOpen(false);
            if (cart.length > 0) {
              await createOrderMutation.mutateAsync({
                items: cart.map((i) => ({ product_id: i.id, qty: i.qty })),
                fulfillment,
                address: fulfillment === 'DELIVERY' ? address : undefined,
                method: fulfillment === 'PICKUP' ? 'E_WALLET' : paymentMethod,
                expected_total: cartTotal.toFixed(2),
                request_key: crypto.randomUUID()
              });
              setCart([]);
              setIsCartOpen(false);
              navigate('/orders');
            }
          } catch (consentErr: any) {
            setCheckoutError(getFriendlyErrorMessage(consentErr));
          } finally {
            setIsSubmittingConsent(false);
          }
        }}
        isSubmitting={isSubmittingConsent}
      />

      {/* Lazy-Loaded Delivery Location Map Modal */}
      {isMapModalOpen && (
        <Suspense fallback={null}>
          <DeliveryLocationModal
            isOpen={isMapModalOpen}
            onClose={() => setIsMapModalOpen(false)}
            onConfirm={handleConfirmLocation}
            initialLocation={deliveryLocation}
          />
        </Suspense>
      )}

      {/* Non-Blocking OTA Update Notification Banner */}
      {(updateReady || (!updater.dismissed && updater.phase === 'ready' && updater.readyBundle)) && (() => {
        const ready = updateReady || updater.readyBundle!;
        return (
          <div
            className="fixed left-4 right-4 md:left-auto md:right-6 md:w-96 z-[1200] p-4 bg-[#0b3d91] text-white rounded-2xl shadow-2xl border border-blue-400/30 flex items-start gap-3 animate-in slide-in-from-bottom-3 duration-200"
            style={{ bottom: 'calc(1rem + var(--safe-bottom))' }}
          >
            <Sparkles className="w-5 h-5 text-amber-300 flex-shrink-0 mt-0.5" />
            <div className="flex-1 text-xs">
              <div className="font-bold text-sm">Update Ready (v{ready.version})</div>
              <p className="text-blue-100 text-[11px] mt-0.5">
                {ready.releaseNotes || 'A new update was downloaded. Restart now to apply.'}
              </p>
              <div className="flex gap-2 mt-2.5">
                <button
                  onClick={() => restartApp()}
                  className="px-3 py-1.5 bg-white text-[#0b3d91] font-bold rounded-lg text-xs hover:bg-blue-50 transition-colors flex items-center gap-1 shadow-xs"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Restart Now
                </button>
                {!ready.mandatory && (
                  <button
                    onClick={() => {
                      setUpdateReady(null);
                      dismissUpdaterMessage();
                    }}
                    className="px-2.5 py-1.5 text-blue-200 hover:text-white text-xs font-semibold"
                  >
                    Later
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Persistent Updater Toast when Drawer is Closed */}
      {!updater.drawerOpen &&
        updater.isManual &&
        !updater.dismissed &&
        updater.phase !== 'idle' &&
        updater.phase !== 'ready' &&
        updater.phase !== 'native_update_required' &&
        updater.message &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="status"
            aria-live="polite"
            data-testid="updater-toast"
            className={`fixed left-4 right-4 md:left-auto md:right-6 md:w-96 z-[1200] p-3.5 rounded-2xl shadow-2xl border flex items-start gap-3 text-xs ${
              updater.phase === 'error'
                ? 'bg-rose-900 text-white border-rose-700'
                : updater.phase === 'up_to_date'
                ? 'bg-emerald-900 text-white border-emerald-700'
                : 'bg-[#0b3d91] text-white border-blue-500/40'
            }`}
            style={{ bottom: 'calc(1rem + var(--safe-bottom))' }}
          >
            <div className="flex-1 space-y-1">
              <div className="font-semibold leading-snug">{updater.message}</div>
              <div className="flex items-center gap-3 pt-0.5">
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new CustomEvent('aqualicious:open-diagnostics'))}
                  className="underline font-bold text-white/90 hover:text-white"
                >
                  Details
                </button>
              </div>
            </div>
            {updater.phase !== 'checking' && updater.phase !== 'downloading' && updater.phase !== 'restarting' && (
              <button
                type="button"
                onClick={() => dismissUpdaterMessage()}
                aria-label="Dismiss updater toast"
                className="text-white/75 hover:text-white p-0.5 shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>,
          document.body
        )}

      {/* One-Time Post-Restart Update Confirmation Toast */}
      {updater.updatedToastVersion &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="status"
            aria-live="polite"
            data-testid="post-update-toast"
            className="fixed left-4 right-4 md:left-auto md:right-6 md:w-96 z-[1200] p-3.5 bg-emerald-800 text-white rounded-2xl shadow-2xl border border-emerald-600 flex items-center gap-3 text-xs"
            style={{ bottom: 'calc(5rem + var(--safe-bottom))' }}
          >
            <CheckCircle2 className="w-5 h-5 text-emerald-200 shrink-0" />
            <span className="flex-1 font-bold">Updated to version {updater.updatedToastVersion}</span>
            <button
              type="button"
              onClick={() => dismissUpdatedToast()}
              aria-label="Dismiss post-update toast"
              className="text-white/80 hover:text-white p-0.5 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>,
          document.body
        )}

      {/* Blocking Native Version Upgrade Screen */}
      <Modal
        isOpen={Boolean(nativeUpgradeRequired)}
        hideCloseButton
        closeOnBackdrop={false}
        closeOnEsc={false}
        size="md"
        title="App Update Required"
        icon={
          <div className="w-9 h-9 bg-amber-100 text-amber-700 rounded-full flex items-center justify-center">
            <AlertTriangle className="w-5 h-5" />
          </div>
        }
        bodyClassName="text-center space-y-4"
      >
        {nativeUpgradeRequired && (
          <>
            <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
              This version of the AquaLicious mobile app is no longer supported. Please download and install the latest official APK to continue.
            </p>
            <a
              href={nativeUpgradeRequired.downloadUrl}
              target="_blank"
              rel="noreferrer"
              className="btn btn-primary w-full text-xs font-bold py-2.5 rounded-xl block"
            >
              Download Latest App
            </a>
          </>
        )}
      </Modal>
    </div>
  );
};
