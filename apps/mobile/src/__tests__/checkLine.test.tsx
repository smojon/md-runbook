import { render, screen } from '@testing-library/react-native';
import { resetHosts } from '../hosts/store';
import { addRunbook, resetRunbooks } from '../runbooks/store';
import { RunbookView } from '../screens/RunbookView';

jest.mock('expo-router', () => ({
  Link: ({ children }: { children: unknown }) => children,
  Stack: { Screen: () => null },
  router: { push: jest.fn(), back: jest.fn() },
}));
jest.mock('../ssh/transport', () => ({ openTransport: jest.fn(), transportReady: async () => undefined }));

beforeEach(() => {
  resetHosts();
  resetRunbooks();
});

describe('what a block checks (expect=)', () => {
  it('shows on a line of its own under the block, next to the ↑ line, and once', async () => {
    const r = addRunbook(
      'checks.md',
      '# Steps\n\n```bash expect=/"outcome":"signed_in"/ expect-not="error" timeout=10s\ncurl -s x\n```\n\n↑ **You see:** the login.\n\n```bash\necho two\n```\n',
    );
    await render(<RunbookView id={r.id} />);
    expect(screen.getByTestId('cell-1-checks')).toHaveTextContent('Expects /"outcome":"signed_in"/ · Must not show "error"');
    expect(screen.queryByTestId('cell-3-checks')).toBeNull();
    // The options beside it leave the checks out: they are on their own line.
    expect(screen.getByText('bash timeout=10s')).toBeTruthy();
  });
});
