import React, { createContext, useContext, useState, useEffect } from 'react';
import { AuthProfile, loginUser, registerCustomer, logoutUser, onFirebaseIdTokenChanged } from './firebase.js';
import { resolver } from '../api/multiServerResolver.js';
import { TERMS_VERSION } from '../constants/terms.js';
import { isCapacitorApp } from '../utils/platform.js';

interface AuthContextType {
  user: AuthProfile | null;
  role: 'Administrator' | 'Customer' | null;
  token: string | null;
  isLoading: boolean;
  login: (u: string, p: string) => Promise<AuthProfile>;
  register: (name: string, u: string, p: string, consent?: boolean, termsVersion?: string, email?: string) => Promise<AuthProfile>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<AuthProfile | null>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthProfile | null>(null);
  const [token, setToken] = useState<string | null>(resolver.getToken() || null);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  const refreshProfile = async (): Promise<AuthProfile | null> => {
    if (!resolver.getToken()) {
      setUser(null);
      setToken(null);
      setIsLoading(false);
      return null;
    }

    try {
      const profile = await resolver.request<AuthProfile>('/api/auth');
      // Product Rule: inside Capacitor Android app, only Customers can sign in or use the app
      if (isCapacitorApp() && profile?.role === 'Administrator') {
        await logoutUser().catch(() => {});
        resolver.setToken('');
        setUser(null);
        setToken(null);
        sessionStorage.setItem(
          'aq_auth_notice',
          'This app is for customers. Please sign in on the website to use the admin dashboard.'
        );
        return null;
      }
      setUser(profile);
      setToken(resolver.getToken());
      return profile;
    } catch (err) {
      console.warn('Failed to load profile, clearing token:', err);
      resolver.setToken('');
      setUser(null);
      setToken(null);
      return null;
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    refreshProfile();

    // Re-verify profile when app resumes from background or becomes visible
    const handleResume = () => {
      if (document.visibilityState === 'visible') {
        refreshProfile();
      }
    };
    document.addEventListener('visibilitychange', handleResume);

    let appStateHandle: any = null;
    if (typeof window !== 'undefined' && (window as any).Capacitor?.Plugins?.App) {
      (window as any).Capacitor.Plugins.App.addListener('appStateChange', (state: { isActive: boolean }) => {
        if (state.isActive) {
          refreshProfile();
        }
      }).then((h: any) => { appStateHandle = h; }).catch(() => {});
    }

    const handleSessionExpired = () => {
      resolver.setToken('');
      setUser(null);
      setToken(null);
      logoutUser().catch(() => {});
    };

    window.addEventListener('aqualicious:session-expired', handleSessionExpired);
    const unsubToken = onFirebaseIdTokenChanged((freshToken) => {
      if (freshToken) setToken(freshToken);
    });

    return () => {
      document.removeEventListener('visibilitychange', handleResume);
      if (appStateHandle && typeof appStateHandle.remove === 'function') {
        appStateHandle.remove();
      }
      window.removeEventListener('aqualicious:session-expired', handleSessionExpired);
      unsubToken();
    };
  }, []);

  const login = async (usernameOrEmail: string, p: string): Promise<AuthProfile> => {
    setIsLoading(true);
    try {
      const res = await loginUser(usernameOrEmail, p);

      // Product Rule: inside Capacitor Android app, only Customers can sign in or use the app
      if (isCapacitorApp() && res.user?.role === 'Administrator') {
        await logoutUser().catch(() => {});
        resolver.setToken('');
        setUser(null);
        setToken(null);
        const noticeMsg = 'This app is for customers. Please sign in on the website to use the admin dashboard.';
        sessionStorage.setItem('aq_auth_notice', noticeMsg);
        const appErr: any = new Error(noticeMsg);
        appErr.code = 'APP_CUSTOMERS_ONLY';
        throw appErr;
      }

      setUser(res.user);
      setToken(res.token);
      return res.user;
    } finally {
      setIsLoading(false);
    }
  };

  const register = async (
    name: string,
    u: string,
    p: string,
    consent: boolean = true,
    termsVersion: string = TERMS_VERSION,
    email?: string
  ): Promise<AuthProfile> => {
    setIsLoading(true);
    try {
      const res = await registerCustomer(name, u, p, consent, termsVersion, email);
      setUser(res.user);
      setToken(res.token);
      return res.user;
    } finally {
      setIsLoading(false);
    }
  };

  const logout = async () => {
    await logoutUser();
    setUser(null);
    setToken(null);
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        role: user ? user.role : null,
        token,
        isLoading,
        login,
        register,
        logout,
        refreshProfile
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
