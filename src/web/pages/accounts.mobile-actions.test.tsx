import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, create } from 'react-test-renderer';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '../components/Toast.js';
import Accounts from './Accounts.js';
import { installAccountsSnapshotCompat } from './testApiCompat.js';

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getAccounts: vi.fn(),
    getAccountsSnapshot: vi.fn(),
    getSites: vi.fn(),
    batchUpdateAccounts: vi.fn(),
    refreshAccountHealth: vi.fn(),
  },
}));

vi.mock('../api.js', () => ({
  api: apiMock,
}));

vi.mock('../components/useIsMobile.js', () => ({
  useIsMobile: () => true,
}));

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Accounts mobile multi-select removal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installAccountsSnapshotCompat(apiMock);
    apiMock.getSites.mockResolvedValue([
      { id: 1, name: 'Site A', platform: 'new-api', status: 'active' },
    ]);
    apiMock.getAccounts.mockResolvedValue([
      {
        id: 1,
        siteId: 1,
        username: 'alpha',
        accessToken: 'session-alpha',
        status: 'active',
        site: { id: 1, name: 'Site A', status: 'active', platform: 'new-api' },
      },
    ]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows temporary quota beneath the permanent balance on mobile cards', async () => {
    apiMock.getAccounts.mockResolvedValue([
      {
        id: 2,
        siteId: 1,
        username: '{{USERNAME_tempquota}}',
        balance: 14.71,
        grantRemaining: 1.84,
        grantExpiresAt: Date.now() + 6 * 60 * 60 * 1000,
        accessToken: 'session-temporary',
        status: 'active',
        credentialMode: 'session',
        capabilities: { canCheckin: true, canRefreshBalance: true, proxyOnly: false },
        site: {
          id: 1,
          name: 'Site A',
          status: 'active',
          platform: 'new-api',
          quotaGrantConfig: { enabled: true },
        },
      },
    ]);

    let root!: WebTestRenderer;
    try {
      await act(async () => {
        root = create(
          <MemoryRouter initialEntries={['/accounts']}>
            <ToastProvider>
              <Accounts />
            </ToastProvider>
          </MemoryRouter>,
        );
      });
      await flushMicrotasks();

      const rendered = JSON.stringify(root.toJSON());
      expect(rendered).toContain('account-temporary-quota');
      expect(rendered).toContain('临时额度 $1.84');
      expect(rendered).toContain('最近到期');
    } finally {
      root?.unmount();
    }
  });

  it('does not render mobile select-all or batch actions', async () => {
    let root!: WebTestRenderer;
    try {
      await act(async () => {
        root = create(
          <MemoryRouter initialEntries={['/accounts']}>
            <ToastProvider>
              <Accounts />
            </ToastProvider>
          </MemoryRouter>,
        );
      });
      await flushMicrotasks();

      expect(() => root.root.find((node) => node.props['data-testid'] === 'accounts-mobile-select-all')).toThrow();
      expect(() => root.root.find((node) => node.props['data-testid'] === 'accounts-batch-refresh-balance')).toThrow();
    } finally {
      root?.unmount();
    }
  });
});
