import Constants from 'expo-constants';
import { useCallback, useEffect, useState } from 'react';
import { Linking, Platform } from 'react-native';

const ANDROID_PACKAGE = Constants.expoConfig?.android?.package ?? 'com.puraapps.puraevents';
// Served from the same Vercel site as the privacy policy (see site/). Bump
// `latestVersionCode` there when a build reaches the Play Store — nothing in
// the app itself knows what the store holds.
const VERSION_URL = 'https://puraevents.vercel.app/version.json';
const CHECK_TIMEOUT_MS = 4000;

async function isUpdateAvailable(): Promise<boolean> {
  if (Platform.OS !== 'android') return false; // iOS has no store listing yet
  const current = Constants.expoConfig?.android?.versionCode;
  if (typeof current !== 'number') return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(VERSION_URL, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) return false;
    const latest = ((await res.json()) as { android?: { latestVersionCode?: unknown } }).android?.latestVersionCode;
    return typeof latest === 'number' && latest > current;
  } catch {
    return false; // offline / bad JSON: never bother the user
  } finally {
    clearTimeout(timer);
  }
}

async function openStore(): Promise<void> {
  try {
    await Linking.openURL(`market://details?id=${ANDROID_PACKAGE}`);
  } catch {
    await Linking.openURL(`https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE}`);
  }
}

/** Checks once per launch (after `enabled`) whether the store has a newer
 *  build. `adsPaused` is true until the check has answered, while the popup
 *  is up, and for the rest of the session once the user went to the store
 *  — so no ad covers the popup or greets them coming back from updating. */
export function useUpdatePrompt(enabled: boolean) {
  const [status, setStatus] = useState<'idle' | 'checking' | 'prompting' | 'done' | 'updating'>('idle');

  useEffect(() => {
    if (!enabled || status !== 'idle') return;
    setStatus('checking');
    isUpdateAvailable().then((available) => setStatus(available ? 'prompting' : 'done'));
  }, [enabled, status]);

  const dismiss = useCallback(() => setStatus((s) => (s === 'updating' ? s : 'done')), []);
  const update = useCallback(() => {
    setStatus('updating');
    openStore().catch(() => {});
  }, []);

  return {
    visible: status === 'prompting',
    adsPaused: status !== 'done',
    dismiss,
    update,
  };
}
