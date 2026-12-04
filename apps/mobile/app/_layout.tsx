import { Ionicons } from '@expo/vector-icons';
import { Stack, useRouter } from 'expo-router';
import * as Notifications from 'expo-notifications';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform, Pressable, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useTranslation } from 'react-i18next';

import { AdGateProvider } from '../src/ads/adGate';
import { useUpdatePrompt } from '../src/updates/useUpdatePrompt';
import { AppOpenAdController } from '../src/ads/AppOpenAdController';
import { backUpIfChanged } from '../src/backup/driveBackup';
import { startCalendarSync, syncCalendars } from '../src/calendar/calendarSync';
import { AnimatedSplash } from '../src/components/AnimatedSplash';
import { AppSplash } from '../src/components/AppSplash';
import { RestoreReveal } from '../src/components/RestoreSplash';
import { clearJustRestored, wasJustRestored } from '../src/backup/restoreFlag';
import { HomeScreenShortcutPrompt } from '../src/components/HomeScreenShortcutPrompt';
import { NotificationDetailModal } from '../src/components/NotificationDetailModal';
import { initCrashReporting, wrapWithCrashReporting } from '../src/monitoring/sentry';
import {
  extractNotificationInfo,
  initNotificationLogListeners,
  requestNotificationPermissions,
  applyNotificationsEnabledChange,
  refreshRepeatingReminders,
  restoreMissingReminders,
  type NotificationInfo,
} from '../src/notifications';
import { initSubscriptions, usePro } from '../src/subscription';
import { PreferencesProvider, usePreferences, useTheme } from '../src/theme/PreferencesContext';
import { initAndroidWidgetTaskHandler } from '../src/widgets/androidWidgetTask';
import { prefetchGroupPhotos } from '../src/widgets/photoGroups';
import { syncHomeScreenWidget } from '../src/widgets/syncHomeScreenWidget';
import { syncAppShortcuts } from '../src/shortcuts/appShortcuts';
import { onEventsChanged } from '../src/storage/events';
import { logNotificationFired } from '../src/storage/notificationLog';
import { AppAlertModal, type AppAlertState } from '../src/components/AppAlertModal';
import { canScheduleExactAlarms, openExactAlarmSettings } from '../modules/exact-alarms';

// Side-effect import: initializes i18next before any screen renders.
// RootLayout then swaps in the saved language and its layout direction
// (see src/i18n/direction.ts).
import '../src/i18n';
import { restoreLanguage } from '../src/i18n/direction';

// Module scope, not inside the component — ultimately calls
// AppRegistry.registerHeadlessTask, which needs to run once, as early as
// possible, same reasoning as the i18n side-effect import above. A no-op
// on iOS.
if (Platform.OS === 'android') {
  initAndroidWidgetTaskHandler();
}

// First, so a crash anywhere below is reported (release builds only).
initCrashReporting();

// Mirrors every event change into the phone calendar when that's on.
startCalendarSync();

// The native splash stays up until the saved language is in place (see
// RootLayout) instead of hiding on the first, still-empty frame.
SplashScreen.preventAutoHideAsync().catch(() => {});

// Same module-scope reasoning — RevenueCat must be configured before any
// screen's usePro()/paywall touches it.
initSubscriptions();

const EXACT_ALARM_ASKED_KEY = 'puraevents:exactAlarmAsked';

