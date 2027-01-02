<template>
  <div class="bg-surface-900 flex min-h-screen items-center justify-center px-4">
    <UCard
      class="bg-surface-900 border-line w-full max-w-md border shadow-2xl"
      :ui="{ body: 'p-8' }"
    >
      <div class="flex flex-col items-center space-y-3 text-center">
        <UIcon
          name="i-heroicons-arrow-path"
          class="text-primary-500 light:text-primary-800 h-10 w-10 animate-spin"
        />
        <h2 class="text-surface-50 text-lg font-semibold">{{ t('page.login.authenticating') }}</h2>
        <p class="text-surface-300 text-sm">{{ t('page.login.authenticating_description') }}</p>
      </div>
    </UCard>
  </div>
</template>
<script setup lang="ts">
  import { useDiagnosticToast } from '@/composables/useDiagnosticToast';
  import {
    useOAuthCallbackAnalytics,
    type OAuthCallbackFailure,
  } from '@/composables/useOAuthCallbackAnalytics';
  import { useProductAnalytics } from '@/composables/useProductAnalytics';
  import { useSupporterFunnelAnalytics } from '@/composables/useSupporterFunnelAnalytics';
  import { buildDiagnosticReport, getErrorSummary } from '@/utils/errorDiagnostics';
  import { sanitizeInternalRedirect } from '@/utils/redirect';
  import {
    SupabaseCallbackPendingError,
    type SupabaseCallbackPendingPhase,
  } from '@/utils/supabaseAuth';
  const AUTH_CALLBACK_HASH_SETTLE_TIMEOUT_MS = 500;
  const AUTH_SESSION_SETTLE_TIMEOUT_MS = 5000;
  type CallbackDebugExtra = { pendingPhase?: SupabaseCallbackPendingPhase | 'session_settle' };
  type CallbackResult =
    | { authenticated: true }
    | { authenticated: false; description: string; report: string; failure: OAuthCallbackFailure };
  const { clearPendingLoginProvider, trackLoginSucceeded } = useProductAnalytics();
  const { trackCallback, takePendingCallbacks } = useOAuthCallbackAnalytics();
  const { trackLoginComplete } = useSupporterFunnelAnalytics();
  const { $supabase } = useNuxtApp();
  const { t } = useI18n({ useScope: 'global' });
  const { showErrorToast, showSuccessToast } = useDiagnosticToast();
  const route = useRoute();
  let callbackStartedAt: number;
  let unmounted = false;
  // Hash settling, session verification and popup closing run in sequence.
  let cancelActiveWait: (() => void) | undefined;
  onBeforeUnmount(() => {
    unmounted = true;
    cancelActiveWait?.();
  });
  const scheduleCallback = (callback: () => void, delay: number, stop?: () => void) => {
    const timer = window.setTimeout(callback, delay);
    cancelActiveWait = () => {
      window.clearTimeout(timer);
      stop?.();
    };
  };
  const isPopupWindow = () => Boolean(window.opener && !window.opener.closed);
  const getCallbackDebugContext = (stage: string, extra?: CallbackDebugExtra) => {
    const searchParams = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    return {
      elapsedMs: Math.max(0, Date.now() - callbackStartedAt),
      hasAccessTokenHash: hashParams.has('access_token'),
      hasCodeParam: searchParams.has('code'),
      hasErrorParam: searchParams.has('error') || hashParams.has('error'),
      hasFlowIdParam: searchParams.has('sb_flow_id'),
      hasRefreshTokenHash: hashParams.has('refresh_token'),
      isPopup: isPopupWindow(),
      online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
      path: window.location.pathname,
      stage,
      ...extra,
    };
  };
  const buildFailureResult = (
    failure: OAuthCallbackFailure,
    stage: string,
    error: unknown,
    extra?: CallbackDebugExtra
  ) => {
    return {
      authenticated: false as const,
      failure,
      description: getErrorSummary(error, t('page.login.error_description')),
      report: buildDiagnosticReport({
        title: 'OAuth login failed',
        error,
        context: getCallbackDebugContext(stage, extra),
      }),
    };
  };
  const getCallbackError = () => {
    const searchParams = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const error = searchParams.get('error') || hashParams.get('error');
    if (!error) {
      return null;
    }
    return {
      failure:
        error === 'access_denied' ? ('provider_denied' as const) : ('provider_error' as const),
      code:
        searchParams.get('error_code') ||
        hashParams.get('error_code') ||
        error ||
        'OAUTH_CALLBACK_ERROR',
      message:
        searchParams.get('error_description') ||
        hashParams.get('error_description') ||
        'OAuth provider returned an error.',
    };
  };
  const finalizeLoginTracking = (result: CallbackResult) => {
    trackCallback(result.authenticated ? 'success' : result.failure);
    if (result.authenticated) {
      trackLoginSucceeded();
      return;
    }
    clearPendingLoginProvider();
  };
  const callbackTimeoutFailure = (pendingPhase?: CallbackDebugExtra['pendingPhase']) =>
    buildFailureResult(
      'session_timeout',
      'oauth_callback_timeout',
      {
        code: 'OAUTH_SESSION_TIMEOUT',
        message: 'Session was not established after OAuth callback.',
      },
      { pendingPhase }
    );
  const waitForPendingCallback = (
    initialPhase?: SupabaseCallbackPendingPhase
  ): Promise<CallbackResult> =>
    new Promise((resolve) => {
      let settled = false;
      let pendingPhase = initialPhase;
      const finish = (result: CallbackResult) => {
        if (settled || unmounted) return;
        settled = true;
        cancelActiveWait?.();
        resolve(result);
      };
      scheduleCallback(
        () => finish(callbackTimeoutFailure(pendingPhase)),
        AUTH_SESSION_SETTLE_TIMEOUT_MS
      );
      $supabase.ready().then(
        () =>
          finish(
            $supabase.user.loggedIn
              ? { authenticated: true }
              : callbackTimeoutFailure('session_settle')
          ),
        (error: unknown) => {
          if (error instanceof SupabaseCallbackPendingError) {
            pendingPhase = error.phase ?? pendingPhase;
            return;
          }
          finish(buildFailureResult('session_error', 'oauth_callback_ready', error));
        }
      );
    });
  const callbackReadinessFailure = (error: unknown) => {
    if (unmounted) return null;
    return error instanceof SupabaseCallbackPendingError
      ? waitForPendingCallback(error.phase)
      : buildFailureResult('session_error', 'oauth_callback_ready', error);
  };
  const waitForSessionSettle = (): Promise<CallbackResult> => {
    if ($supabase.user.loggedIn) return Promise.resolve({ authenticated: true });
    return new Promise((resolve) => {
      const finish = (value: CallbackResult) => {
        cancelActiveWait?.();
        resolve(value);
      };
      const stop = watch(
        () => $supabase.user.loggedIn,
        (loggedIn) => {
          if (loggedIn) finish({ authenticated: true });
        }
      );
      scheduleCallback(
        () => {
          finish(callbackTimeoutFailure('session_settle'));
        },
        AUTH_SESSION_SETTLE_TIMEOUT_MS,
        stop
      );
    });
  };
  const verifyCallbackSession = async () => {
    try {
      await $supabase.ready();
    } catch (error) {
      return callbackReadinessFailure(error);
    }
    return unmounted ? null : waitForSessionSettle();
  };
  const waitForAuthenticatedSession = async () => {
    const callbackError = getCallbackError();
    if (callbackError) {
      return buildFailureResult(callbackError.failure, 'oauth_callback_error', callbackError);
    }
    if (!new URLSearchParams(window.location.search).has('code')) {
      await new Promise<void>((resolve) => {
        scheduleCallback(resolve, AUTH_CALLBACK_HASH_SETTLE_TIMEOUT_MS);
      });
    }
    return unmounted ? null : verifyCallbackSession();
  };
  const notifyOpenerWindow = (result: CallbackResult): boolean => {
    if (!isPopupWindow()) return false;
    try {
      const callbackStages = takePendingCallbacks();
      window.opener.postMessage(
        result.authenticated
          ? { type: 'OAUTH_SUCCESS', callbackStages }
          : {
              type: 'OAUTH_ERROR',
              callbackStages,
              description: result.description,
              report: result.report,
            },
        window.location.origin
      );
    } catch {
      return false;
    }
    scheduleCallback(() => window.close(), 200);
    return true;
  };
  onMounted(async () => {
    callbackStartedAt = Date.now();
    trackCallback('arrived');
    const result = await waitForAuthenticatedSession();
    if (unmounted || !result) return;
    finalizeLoginTracking(result);
    if (!notifyOpenerWindow(result)) await redirectAfterCallback(result);
  });
  const redirectAfterCallback = async (result: CallbackResult) => {
    if (!result.authenticated) {
      showErrorToast({
        title: t('page.login.error_title'),
        description: result.description,
        report: result.report,
      });
      await navigateTo(
        {
          path: '/login',
          query: typeof route.query.redirect === 'string' ? { redirect: route.query.redirect } : {},
        },
        { replace: true }
      );
      return;
    }
    showSuccessToast({
      title: t('page.login.success_title'),
    });
    const redirect = sanitizeInternalRedirect(route.query.redirect);
    if (redirect === '/supporter') trackLoginComplete();
    await navigateTo(redirect, { replace: true });
  };
</script>
