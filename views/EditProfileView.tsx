import React, { useState, useEffect, useRef } from 'react';
import { getAuth, onAuthStateChanged } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { getApp } from 'firebase/app';
import { db } from '../firebase';
import { ChevronLeft, ChevronRight, Check, X } from 'lucide-react';

import { moderateUsername, moderateDisplayName } from '../utils/moderation';
import { useFocusOnMount } from '../hooks/useFocusOnMount';
import { t, useLang, getLang } from '../i18n';
import { profileSaveError, usernameLockedUntil } from '../utils/profileErrors';
import { InlineLoader, LoadingScreen } from '../components/LoadingScreen';
import { useModalAccessibility } from '../hooks/useModalAccessibility';

const USERNAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*$/;

function validateUsername(val: string): string | null {
  if (val.length < 3) return t('edit_profile.username_min_length');
  if (val.length > 20) return t('edit_profile.username_max_length');
  if (!USERNAME_REGEX.test(val)) return t('edit_profile.username_invalid_chars');
  if (/__/.test(val)) return t('edit_profile.username_no_double_underscores');
  return moderateUsername(val) ? t('edit_profile.username_rejected') : null;
}

// text-[16px], not text-sm: iOS Safari zooms the page when a focused input is
// under 16px, and never zooms back out.
const fieldClass = 'block w-full px-4 py-3.5 bg-transparent text-[var(--color-text)] outline-none text-[16px] placeholder:text-[var(--color-text-secondary)]';
const rowClass = 'bg-[var(--color-card)] border border-[var(--color-border)] rounded-2xl overflow-hidden';
const sectionLabel = 'text-xs font-bold text-[var(--color-text)] uppercase tracking-wider';
const microLabel = 'text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-secondary)]';

