import React, { useState } from 'react';
import { IconEye, ShmShieldLogo } from '../components/Icons';

interface AuthPageProps {
  authMode: 'login' | 'signup' | 'confirm';
  setAuthMode: (mode: 'login' | 'signup' | 'confirm') => void;
  emailInput: string;
  setEmailInput: (v: string) => void;
  passwordInput: string;
  setPasswordInput: (v: string) => void;
  nameInput: string;
  setNameInput: (v: string) => void;
  codeInput: string;
  setCodeInput: (v: string) => void;
  isCognitoConfigured: boolean;
  loading: boolean;
  error: string;
  infoMsg: string;
  onSubmit: (e: React.FormEvent) => void;
}

export function AuthPage({
  authMode,
  setAuthMode,
  emailInput,
  setEmailInput,
  passwordInput,
  setPasswordInput,
  nameInput,
  setNameInput,
  codeInput,
  setCodeInput,
  isCognitoConfigured,
  loading,
  error,
  infoMsg,
  onSubmit,
}: AuthPageProps) {
  const [showPassword, setShowPassword] = useState(false);

  return (
    <div className="auth-shell">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="auth-logo-wrap">
            <ShmShieldLogo size={34} />
          </div>
          <div>
            <h1 className="auth-title">Service Health &amp; Incident Management</h1>
            <p className="auth-tagline">Monitor. Detect. Respond. Resolve.</p>
          </div>
        </div>

        <h2 className="auth-heading">
          {authMode === 'login'
            ? 'Sign in to your workspace'
            : authMode === 'signup'
              ? 'Create your account'
              : 'Verify your email address'}
        </h2>
        <p className="auth-subtext">
          {authMode === 'login'
            ? 'Enter your credentials to access monitors, incidents, and reliability reports.'
            : authMode === 'signup'
              ? 'Register with your email to start monitoring services and managing incidents.'
              : `Enter the 6-digit verification code sent to ${emailInput || 'your email'}.`}
        </p>

        {!isCognitoConfigured && (
          <div className="banner">
            Cognito environment variables (<code>VITE_COGNITO_USER_POOL_ID</code>,{' '}
            <code>VITE_COGNITO_CLIENT_ID</code>) are not configured in this build.
          </div>
        )}
        {error && <div className="banner error-banner">{error}</div>}
        {infoMsg && <div className="banner success-banner">{infoMsg}</div>}

        <form onSubmit={onSubmit} className="auth-form">
          <div className="form-field">
            <label htmlFor="auth-email">Email address</label>
            <input
              id="auth-email"
              type="email"
              autoComplete="email"
              placeholder="you@company.com"
              value={emailInput}
              onChange={(e) => setEmailInput(e.target.value)}
              required
            />
          </div>

          {authMode === 'signup' && (
            <div className="form-field">
              <label htmlFor="auth-name">Full name</label>
              <input
                id="auth-name"
                type="text"
                autoComplete="name"
                placeholder="Jane Doe"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                required
              />
            </div>
          )}

          {authMode !== 'confirm' ? (
            <div className="form-field">
              <label htmlFor="auth-password">Password</label>
              <div className="password-input-wrap">
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
                  placeholder="Minimum 8 characters"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  minLength={8}
                  required
                />
                <button
                  type="button"
                  className="password-toggle"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  <IconEye size={16} off={showPassword} />
                </button>
              </div>
            </div>
          ) : (
            <div className="form-field">
              <label htmlFor="auth-code">Verification code</label>
              <input
                id="auth-code"
                type="text"
                inputMode="numeric"
                placeholder="123456"
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value)}
                required
              />
            </div>
          )}

          <button type="submit" className="btn-primary auth-submit" disabled={!isCognitoConfigured || loading}>
            {loading
              ? 'Please wait...'
              : authMode === 'login'
                ? 'Sign In'
                : authMode === 'signup'
                  ? 'Create Account'
                  : 'Confirm Email'}
          </button>
        </form>

        <div className="auth-footer">
          {authMode === 'login' ? (
            <button type="button" className="link-btn" onClick={() => setAuthMode('signup')}>
              Don&apos;t have an account? Create one
            </button>
          ) : (
            <button type="button" className="link-btn" onClick={() => setAuthMode('login')}>
              Already have an account? Sign in
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