// `introDone` is false while the launch animation (or the restore screen) still
// covers the app — permission prompts wait for it so they don't pop up over it.
function Navigation({ introDone }: { introDone: boolean }) {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const { colors, scheme } = useTheme();
  const { isPro, isReady: proReady } = usePro();
  const { prefs, ready: prefsReady } = usePreferences();
  // The notification the user just tapped — shown as a popup with its full
  // data (title/body/event/sent time) regardless of which screen the app
  // happens to be on, since a tap can arrive from a background or fully
  // killed state just as easily as while already inside the app. See
  // NotificationDetailModal for the popup itself.
  const [tappedNotification, setTappedNotification] = useState<NotificationInfo | null>(null);
  const [exactAlarmAlert, setExactAlarmAlert] = useState<AppAlertState | null>(null);
  // New build on the store: popup once per launch, and no App Open ad while
  // it is pending/visible (see useUpdatePrompt).
  const updatePrompt = useUpdatePrompt(introDone);

  useEffect(() => {
    // On Android 12+ reminders are only on the minute with "Alarms &
    // reminders" access (off by default from Android 14, and only the
    // system screen can turn it on). Asked once, right after notifications
    // are allowed on first launch; Settings > Notifications keeps a row.
    // Waits for the launch animation so neither prompt shows over it.
    if (!introDone) return;
    requestNotificationPermissions().then(async (granted) => {
      if (!granted || Platform.OS !== 'android' || canScheduleExactAlarms()) return;
      if (await AsyncStorage.getItem(EXACT_ALARM_ASKED_KEY).catch(() => null)) return;
      await AsyncStorage.setItem(EXACT_ALARM_ASKED_KEY, '1').catch(() => {});
      setExactAlarmAlert({
        title: t('settings.exactRemindersTitle'),
        message: t('settings.exactRemindersMessage'),
        variant: 'warning',
        action: { label: t('settings.exactRemindersAllow'), onPress: openExactAlarmSettings },
        dismissLabel: t('settings.exactRemindersLater'),
      });
    });
  }, [introDone]);

  useEffect(() => {
    // Covers cases where nothing changed since the last write but the
    // widget should anyway — e.g. a fresh install, or the day rolling
    // over so "3 days left" should now read "2".
    syncHomeScreenWidget().catch(() => {});
    const cleanupLog = initNotificationLogListeners();

    // A tap is shown once: the OS keeps returning the last response from
    // getLastNotificationResponseAsync until it's cleared, so without that
    // every later launch (e.g. the reload after a language change) would
    // pop the same notification up again.
    const responseSub = Notifications.addNotificationResponseReceivedListener((response) => {
      setTappedNotification(extractNotificationInfo(response.notification));
      Notifications.clearLastNotificationResponseAsync().catch(() => {});
    });
    // Cold start (app was fully closed, launched *by* tapping the
    // notification) — the listener above only catches taps received while
    // it's already subscribed, so also check for one that was already
    // waiting. Logged here too (as seen), since it's cleared right after.
    Notifications.getLastNotificationResponseAsync().then((response) => {
      if (!response) return;
      const info = extractNotificationInfo(response.notification);
      setTappedNotification(info);
      logNotificationFired(info, true);
      Notifications.clearLastNotificationResponseAsync().catch(() => {});
    });

    return () => {
      cleanupLog();
      responseSub.remove();
    };
  }, []);

  // After an Android backup restore, or a language change, reminders need
  // scheduling again (see restoreMissingReminders). Waits for the plan, since
  // free and Pro schedule different reminders.
  useEffect(() => {
    if (!proReady || !prefsReady) return;
    restoreMissingReminders(isPro, prefs.notificationsEnabled).catch(() => {});
  }, [proReady, prefsReady, isPro, prefs.notificationsEnabled, i18n.language]);

  // Repeating events only book their next few reminders (see
  // refreshRepeatingReminders), so top them up on every return to the app.
  useEffect(() => {
    if (!proReady || !prefsReady) return;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') refreshRepeatingReminders(isPro, prefs.notificationsEnabled).catch(() => {});
    });
    return () => sub.remove();
  }, [proReady, prefsReady, isPro, prefs.notificationsEnabled]);

  // Calendar sync (Pro, when switched on): on launch and every time the
  // app comes back to the foreground, so calendar changes show up here.
  useEffect(() => {
    if (!proReady || !isPro) return;
    syncCalendars();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') syncCalendars();
    });
    return () => sub.remove();
  }, [proReady, isPro]);

  // Once "Alarms & reminders" access is granted (see the first-launch ask
  // above), every reminder is scheduled again so the ones already set
  // become exact too.
  useEffect(() => {
    if (Platform.OS !== 'android' || !proReady || !prefsReady || !prefs.notificationsEnabled) return;
    let exact = canScheduleExactAlarms();
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      const now = canScheduleExactAlarms();
      if (now && !exact) applyNotificationsEnabledChange(true, isPro).catch(() => {});
      exact = now;
    });
    return () => sub.remove();
  }, [proReady, prefsReady, prefs.notificationsEnabled, isPro]);

  // App icon shortcuts: rebuilt on launch, when the app comes back to the
  // foreground, after any event change, and when the language or calendar
  // changes (their titles and dates are translated).
  useEffect(() => {
    if (!prefsReady) return;
    syncAppShortcuts();
    const appSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') syncAppShortcuts();
    });
    const offEvents = onEventsChanged(() => syncAppShortcuts());
    return () => {
      appSub.remove();
      offEvents();
    };
  }, [prefsReady, i18n.language, prefs.calendar]);

  // Google Drive auto backup (Pro): when the app goes to the background —
  // the user is done for now — upload if anything changed.
  useEffect(() => {
    if (!isPro) return;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background') backUpIfChanged().catch(() => {});
    });
    return () => sub.remove();
  }, [isPro]);

  const headerOptions = {
    headerShown: true,
    headerStyle: { backgroundColor: colors.surface },
    headerTintColor: colors.text,
    headerShadowVisible: false,
  };

  return (
    <>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="day" options={{ ...headerOptions, title: t('tabs.events'), headerBackTitle: t('day.backTitle') }} />
        {/* Push, not modal — opens the same way event/[id]/index (Details)
            does, per explicit request to match that navigation feel. */}
        <Stack.Screen name="event/new" />
        <Stack.Screen name="event/category-picker" />
        <Stack.Screen name="event/repeat-picker" />
        {/* The New/Edit Event wizard's sections, each its own push screen
            — same no-shared-back-title reasoning as reminder-picker below. */}
        <Stack.Screen
          name="event/schedule"
          options={{ ...headerOptions, title: t('events.stepSchedule'), headerBackButtonDisplayMode: 'minimal' }}
        />
        <Stack.Screen
          name="event/appearance"
          options={{ ...headerOptions, title: t('events.stepAppearance'), headerBackButtonDisplayMode: 'minimal' }}
        />
        <Stack.Screen
          name="event/advanced"
          options={{ ...headerOptions, title: t('events.stepAdvanced'), headerBackButtonDisplayMode: 'minimal' }}
        />
        <Stack.Screen
          name="event/share"
          options={{ ...headerOptions, title: t('events.stepShare'), headerBackButtonDisplayMode: 'minimal' }}
        />
        <Stack.Screen name="event/[id]/index" />
        <Stack.Screen name="event/[id]/edit" />
        <Stack.Screen
          name="preferences"
          options={{ ...headerOptions, title: t('preferences.title'), headerBackTitle: t('settings.title') }}
        />
        <Stack.Screen
          name="language-picker"
          options={{ ...headerOptions, title: t('preferences.language'), headerBackTitle: t('preferences.title') }}
        />
        <Stack.Screen
          name="theme-picker"
          options={{ ...headerOptions, title: t('preferences.appearance'), headerBackTitle: t('preferences.title') }}
        />
        <Stack.Screen
          name="calendar-picker"
          options={{ ...headerOptions, title: t('preferences.calendar'), headerBackTitle: t('preferences.title') }}
        />
        <Stack.Screen
          name="first-day-picker"
          options={{ ...headerOptions, title: t('preferences.firstDayOfWeek'), headerBackTitle: t('preferences.title') }}
        />
        <Stack.Screen
          name="time-format-picker"
          options={{ ...headerOptions, title: t('preferences.timeFormat'), headerBackTitle: t('preferences.title') }}
        />
        <Stack.Screen
          name="timezone-picker"
          options={{ ...headerOptions, title: t('preferences.currentTimezone'), headerBackTitle: t('preferences.title') }}
        />
        {/* headerBackButtonDisplayMode 'minimal', not a title string, to
            match the reference design's plain chevron. */}
        <Stack.Screen
          name="upgrade"
          options={{ ...headerOptions, title: t('compare.title'), headerBackButtonDisplayMode: 'minimal' }}
        />
        <Stack.Screen
          name="custom-widget"
          options={{ ...headerOptions, title: t('widgets.customWidgetTitle'), headerBackTitle: t('widgets.title') }}
        />
        {/* headerBackButtonDisplayMode 'minimal', not a headerBackTitle
            string — New/Edit Event (whichever opened this) doesn't expose
            one shared title this could reuse, same as
            event/repeat-picker's own back chevron having no label
            either. (headerBackTitle: '' alone doesn't reliably suppress
            the fallback label here.) */}
        <Stack.Screen
          name="reminder-picker"
          options={{ ...headerOptions, title: t('events.stepReminders'), headerBackButtonDisplayMode: 'minimal' }}
        />
        <Stack.Screen
          name="widget-overlay-picker"
          options={{ ...headerOptions, title: t('widgets.overlay'), headerBackTitle: t('widgets.customWidgetTitle') }}
        />
        <Stack.Screen
          name="widget-accent-picker"
          options={{ ...headerOptions, title: t('widgets.accentColor'), headerBackTitle: t('widgets.customWidgetTitle') }}
        />
        <Stack.Screen
          name="widget-corner-picker"
          options={{ ...headerOptions, title: t('widgets.cornerStyle'), headerBackTitle: t('widgets.customWidgetTitle') }}
        />
        <Stack.Screen
          name="widget-text-style-picker"
          options={{ ...headerOptions, title: t('widgets.textStyle'), headerBackTitle: t('widgets.customWidgetTitle') }}
        />
        {/* Opened from the New/Edit Event wizard's own Advanced section —
            same no-shared-back-title reasoning as reminder-picker above. */}
        <Stack.Screen
          name="notification-sound-picker"
          options={{ ...headerOptions, title: t('events.notificationSoundLabel'), headerBackButtonDisplayMode: 'minimal' }}
        />
        <Stack.Screen
          name="category-themes"
          options={{ ...headerOptions, title: t('widgets.categoryThemes'), headerBackTitle: t('widgets.title') }}
        />
        <Stack.Screen
          name="widget-picker"
          options={{
            ...headerOptions,
            title: t('widgets.chooseWidget'),
            headerBackTitle: t('widgets.title'),
            // "Upgrade" CTA, not a plan-status badge — only shown to a free
            // user (isPro true hides it, nothing left to upsell). The
            // label itself is "Get Pro", not bare "Pro" — the bare word
            // read like a status badge ("you have Pro") even to a free
            // user looking right at correctly-locked content underneath,
            // rather than the tap-to-upgrade prompt it actually is.
            headerRight: isPro
              ? undefined
              : () => (
                  <Pressable
                    onPress={() => router.push('/upgrade')}
                    hitSlop={8}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      backgroundColor: colors.primary,
                      borderRadius: 999,
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                    }}
                  >
                    <Ionicons name="diamond" size={11} color="#fff" />
                    <Text style={{ color: '#fff', fontSize: 11, fontWeight: '800', marginLeft: 4 }}>{t('widgets.getPro').toUpperCase()}</Text>
                  </Pressable>
                ),
          }}
        />
        <Stack.Screen
          name="add-widget-to-home"
          options={{ ...headerOptions, title: t('addWidgetHome.title'), headerBackTitle: t('widgets.title') }}
        />
        <Stack.Screen
          name="notification-settings"
          options={{ ...headerOptions, title: t('settings.notifications'), headerBackTitle: t('settings.title') }}
        />
        <Stack.Screen
          name="notification-history"
          options={{ ...headerOptions, title: t('settings.notificationHistory'), headerBackTitle: t('settings.notifications') }}
        />
        <Stack.Screen
          name="calendar-sync"
          options={{ ...headerOptions, title: t('settings.calendarSync'), headerBackTitle: t('settings.title') }}
        />
        <Stack.Screen
          name="data-privacy"
          options={{ ...headerOptions, title: t('settings.dataPrivacy'), headerBackTitle: t('settings.title') }}
        />
        <Stack.Screen
          name="privacy"
          options={{ ...headerOptions, title: t('settings.privacy'), headerBackTitle: t('settings.title') }}
        />
        <Stack.Screen
          name="terms"
          options={{ ...headerOptions, title: t('settings.termsOfUse'), headerBackButtonDisplayMode: 'minimal' }}
        />
        <Stack.Screen
          name="about"
          options={{ ...headerOptions, title: t('settings.about'), headerBackTitle: t('settings.title') }}
        />
      </Stack>

      {/* Global (rendered above the whole Stack, not any one screen) since a
          tap can arrive while the app is on any screen, or launch the app
          fresh from a killed state (see the getLastNotificationResponseAsync
          check above). Same popup notification-history.tsx's own row tap
          opens. */}
      <NotificationDetailModal notification={tappedNotification} onClose={() => setTappedNotification(null)} />
      <AppAlertModal alert={exactAlarmAlert} onClose={() => setExactAlarmAlert(null)} />
      <HomeScreenShortcutPrompt enabled={introDone} />
      {/* Re-enabled — see AppOpenAdController.tsx's own comment: the
          confirmed-live "AdActivity appears then immediately gets torn
          down" bug is now understood to be a race between load()/show()
          and the native SDK's own initialize() completing, not a fixed
          defect in App Open ads specifically. Needs a fresh real-device
          check regardless — if it reproduces again, disable this one line
          rather than patching further blind. */}
      <AppAlertModal
        alert={
          updatePrompt.visible
            ? {
                title: t('updatePrompt.title'),
                message: t('updatePrompt.message'),
                dismissLabel: t('updatePrompt.later'),
                action: { label: t('updatePrompt.action'), onPress: updatePrompt.update },
              }
            : null
        }
        onClose={updatePrompt.dismiss}
      />
      <AppOpenAdController paused={updatePrompt.adsPaused} />
    </>
  );
}

