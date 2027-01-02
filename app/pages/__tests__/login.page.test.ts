// @vitest-environment happy-dom
import { mockNuxtImport } from '@nuxt/test-utils/runtime';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, reactive } from 'vue';
import LoginPage from '@/pages/login.vue';
import { STORAGE_KEYS } from '@/utils/storageKeys';
import type { OAuthProvider } from '@/composables/useOAuthLogin';
import { createDeferred } from '#tests/test-helpers/createDeferred';
const { authState, navigateToMock, supabaseMock, logError } = vi.hoisted(() => {
  const authState = { loggedIn: false };
  return {
    authState,
    logError: vi.fn(),
    navigateToMock: vi.fn(),
    supabaseMock: {
      isOfflineMode: false,
      ready: vi.fn<() => Promise<void>>(),
      user: authState,
      signInAsPreviewAccount: vi.fn().mockResolvedValue(undefined),
    },
  };
});
mockNuxtImport('useNuxtApp', () => () => ({
  $supabase: supabaseMock,
}));
mockNuxtImport('navigateTo', () => navigateToMock);
mockNuxtImport('useRoute', () => () => ({ query: {} }));
mockNuxtImport('useI18n', () => () => ({ t: (key: string) => key }));
mockNuxtImport('useToast', () => () => ({ add: vi.fn() }));
vi.mock('@/utils/logger', () => ({ logger: { error: logError, warn: vi.fn() } }));
vi.mock('@/composables/useOAuthCallbackAnalytics', () => ({
  useOAuthCallbackAnalytics: () => ({ trackPopupCallbacks: vi.fn() }),
}));
vi.mock('@/composables/useOAuthLogin', () => ({
  toProviderLabel: (provider: string) => provider,
  useOAuthLogin: ({
    openPopupOrRedirect,
  }: {
    openPopupOrRedirect: (url: string, provider: OAuthProvider) => boolean;
  }) => ({
    signInWithProvider: (provider: OAuthProvider) =>
      openPopupOrRedirect('https://example.test/oauth', provider),
  }),
}));
vi.mock('@/composables/useSupporterFunnelAnalytics', () => ({
  useSupporterFunnelAnalytics: () => ({ trackLoginComplete: vi.fn() }),
}));
describe('last used sign-in badge', () => {
  const mountPage = () =>
    mount(LoginPage, {
      global: {
        mocks: { $t: (key: string) => key },
        stubs: {
          UBadge: { template: '<span><slot /></span>' },
          UButton: { template: '<button><slot /></button>' },
          UCard: {
            template: '<section><slot name="header" /><slot /><slot name="footer" /></section>',
          },
          UIcon: true,
        },
      },
    });
  const openPopup = async () => {
    const popup = { closed: false, close: vi.fn() } as unknown as Window;
    vi.spyOn(window, 'open').mockReturnValue(popup);
    const wrapper = mountPage();
    await wrapper.get('[aria-label="page.login.continue_github"]').trigger('click');
    const succeed = async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          source: popup,
          data: { type: 'OAUTH_SUCCESS' },
        })
      );
      await flushPromises();
    };
    return { wrapper, succeed };
  };
  beforeEach(() => {
    authState.loggedIn = false;
    logError.mockClear();
    supabaseMock.user = authState;
    supabaseMock.ready.mockReset().mockResolvedValue(undefined);
    supabaseMock.isOfflineMode = false;
    supabaseMock.signInAsPreviewAccount.mockClear();
    navigateToMock.mockClear();
    localStorage.removeItem(STORAGE_KEYS.lastUsedSignIn);
    sessionStorage.removeItem(STORAGE_KEYS.redirectSignInCandidate);
  });
  afterEach(() => vi.restoreAllMocks());
  it.each(['twitch', 'discord', 'google', 'github'])(
    'marks only the remembered %s button',
    async (provider) => {
      localStorage.setItem(STORAGE_KEYS.lastUsedSignIn, provider);
      const wrapper = mountPage();
      await nextTick();
      const [button] = wrapper.findAll('[aria-description="page.login.last_used"]');
      expect(wrapper.findAll('[aria-description="page.login.last_used"]')).toHaveLength(1);
      expect(button?.attributes('aria-label')).toBe(`page.login.continue_${provider}`);
      expect(button?.text()).toContain('page.login.last_used');
      wrapper.unmount();
    }
  );
  it.each([null, 'unsupported'])('shows no hint for the stored value %s', async (provider) => {
    if (provider) localStorage.setItem(STORAGE_KEYS.lastUsedSignIn, provider);
    const wrapper = mountPage();
    await nextTick();
    expect(wrapper.text()).not.toContain('page.login.last_used');
    expect(wrapper.findAll('[aria-label^="page.login.continue_"]')).toHaveLength(4);
    wrapper.unmount();
  });
  it('keeps the buttons available when browser storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    const wrapper = mountPage();
    await nextTick();
    expect(wrapper.text()).not.toContain('page.login.last_used');
    expect(wrapper.findAll('[aria-label^="page.login.continue_"]')).toHaveLength(4);
    wrapper.unmount();
  });
  it.each([false, true])(
    'stores a popup provider only with an authenticated session (%s)',
    async (authenticated) => {
      localStorage.setItem(STORAGE_KEYS.lastUsedSignIn, 'google');
      const { wrapper, succeed } = await openPopup();
      expect(localStorage.getItem(STORAGE_KEYS.lastUsedSignIn)).toBe('google');
      authState.loggedIn = authenticated;
      await succeed();
      expect(localStorage.getItem(STORAGE_KEYS.lastUsedSignIn)).toBe(
        authenticated ? 'github' : 'google'
      );
      wrapper.unmount();
    }
  );
  it('uses a broadcast received before popup success without waiting for readiness', async () => {
    supabaseMock.ready.mockReturnValue(new Promise(() => {}));
    const { wrapper, succeed } = await openPopup();
    authState.loggedIn = true;
    await succeed();
    expect(supabaseMock.ready).not.toHaveBeenCalled();
    expect(navigateToMock).toHaveBeenCalledOnce();
    wrapper.unmount();
  });
  it('accepts a broadcast while waiting for readiness and ignores a late rejection', async () => {
    supabaseMock.user = reactive({ loggedIn: false });
    const ready = createDeferred<undefined>();
    supabaseMock.ready.mockReturnValue(ready.promise);
    const { wrapper, succeed } = await openPopup();
    await succeed();
    expect(supabaseMock.ready).toHaveBeenCalledOnce();
    expect(navigateToMock).not.toHaveBeenCalled();
    supabaseMock.user.loggedIn = true;
    await flushPromises();
    expect(navigateToMock).toHaveBeenCalledOnce();
    ready.reject(new Error('stale session'));
    await flushPromises();
    expect(logError).not.toHaveBeenCalled();
    expect(localStorage.getItem(STORAGE_KEYS.lastUsedSignIn)).toBe('github');
    wrapper.unmount();
  });
  it('reports readiness rejection before a sign-in and ignores later broadcasts', async () => {
    supabaseMock.user = reactive({ loggedIn: false });
    const error = new Error('session unavailable');
    supabaseMock.ready.mockRejectedValue(error);
    const { wrapper, succeed } = await openPopup();
    await succeed();
    expect(logError).toHaveBeenCalledWith(expect.any(String), error);
    supabaseMock.user.loggedIn = true;
    await flushPromises();
    expect(navigateToMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(STORAGE_KEYS.lastUsedSignIn)).toBeNull();
    wrapper.unmount();
  });
  it.each([true, false])(
    'waits for opener readiness without a new broadcast (logged in=%s)',
    async (loggedIn) => {
      authState.loggedIn = loggedIn;
      const ready = createDeferred<undefined>();
      supabaseMock.ready.mockReturnValue(ready.promise);
      const { wrapper, succeed } = await openPopup();
      await succeed();
      expect(supabaseMock.ready).toHaveBeenCalledOnce();
      expect(navigateToMock).not.toHaveBeenCalled();
      authState.loggedIn = true;
      ready.resolve(undefined);
      await flushPromises();
      expect(navigateToMock).toHaveBeenCalledOnce();
      wrapper.unmount();
    }
  );
  it('shows the preview test account button only in offline mode and signs in', async () => {
    const onlineWrapper = mountPage();
    expect(onlineWrapper.text()).not.toContain('page.login.preview_account_button');
    onlineWrapper.unmount();
    supabaseMock.isOfflineMode = true;
    const offlineWrapper = mountPage();
    const previewBtn = offlineWrapper
      .findAll('button')
      .find((btn) => btn.text().includes('page.login.preview_account_button'));
    expect(previewBtn).toBeDefined();
    await previewBtn!.trigger('click');
    await flushPromises();
    expect(supabaseMock.signInAsPreviewAccount).toHaveBeenCalledOnce();
    expect(navigateToMock).toHaveBeenCalledWith('/profile', { replace: true });
    offlineWrapper.unmount();
  });
});
