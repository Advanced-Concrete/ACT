import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Delete, Moon, Sun, UserCheck } from 'lucide-react';
import { useFleet } from '../context/FleetContext';
import { PWAInstallButton } from './PWAInstallButton';

export const PinLoginScreen: React.FC = () => {
  const {
    loginWithUserPin,
    directoryUsers,
    theme,
    toggleTheme,
  } = useFleet();

  const activeDirectoryUsers = useMemo(
    () =>
      directoryUsers
        .filter((u) => u.active)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [directoryUsers]
  );

  const [selectedUserId, setSelectedUserId] = useState<string>(
    () => activeDirectoryUsers[0]?.id ?? ''
  );
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Keep selected user valid whenever the live directory updates
  useEffect(() => {
    if (activeDirectoryUsers.length === 0) {
      setSelectedUserId('');
      return;
    }
    if (!activeDirectoryUsers.some((u) => u.id === selectedUserId)) {
      setSelectedUserId(activeDirectoryUsers[0].id);
    }
  }, [activeDirectoryUsers, selectedUserId]);

  const selectedUser = useMemo(
    () => activeDirectoryUsers.find((u) => u.id === selectedUserId) ?? null,
    [activeDirectoryUsers, selectedUserId]
  );

  const attemptLogin = useCallback(
    async (userId: string, code: string) => {
      if (!userId) {
        setError('Select your name from the dropdown first.');
        setPin('');
        return;
      }
      setSubmitting(true);
      setError(null);
      try {
        const result = await loginWithUserPin(userId, code);
        if (!result.ok) {
          setError(result.error || 'Incorrect PIN. Try again.');
          setTimeout(() => {
            setPin('');
          }, 260);
        }
      } finally {
        setSubmitting(false);
      }
    },
    [loginWithUserPin]
  );

  const pushDigit = useCallback(
    (digit: string) => {
      if (submitting) return;
      if (!selectedUserId) {
        setError('Select your name from the dropdown first.');
        return;
      }
      setError(null);
      setPin((prev) => {
        if (prev.length >= 4) return prev;
        const next = prev + digit;
        if (next.length === 4) {
          queueMicrotask(() => {
            void attemptLogin(selectedUserId, next);
          });
        }
        return next;
      });
    },
    [attemptLogin, selectedUserId, submitting]
  );

  const handleBackspace = useCallback(() => {
    if (submitting) return;
    setError(null);
    setPin((prev) => prev.slice(0, -1));
  }, [submitting]);

  const handleClear = useCallback(() => {
    if (submitting) return;
    setError(null);
    setPin('');
  }, [submitting]);

  const handleUserChange = (nextUserId: string) => {
    setSelectedUserId(nextUserId);
    setPin('');
    setError(null);
  };

  // Support hardware keyboard digits on desktop / tablets
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || submitting) return;
      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        pushDigit(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        handleBackspace();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleClear();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pushDigit, handleBackspace, handleClear, submitting]);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900 dark:bg-zinc-950 dark:text-zinc-50">
      {/* Minimal utility top bar */}
      <header className="flex items-center justify-between px-4 sm:px-6 h-14 border-b border-slate-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex items-center gap-2.5">
          <img
            src="/icon.svg"
            alt="CPO Maintenance logo"
            className="h-8 w-8 rounded-md shrink-0"
          />
          <span className="font-display text-base font-bold tracking-tight whitespace-nowrap">
            CPO Maintenance
          </span>
        </div>

        <div className="flex items-center gap-2">
          <PWAInstallButton compact />
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-200 dark:hover:bg-zinc-800 transition-colors"
          >
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>
      </header>

      {/* Main User Dropdown + PIN entry console */}
      <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-center">
            <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-50">
              Shop Floor Sign In
            </h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-zinc-400">
              Choose your name and enter your 4-digit PIN.
            </p>
          </div>

          {/* User Name Dropdown */}
          <div className="mt-5">
            <label
              htmlFor="login-user-select"
              className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-zinc-400"
            >
              <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
              User Name
            </label>
            <select
              id="login-user-select"
              value={selectedUserId}
              disabled={submitting || activeDirectoryUsers.length === 0}
              onChange={(e) => handleUserChange(e.target.value)}
              className="mt-1.5 min-h-[48px] w-full rounded-lg border border-slate-300 bg-slate-50 px-3 text-sm font-semibold text-slate-900 focus:border-slate-900 focus:bg-white focus:outline-none disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-50 dark:focus:border-zinc-300 dark:focus:bg-zinc-900"
            >
              {activeDirectoryUsers.length === 0 ? (
                <option value="">No active accounts found</option>
              ) : (
                activeDirectoryUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))
              )}
            </select>
            {selectedUser && (
              <p className="mt-1.5 text-xs text-slate-500 dark:text-zinc-400">
                Signing in as <strong className="text-slate-800 dark:text-zinc-200">{selectedUser.name}</strong>
              </p>
            )}
          </div>

          {/* 4-slot PIN indicator */}
          <div
            className="mt-5 flex items-center justify-center gap-3"
            aria-label={`PIN digits entered: ${pin.length} of 4`}
          >
            {[0, 1, 2, 3].map((slot) => {
              const filled = slot < pin.length;
              return (
                <div
                  key={slot}
                  className={`flex h-14 w-14 items-center justify-center rounded-lg border-2 font-mono text-2xl font-semibold transition-colors ${
                    error
                      ? 'border-red-500 bg-red-50 dark:bg-red-950/40'
                      : filled
                        ? 'border-slate-900 bg-slate-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950'
                        : 'border-slate-300 bg-slate-50 dark:border-zinc-700 dark:bg-zinc-950'
                  }`}
                >
                  {filled ? '•' : ''}
                </div>
              );
            })}
          </div>

          <div className="mt-3 min-h-[20px] text-center" role="alert" aria-live="assertive">
            {submitting ? (
              <p className="text-xs font-semibold text-slate-600 dark:text-zinc-300">
                Verifying PIN...
              </p>
            ) : error ? (
              <p className="text-xs font-semibold text-red-600 dark:text-red-400">{error}</p>
            ) : null}
          </div>

          {/* Numeric Keypad */}
          <div className="mt-3 grid grid-cols-3 gap-2.5">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
              <button
                key={digit}
                type="button"
                disabled={submitting || !selectedUserId}
                onClick={() => pushDigit(digit)}
                className="flex min-h-[58px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 font-mono text-2xl font-semibold text-slate-900 hover:bg-slate-100 active:scale-[0.97] disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50 dark:hover:bg-zinc-800 transition-transform"
              >
                {digit}
              </button>
            ))}

            <button
              type="button"
              disabled={submitting}
              onClick={handleClear}
              className="flex min-h-[58px] items-center justify-center rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-600 hover:bg-slate-100 active:scale-[0.97] disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 transition-transform"
            >
              Clear
            </button>

            <button
              type="button"
              disabled={submitting || !selectedUserId}
              onClick={() => pushDigit('0')}
              className="flex min-h-[58px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 font-mono text-2xl font-semibold text-slate-900 hover:bg-slate-100 active:scale-[0.97] disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50 dark:hover:bg-zinc-800 transition-transform"
            >
              0
            </button>

            <button
              type="button"
              disabled={submitting}
              onClick={handleBackspace}
              aria-label="Backspace"
              className="flex min-h-[58px] items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 active:scale-[0.97] disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 transition-transform"
            >
              <Delete className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </main>
    </div>
  );
};