function RootLayout() {
  // The app itself only renders once the saved language is in place (an
  // AsyncStorage read), and not while a reload to flip the layout direction
  // is under way — otherwise the first frame would show the wrong language
  // or mirroring.
  const [languageReady, setLanguageReady] = useState(false);
  // The reveal animation has no text to translate, so it starts as soon as
  // the first frame is drawn instead of waiting for the language; the app
  // mounts underneath it. See AnimatedSplash.
  const [revealDone, setRevealDone] = useState(false);
  // Whether this launch follows a Google Drive restore (null until read).
  // Then the restore screen (logo + full progress ring) stands in for the
  // reveal animation, so the app comes up straight from the restore.
  const [restored, setRestored] = useState<boolean | null>(null);
  useEffect(() => {
    wasJustRestored().then(setRestored);
    restoreLanguage()
      .then((reloading) => {
        if (!reloading) setLanguageReady(true);
      })
      .catch(() => setLanguageReady(true));
  }, []);

  useEffect(() => {
    if (languageReady || restored === false) SplashScreen.hideAsync().catch(() => {});
  }, [languageReady, restored]);

  // Warm the Widgets tab's Categories photos once the app is up, so opening
  // that tab doesn't wait on downloads. Delayed past the reveal animation so
  // it doesn't compete with startup.
  useEffect(() => {
    if (!languageReady) return;
    const timer = setTimeout(() => {
      prefetchGroupPhotos().catch(() => {});
    }, 3500);
    return () => clearTimeout(timer);
  }, [languageReady]);

  // Same element at the same position in both returns (and keyed), so the
  // animation keeps playing when the app swaps in underneath it.
  const reveal =
    restored === false && !revealDone ? <AnimatedSplash key="reveal" onFinish={() => setRevealDone(true)} /> : null;

  // Also covers a reload in progress (layout direction change, Drive
  // restore), where the native splash doesn't come back on its own.
  if (!languageReady) {
    return (
      <>
        <AppSplash />
        {reveal}
      </>
    );
  }

  return (
    <>
      <SafeAreaProvider>
        <PreferencesProvider>
          <AdGateProvider>
            <Navigation introDone={revealDone} />
          </AdGateProvider>
        </PreferencesProvider>
      </SafeAreaProvider>
      {reveal}
      {restored && !revealDone ? (
        <RestoreReveal
          onFinish={() => {
            setRevealDone(true);
            clearJustRestored();
          }}
        />
      ) : null}
    </>
  );
}

export default wrapWithCrashReporting(RootLayout);