export const EditProfileView = ({ onBack }: { onBack: () => void }) => {
  useLang();

  const [uid, setUid] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [changedAtMs, setChangedAtMs] = useState<number | null>(null);

  // Public profile
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [originalUsername, setOriginalUsername] = useState('');
  const [usernameEditOpen, setUsernameEditOpen] = useState(false);
  const [usernameAvailability, setUsernameAvailability] = useState<'idle' | 'checking' | 'available' | 'taken' | 'invalid' | 'unchanged'>('idle');
  const [usernameError, setUsernameError] = useState('');

  // Form state
  const [initial, setInitial] = useState<{ displayName: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [showDiscardModal, setShowDiscardModal] = useState(false);
  const discardDialogRef = useRef<HTMLDivElement>(null);
  useModalAccessibility({ isOpen: showDiscardModal, dialogRef: discardDialogRef, onEscape: () => setShowDiscardModal(false) });

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useFocusOnMount(headingRef);

  useEffect(() => {
    const auth = getAuth();
    const unsub = onAuthStateChanged(auth, async (fbUser) => {
      if (fbUser) {
        setUid(fbUser.uid);
        try {
          const snap = await getDoc(doc(db, 'users', fbUser.uid));
          if (snap.exists()) {
            const d = snap.data();
            const uname = d.username || '';
            const dname = d.fullName || '';
            setUsername(uname);
            setOriginalUsername(uname);
            setDisplayName(dname);
            setInitial({ displayName: dname });
            setChangedAtMs(d.usernameChangedAt?.toMillis?.() ?? null);
          } else {
            setLoadFailed(true);
          }
        } catch (e) {
          console.warn('Failed to load profile', (e as { code?: string })?.code ?? 'unknown');
          setLoadFailed(true);
        }
      }
      setLoading(false);
    });
    return () => unsub();
  }, [attempt]);

  useEffect(() => {
    if (!usernameEditOpen) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setUsernameError('');
    const trimmed = username.trim();
    if (!trimmed) { setUsernameAvailability('idle'); return; }
    if (trimmed.toLowerCase() === originalUsername.toLowerCase()) { setUsernameAvailability('unchanged'); return; }
    const err = validateUsername(trimmed);
    if (err) { setUsernameAvailability('invalid'); setUsernameError(err); return; }
    setUsernameAvailability('checking');
    debounceRef.current = setTimeout(async () => {
      try {
        const snap = await getDoc(doc(db, 'usernames', trimmed.toLowerCase()));
        setUsernameAvailability(snap.exists() ? 'taken' : 'available');
      } catch { setUsernameAvailability('idle'); }
    }, 400);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [username, originalUsername, usernameEditOpen]);

  const formDirty = initial !== null && displayName !== initial.displayName;
  const usernameDirty = usernameEditOpen && username.trim().toLowerCase() !== originalUsername.toLowerCase();
  const dirty = formDirty || usernameDirty;
  // The server refuses an empty name, so say so before sending it.
  const nameEmptied = formDirty && !displayName.trim();
  const lockedUntil = usernameLockedUntil(originalUsername, changedAtMs);
  const canSave = !saving && dirty && !nameEmptied && (!usernameDirty || usernameAvailability === 'available');

  const handleBack = () => {
    if (dirty) { setShowDiscardModal(true); return; }
    onBack();
  };

  const handleSave = async () => {
    if (!uid || !canSave) return;
    if (formDirty && moderateDisplayName(displayName.trim())) { setSaveError(t('edit_profile.name_rejected')); return; }
    setSaving(true); setSaveError('');
    let usernameSaved = false;
    let field: 'username' | 'name' = 'username';
    try {
      const functions = getFunctions(getApp(), 'us-central1');
      if (usernameDirty) {
        await httpsCallable(functions, 'claimUsername')({ username: username.trim() });
        usernameSaved = true;
      }
      // fullName is authoritative-server-owned — direct client writes to
      // users/{uid}.fullName are denied by firestore.rules.
      if (formDirty) {
        field = 'name';
        await httpsCallable(functions, 'updateDisplayName')({ fullName: displayName.trim() });
      }
      setSaveSuccess(true);
      setTimeout(() => onBack(), 1200);
    } catch (e: any) {
      const { key, params } = profileSaveError(e, field);
      if (usernameSaved) {
        // Half saved: keep the new username and say which part is still owed.
        setOriginalUsername(username.trim());
        setChangedAtMs(Date.now());
        setUsernameEditOpen(false);
        setSaveError(`${t('edit_profile.partial_username_saved')} ${t(key, params)}`);
      } else {
        setSaveError(t(key, params));
      }
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <LoadingScreen label={t('common.loading')} />;
  }

  if (loadFailed) {
    return (
      <div className="min-h-full bg-[var(--color-bg)] text-[var(--color-text)] flex flex-col items-center justify-center gap-4 p-8 text-center">
        <p role="alert" className="text-sm">{t('edit_profile.load_failed')}</p>
        <button type="button" onClick={() => { setLoadFailed(false); setLoading(true); setAttempt(n => n + 1); }} className="w-full max-w-xs min-h-[48px] rounded-xl bg-[var(--color-brand)] text-white font-semibold text-sm">
          {t('edit_profile.load_retry')}
        </button>
        <button type="button" onClick={onBack} className="w-full max-w-xs min-h-[48px] rounded-xl border border-[var(--color-border)] font-medium text-sm">
          {t('edit_profile.back_aria')}
        </button>
      </div>
    );
  }

  if (!uid) {
    return (
      <div className="min-h-full bg-[var(--color-bg)] flex items-center justify-center p-8">
        <p className="text-[var(--color-text-secondary)] text-center">{t('edit_profile.not_logged_in')}</p>
      </div>
    );
  }

  return (
    <div className="min-h-full bg-[var(--color-bg)] text-[var(--color-text)] mobile-safe-top md:pt-4 pb-24 px-4">
      <div className="max-w-md mx-auto flex flex-col gap-6">

        {/* Header */}
        <div className="flex items-center gap-4">
          <button
            onClick={handleBack}
            aria-label={t('edit_profile.back_aria')}
            className="w-11 h-11 rounded-full flex items-center justify-center bg-white/5 border border-[var(--color-border)] text-[var(--color-text)] hover:bg-white/10 transition-all shrink-0"
          >
            <ChevronLeft size={20} />
          </button>
          <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold tracking-wide focus:outline-none">
            {t('edit_profile.title')}
          </h1>
        </div>

        {/* PUBLIC PROFILE */}
        <div className={rowClass}>
          <div className="px-4 pt-3.5 pb-2 border-b border-[var(--color-border)]">
            <p className={sectionLabel}>{t('edit_profile.public_section')}</p>
          </div>

          {/* Display Name */}
          <div className="border-b border-[var(--color-border)]">
            <div className="px-4 pt-3 pb-1"><span className={microLabel}>{t('edit_profile.display_name_label')}</span></div>
            <input
              type="text"
              aria-label={t('edit_profile.display_name_label')}
              value={displayName}
              onChange={e => setDisplayName(e.target.value)}
              className={`${fieldClass} pb-3.5`}
              placeholder={t('edit_profile.display_name_placeholder')}
            />
          </div>

          {/* Username — collapsed nav row or expanded edit UI */}
          {!usernameEditOpen && lockedUntil ? (
            <div className="px-4 py-4">
              <span className={microLabel}>{t('edit_profile.username_label')}</span>
              <p className="text-sm mt-0.5 text-[var(--color-text)]">{username}</p>
              <p className="text-xs mt-1 text-[var(--color-text-secondary)]">
                {t('edit_profile.username_locked', { date: new Date(lockedUntil).toLocaleDateString(getLang() === 'es' ? 'es-US' : 'en-US', { month: 'long', day: 'numeric' }) })}
              </p>
            </div>
          ) : !usernameEditOpen ? (
            <button
              className="w-full flex items-center justify-between px-4 py-4 text-left hover:bg-white/5 transition-all"
              onClick={() => setUsernameEditOpen(true)}
              aria-label={`${t('edit_profile.username_label')}: ${username}. ${t('edit_profile.username_edit')}`}
            >
              <div>
                <span className={microLabel}>{t('edit_profile.username_label')}</span>
                <p className="text-sm mt-0.5 text-[var(--color-text)]">{username || '—'}</p>
              </div>
              <span className="text-xs font-semibold text-[var(--color-accent)] flex items-center gap-1">
                {t('edit_profile.username_edit')} <ChevronRight size={14} />
              </span>
            </button>
          ) : (
            <div>
              <div className="px-4 pt-3 pb-1 flex items-center justify-between">
                <span className={microLabel}>{t('edit_profile.username_label')}</span>
                <button
                  className="text-[10px] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] transition-colors"
                  onClick={() => {
                    setUsernameEditOpen(false);
                    setUsername(originalUsername);
                    setUsernameAvailability('idle');
                    setUsernameError('');
                  }}
                >
                  {t('edit_profile.username_cancel')}
                </button>
              </div>
              <div className="relative">
                <input
                  type="text"
                  aria-label={t('edit_profile.username_label')}
                  value={username}
                  onChange={e => setUsername(e.target.value.replace(/\s/g, ''))}
                  maxLength={20}
                  autoFocus
                  className={`${fieldClass} pr-12 pb-3.5`}
                  placeholder={t('edit_profile.username_placeholder')}
                />
                <div className="absolute right-4 top-1/2 -translate-y-1/2">
                  {usernameAvailability === 'checking' && <InlineLoader size={16} className="text-[var(--color-text-secondary)]" />}
                  {usernameAvailability === 'available' && <Check size={16} className="text-[var(--color-success)]" />}
                  {(usernameAvailability === 'taken' || usernameAvailability === 'invalid') && <X size={16} className="text-[var(--color-danger)]" />}
                  {usernameAvailability === 'unchanged' && <Check size={16} className="text-[var(--color-text-secondary)]" />}
                </div>
              </div>
              {usernameAvailability === 'available' && <p className="text-[var(--color-success)] text-[10px] px-4 pb-2 font-semibold">{t('edit_profile.username_available')}</p>}
              {usernameAvailability === 'taken' && <p className="text-[var(--color-danger)] text-[10px] px-4 pb-2 font-semibold">{t('edit_profile.username_taken')}</p>}
              {usernameError && usernameAvailability === 'invalid' && <p className="text-[var(--color-danger)] text-[10px] px-4 pb-2">{usernameError}</p>}
            </div>
          )}
        </div>

        {!lockedUntil && (
          <p className="-mt-4 px-1 text-xs text-[var(--color-text-secondary)]">
            {originalUsername.startsWith('user_') ? t('edit_profile.username_generated') : t('edit_profile.username_once')}
          </p>
        )}

        {/* Feedback */}
        {nameEmptied && <p role="alert" className="text-[var(--color-danger)] text-xs text-center">{t('edit_profile.name_empty')}</p>}
        {saveError && <p role="alert" className="text-[var(--color-danger)] text-xs text-center">{saveError}</p>}
        {saveSuccess && <p className="text-[var(--color-success)] text-xs text-center font-semibold">{t('edit_profile.save_success')}</p>}

        {/* Save */}
        <button
          onClick={handleSave}
          disabled={!canSave}
          aria-disabled={!canSave}
          className="w-full py-3.5 rounded-2xl text-sm font-bold transition-all disabled:opacity-40 active:scale-95"
          style={{
            background: canSave ? 'linear-gradient(90deg, var(--color-brand), var(--color-brand-2))' : undefined,
            backgroundColor: canSave ? undefined : 'var(--color-brand)',
            color: '#fff',
            boxShadow: canSave ? '0 4px 20px rgba(30,117,255,0.35)' : 'none',
          }}
        >
          {saving ? t('edit_profile.saving') : saveSuccess ? t('edit_profile.save_success') : t('edit_profile.save')}
        </button>

      </div>

      {/* Discard confirmation */}
      {showDiscardModal && (
        <div
          data-modal-root=""
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm px-4 pb-8 sm:pb-0"
        >
          <div
            ref={discardDialogRef}
            className="w-full max-w-sm bg-[var(--color-card)] border border-[var(--color-border)] rounded-2xl p-6 flex flex-col gap-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="discard-title"
          >
            <h2 id="discard-title" className="text-base font-bold">{t('edit_profile.unsaved_title')}</h2>
            <p className="text-sm text-[var(--color-text-secondary)]">{t('edit_profile.unsaved_body')}</p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowDiscardModal(false)}
                className="flex-1 py-3 rounded-xl text-sm font-semibold bg-white/5 border border-[var(--color-border)] text-[var(--color-text)] hover:bg-white/10 transition-all"
              >
                {t('edit_profile.unsaved_keep')}
              </button>
              <button
                onClick={onBack}
                className="flex-1 py-3 rounded-xl text-sm font-semibold bg-red-500/20 border border-red-500/30 text-[var(--color-danger)] hover:bg-red-500/30 transition-all"
              >
                {t('edit_profile.unsaved_discard')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
